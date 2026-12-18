import { randomUUID } from "crypto";
import type { TtlCache } from "./ttl-cache";

export interface AuthSession {
  id: string;
  wallet: string;
  device: string;
  ip: string;
  createdAt: Date;
}

const REVOCATION_TTL_SECONDS = 3600;

/** Tracks active login sessions per wallet so they can be listed and revoked. */
export class SessionStore {
  private readonly sessions = new Map<string, AuthSession>();
  private readonly revocationCache?: TtlCache;

  constructor(revocationCache?: TtlCache) {
    this.revocationCache = revocationCache;
  }

  create(wallet: string, device: string, ip: string): AuthSession {
    const session = { id: randomUUID(), wallet, device, ip, createdAt: new Date() };
    this.sessions.set(session.id, session);
    return session;
  }

  list(wallet: string): AuthSession[] {
    return [...this.sessions.values()].filter((session) => session.wallet === wallet);
  }

  async revoke(wallet: string, id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session || session.wallet !== wallet) return false;
    this.sessions.delete(id);
    if (this.revocationCache) {
      await this.revocationCache.set(`revoked:${id}`, "1", REVOCATION_TTL_SECONDS);
    }
    return true;
  }

  async revokeAll(wallet: string): Promise<number> {
    const owned = this.list(wallet);
    owned.forEach((session) => this.sessions.delete(session.id));
    if (this.revocationCache) {
      for (const session of owned) {
        await this.revocationCache.set(`revoked:${session.id}`, "1", REVOCATION_TTL_SECONDS);
      }
    }
    return owned.length;
  }

  async isActive(id: string): Promise<boolean> {
    if (this.revocationCache) {
      const revoked = await this.revocationCache.get(`revoked:${id}`);
      if (revoked !== null) return false;
    }
    return this.sessions.has(id);
  }
}
