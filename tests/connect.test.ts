import { describe, expect, it, vi } from "vitest";
import { createConnectClient, loadConnectConfig, saveTokens, seal, unseal, type KeyValue } from "@/lib/garmin/connect";

const secret = "t".repeat(32);
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const fresh = jwt({ exp: 10_000, client_id: "cid" });

function memoryKv(): KeyValue {
  const m = new Map<string, string>();
  return {
    get: async (k) => m.get(k) ?? null,
    set: async (k, v) => void m.set(k, v),
    lock: async (k) => (m.has(k) ? false : (m.set(k, "1"), true)),
    del: async (k) => void m.delete(k),
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("loadConnectConfig", () => {
  it("is undefined unless everything is set and the key is long enough", () => {
    expect(loadConnectConfig({})).toBeUndefined();
    expect(loadConnectConfig({ KV_REST_API_URL: "u", KV_REST_API_TOKEN: "r", GARMIN_TOKEN_KEY: "short" })).toBeUndefined();
    expect(loadConnectConfig({ UPSTASH_REDIS_REST_URL: "u", UPSTASH_REDIS_REST_TOKEN: "r", GARMIN_TOKEN_KEY: secret })).toEqual({
      redisUrl: "u",
      redisToken: "r",
      tokenKey: secret,
    });
  });
});

describe("seal", () => {
  it("round-trips without leaving the token readable", () => {
    const s = seal({ refreshToken: "very-secret", clientId: "cid" }, secret);
    expect(Buffer.from(s, "base64").toString()).not.toContain("very-secret");
    expect(unseal(s, secret).refreshToken).toBe("very-secret");
  });
  it("fails with another key", () => {
    expect(() => unseal(seal({ refreshToken: "r", clientId: "c" }, secret), "x".repeat(32))).toThrow(/decrypted/);
  });
});

describe("createConnectClient", () => {
  it("refreshes when there is no access token and stores the new refresh token", async () => {
    const kv = memoryKv();
    await saveTokens(kv, secret, { refreshToken: "old", clientId: "cid" });
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("diauth") ? json({ access_token: fresh, refresh_token: "new" }) : json([{ workoutId: 1 }]),
    );
    const client = createConnectClient({ kv, tokenKey: secret, fetchImpl, now: () => 0 });
    expect(await client.get("/workout-service/workouts")).toEqual([{ workoutId: 1 }]);
    expect(unseal((await kv.get("garmin:connect:tokens"))!, secret).refreshToken).toBe("new");
    await client.get("/workout-service/workouts");
    expect(fetchImpl).toHaveBeenCalledTimes(3); // one refresh, two reads
  });

  it("refreshes once after a 401", async () => {
    const kv = memoryKv();
    const stale = jwt({ exp: 9_000 });
    await saveTokens(kv, secret, { accessToken: stale, refreshToken: "old", clientId: "cid" });
    const replies = [json({}, 401), json({ access_token: fresh }), json([])];
    const fetchImpl = vi.fn(async () => replies.shift()!);
    const client = createConnectClient({ kv, tokenKey: secret, fetchImpl, now: () => 0 });
    expect(await client.get("/x")).toEqual([]);
  });

  it("reports the HTTP status of a refused refresh without leaking tokens, and releases the lock", async () => {
    const kv = memoryKv();
    await saveTokens(kv, secret, { refreshToken: "very-secret", clientId: "cid" });
    const client = createConnectClient({ kv, tokenKey: secret, fetchImpl: async () => json({}, 403), now: () => 0 });
    const error = await client.get("/x").catch((e: Error) => e);
    expect((error as Error).message).toMatch(/refresh failed \(HTTP 403\)/);
    expect((error as Error).message).not.toContain("very-secret");
    expect(await kv.get("garmin:connect:lock")).toBeNull();
  });

  it("does not refresh while another instance holds the lock", async () => {
    const kv = memoryKv();
    await saveTokens(kv, secret, { refreshToken: "old", clientId: "cid" });
    await kv.lock("garmin:connect:lock", 30);
    const fetchImpl = vi.fn(async () => json({}));
    const client = createConnectClient({ kv, tokenKey: secret, fetchImpl, now: () => 0 });
    await expect(client.get("/x")).rejects.toThrow(/Another request/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("explains how to seed when nothing is stored", async () => {
    const client = createConnectClient({ kv: memoryKv(), tokenKey: secret });
    await expect(client.get("/x")).rejects.toThrow(/seed-tokens/);
  });
});
