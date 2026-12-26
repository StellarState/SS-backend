import { isIP } from "node:net";
import type { DataSource, EntityManager } from "typeorm";
import ipRangeCheck from "ip-range-check";
import {
  AdminIpAllowlistRevision,
  AdminIpAllowlistState,
} from "@/models/AdminIpAllowlistRevision.model";
import { AppError } from "@/utils/http-error";

const STATE_ID = 1;
const MAX_CIDRS = 500;
const MAX_PREVIEW_SOURCES = 500;

export interface IpAllowlistPreviewResult {
  cidrs: string[];
  allowedSources: Array<{ ip: string; sourceClass: "ipv4" | "ipv6" }>;
  deniedSources: Array<{ ip: string; sourceClass: "ipv4" | "ipv6" }>;
}

export class AdminIpAllowlistService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly initialCidrs: string[]
  ) {}

  async getCurrent(): Promise<AdminIpAllowlistRevision> {
    const state = await this.getOrInitializeState();
    const revision = await this.dataSource
      .getRepository(AdminIpAllowlistRevision)
      .findOneBy({ id: state.currentRevisionId });
    if (!revision) {
      throw new AppError(
        500,
        "Current IP allowlist revision is missing.",
        "IP_ALLOWLIST_STATE_INVALID"
      );
    }
    return revision;
  }

  async listRevisions(): Promise<AdminIpAllowlistRevision[]> {
    return this.dataSource
      .getRepository(AdminIpAllowlistRevision)
      .find({ order: { createdAt: "DESC", id: "DESC" } });
  }

  preview(cidrsInput: unknown, sourceIpsInput: unknown): IpAllowlistPreviewResult {
    const cidrs = this.validateCidrs(cidrsInput);
    if (
      !Array.isArray(sourceIpsInput) ||
      sourceIpsInput.length === 0 ||
      sourceIpsInput.length > MAX_PREVIEW_SOURCES ||
      sourceIpsInput.some((value) => typeof value !== "string" || isIP(value) === 0)
    ) {
      throw new AppError(
        400,
        `Provide at most ${MAX_PREVIEW_SOURCES} valid source IP addresses.`,
        "INVALID_PREVIEW_SOURCES"
      );
    }

    const allowedSources: IpAllowlistPreviewResult["allowedSources"] = [];
    const deniedSources: IpAllowlistPreviewResult["deniedSources"] = [];
    for (const ip of new Set(sourceIpsInput as string[])) {
      const source = { ip, sourceClass: isIP(ip) === 4 ? ("ipv4" as const) : ("ipv6" as const) };
      (ipRangeCheck(ip, cidrs) ? allowedSources : deniedSources).push(source);
    }
    return { cidrs, allowedSources, deniedSources };
  }

  async update(actorId: string, cidrsInput: unknown): Promise<AdminIpAllowlistRevision> {
    const cidrs = this.validateCidrs(cidrsInput);
    return this.appendRevision(cidrs, actorId, "update", null);
  }

  async rollback(actorId: string, revisionId?: string): Promise<AdminIpAllowlistRevision> {
    return this.dataSource.transaction(async (manager) => {
      const state = await this.getOrInitializeState(manager);
      const current = await manager.findOneBy(AdminIpAllowlistRevision, {
        id: state.currentRevisionId,
      });
      if (!current) {
        throw new AppError(
          500,
          "Current IP allowlist revision is missing.",
          "IP_ALLOWLIST_STATE_INVALID"
        );
      }

      const revisions = manager.getRepository(AdminIpAllowlistRevision);
      const target = revisionId
        ? await revisions.findOneBy({ id: revisionId })
        : await revisions
            .createQueryBuilder("revision")
            .where("revision.id != :currentId", { currentId: current.id })
            .orderBy("revision.createdAt", "DESC")
            .addOrderBy("revision.id", "DESC")
            .getOne();
      if (!target || target.id === current.id) {
        throw new AppError(
          404,
          "A prior validated IP allowlist revision was not found.",
          "IP_ALLOWLIST_REVISION_NOT_FOUND"
        );
      }

      const next = await manager.save(
        AdminIpAllowlistRevision,
        manager.create(AdminIpAllowlistRevision, {
          cidrs: this.validateCidrs(target.cidrs),
          action: "rollback",
          actorId,
          rollbackOfRevisionId: target.id,
          previousRevisionId: current.id,
        })
      );
      await this.moveCurrentRevision(manager, state.currentRevisionId, next.id);
      return next;
    });
  }

  private async appendRevision(
    cidrs: string[],
    actorId: string,
    action: "update",
    rollbackOfRevisionId: null
  ): Promise<AdminIpAllowlistRevision> {
    return this.dataSource.transaction(async (manager) => {
      const state = await this.getOrInitializeState(manager);
      const next = await manager.save(
        AdminIpAllowlistRevision,
        manager.create(AdminIpAllowlistRevision, {
          cidrs,
          action,
          actorId,
          rollbackOfRevisionId,
          previousRevisionId: state.currentRevisionId,
        })
      );
      await this.moveCurrentRevision(manager, state.currentRevisionId, next.id);
      return next;
    });
  }

  private async moveCurrentRevision(
    manager: EntityManager,
    expectedRevisionId: string,
    nextRevisionId: string
  ): Promise<void> {
    const result = await manager.update(
      AdminIpAllowlistState,
      { id: STATE_ID, currentRevisionId: expectedRevisionId },
      { currentRevisionId: nextRevisionId }
    );
    if (result.affected !== 1) {
      throw new AppError(
        409,
        "The IP allowlist changed concurrently. Retry the request.",
        "IP_ALLOWLIST_CONFLICT"
      );
    }
  }

  private async getOrInitializeState(
    manager = this.dataSource.manager
  ): Promise<AdminIpAllowlistState> {
    const stateRepository = manager.getRepository(AdminIpAllowlistState);
    const state = await stateRepository.findOneBy({ id: STATE_ID });
    if (state) return state;

    const cidrs = this.validateCidrs(this.initialCidrs);
    const currentRevision = await manager.save(
      AdminIpAllowlistRevision,
      manager.create(AdminIpAllowlistRevision, {
        cidrs,
        action: "initial",
        actorId: "environment",
        rollbackOfRevisionId: null,
        previousRevisionId: null,
      })
    );
    await stateRepository
      .createQueryBuilder()
      .insert()
      .values({ id: STATE_ID, currentRevisionId: currentRevision.id })
      .orIgnore()
      .execute();
    const initialized = await stateRepository.findOneBy({ id: STATE_ID });
    if (!initialized) {
      throw new AppError(
        500,
        "Failed to initialize the IP allowlist state.",
        "IP_ALLOWLIST_STATE_INVALID"
      );
    }
    return initialized;
  }

  private validateCidrs(input: unknown): string[] {
    if (!Array.isArray(input) || input.length === 0 || input.length > MAX_CIDRS) {
      throw new AppError(
        400,
        `The allowlist must contain between 1 and ${MAX_CIDRS} CIDRs.`,
        "INVALID_IP_ALLOWLIST"
      );
    }

    const cidrs: string[] = [];
    for (const value of input) {
      if (typeof value !== "string" || value.trim() !== value || value.length === 0) {
        throw new AppError(
          400,
          "Every allowlist entry must be a valid CIDR.",
          "INVALID_IP_ALLOWLIST"
        );
      }
      const parts = value.split("/");
      const family = isIP(parts[0]);
      const prefix = parts.length === 2 ? Number(parts[1]) : family === 4 ? 32 : 128;
      const maxPrefix = family === 4 ? 32 : 128;
      if (
        parts.length > 2 ||
        family === 0 ||
        (parts.length === 2 && !/^\d+$/.test(parts[1])) ||
        !Number.isInteger(prefix) ||
        prefix < 0 ||
        prefix > maxPrefix
      ) {
        throw new AppError(400, `Invalid IP address or CIDR: ${value}`, "INVALID_IP_ALLOWLIST");
      }
      cidrs.push(value);
    }
    return [...new Set(cidrs)];
  }
}
