import { createHash, randomUUID } from "crypto";
import {
  EventSubscriber,
  type EntityMetadata,
  type EntitySubscriberInterface,
  type InsertEvent,
  type LoadEvent,
  type UpdateEvent,
} from "typeorm";
import { EnumQuarantine } from "../models/EnumQuarantine.model";
import {
  VARCHAR_ENUMS,
  isEnumValue,
  requireEnumValue,
} from "../utils/enum-validation";
import { getCorrelationId } from "../observability/request-context";
import { recordReliabilityMetric } from "../observability/reliability-metrics";
import { logger } from "../observability/logger";

const MAX_RECORD_ID_LENGTH = 512;
const MAX_RAW_VALUE_LENGTH = 256;

interface EnumColumnDescriptor {
  column: EntityMetadata["columns"][number];
  allowed: unknown[];
}

function getEnumColumns(metadata: EntityMetadata): EnumColumnDescriptor[] {
  return metadata.columns.flatMap((column) => {
    const allowed =
      column.enum ?? VARCHAR_ENUMS[metadata.tableName]?.[column.propertyName];
    return allowed ? [{ column, allowed: Array.from(allowed) }] : [];
  });
}

function safeSerializeRecordId(metadata: EntityMetadata, entity: object): string {
  try {
    const idMap = metadata.getEntityIdMap(entity) ?? {};
    return JSON.stringify(idMap).slice(0, MAX_RECORD_ID_LENGTH);
  } catch {
    return "<unserializable-id>".slice(0, MAX_RECORD_ID_LENGTH);
  }
}

function formatRawValue(value: unknown): string {
  if (typeof value === "string") {
    return value.slice(0, MAX_RAW_VALUE_LENGTH);
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value).slice(0, MAX_RAW_VALUE_LENGTH);
  }
  return `<${typeof value}>`;
}

@EventSubscriber()
export class EnumValidationSubscriber implements EntitySubscriberInterface {
  listenTo() {
    return Object;
  }

  beforeInsert(event: InsertEvent<unknown>): void {
    if (event.metadata.target === EnumQuarantine) return;
    this.validate(event.entity, event.metadata);
  }

  beforeUpdate(event: UpdateEvent<unknown>): void {
    if (event.metadata.target === EnumQuarantine) return;
    this.validate(event.entity, event.metadata);
  }

  private validate(entity: unknown, metadata: EntityMetadata): void {
    if (!entity || typeof entity !== "object") return;

    const allowedStrings = (allowed: unknown[]) => allowed.map(String);

    for (const { column, allowed } of getEnumColumns(metadata)) {
      const value = column.getEntityValue(entity);
      // Partial updates omit fields; database NOT NULL enforces required inserts.
      if (value === undefined || (value === null && column.isNullable)) {
        continue;
      }

      requireEnumValue(
        value,
        allowedStrings(allowed),
        `${metadata.tableName}.${column.propertyName}`
      );
    }
  }

  async afterLoad(entity: unknown, event?: LoadEvent<unknown>): Promise<void> {
    if (!event || !entity || typeof entity !== "object") return;
    if (event.metadata.target === EnumQuarantine) return;

    const repo = event.manager?.getRepository(EnumQuarantine);
    if (!repo) return;

    for (const { column, allowed } of getEnumColumns(event.metadata)) {
      const value = column.getEntityValue(entity);
      if (
        value === undefined ||
        (value === null && column.isNullable) ||
        isEnumValue(value, allowed as never)
      ) {
        continue;
      }

      const recordId = safeSerializeRecordId(event.metadata, entity);
      const correlationId = getCorrelationId() ?? randomUUID();
      const rawValue = formatRawValue(value);
      const id = createHash("sha256")
        .update(
          `${event.metadata.tableName}:${column.databaseName}:${recordId}:${rawValue}`
        )
        .digest("hex");

      try {
        await repo.upsert(
          {
            id,
            sourceTable: event.metadata.tableName,
            sourceColumn: column.databaseName,
            recordId,
            rawValue,
            correlationId,
            observedAt: new Date(),
          },
          ["id"]
        );
      } catch (err) {
        logger.error("enum.projection.quarantine_failed", {
          sourceTable: event.metadata.tableName,
          sourceColumn: column.databaseName,
          recordId,
          correlationId,
          err,
        });
        continue;
      }

      if (column.isNullable) {
        column.setEntityValue(entity, null);
      }

      recordReliabilityMetric("enum_quarantined_values");
      logger.warn("enum.projection.quarantined", {
        sourceTable: event.metadata.tableName,
        sourceColumn: column.databaseName,
        recordId,
        correlationId,
      });
    }
  }
}