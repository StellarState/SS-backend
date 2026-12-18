import { SessionStore } from "@/lib/session-store";
import { createTtlCache } from "@/lib/ttl-cache";

describe("SessionStore", () => {
  it("creates sessions with device and IP and lists them per wallet", () => {
    const store = new SessionStore();
    const session = store.create("GA", "Firefox", "1.2.3.4");
    store.create("GB", "Chrome", "5.6.7.8");

    expect(store.list("GA")).toEqual([session]);
    expect(session).toMatchObject({ device: "Firefox", ip: "1.2.3.4" });
  });

  it("revokes a single session owned by the wallet", async () => {
    const store = new SessionStore();
    const session = store.create("GA", "Firefox", "1.2.3.4");

    expect(await store.revoke("GB", session.id)).toBe(false);
    expect(await store.revoke("GA", session.id)).toBe(true);
    expect(await store.isActive(session.id)).toBe(false);
  });

  it("revokes all sessions for a wallet", async () => {
    const store = new SessionStore();
    store.create("GA", "Firefox", "1.2.3.4");
    store.create("GA", "Safari", "1.2.3.5");
    const other = store.create("GB", "Chrome", "5.6.7.8");

    expect(await store.revokeAll("GA")).toBe(2);
    expect(store.list("GA")).toEqual([]);
    expect(await store.isActive(other.id)).toBe(true);
  });

  it("propagates revocation across replicas via shared cache", async () => {
    const cache = createTtlCache({ ttlSeconds: 300, sweepIntervalMs: 0 });
    const replicaA = new SessionStore(cache);
    const replicaB = new SessionStore(cache);

    const session = replicaA.create("GA", "Firefox", "1.2.3.4");
    expect(await replicaA.isActive(session.id)).toBe(true);

    await replicaA.revoke("GA", session.id);
    expect(await replicaB.isActive(session.id)).toBe(false);

    cache.close();
  });
});
