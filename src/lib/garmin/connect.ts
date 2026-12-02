/**
 * Client for the unofficial Garmin Connect API (the one the mobile app uses), needed for
 * workouts because the Personal API is read-only. Tokens come from a one-time local login
 * with python-garminconnect and are kept encrypted in Redis, because Garmin may return a
 * new refresh token on every refresh.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { GarminError } from "./client";

const API = "https://connectapi.garmin.com";
const TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token";
const TOKENS_KEY = "garmin:connect:tokens";
const LOCK_KEY = "garmin:connect:lock";
const TIMEOUT_MS = 10_000;
const EXPIRY_MARGIN_MS = 5 * 60e3;

// Identity headers copied from python-garminconnect: Garmin expects the Android app.
const APP_HEADERS: Record<string, string> = {
  "User-Agent": "GCM-Android-5.23",
  "X-Garmin-User-Agent":
    "com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0",
  "X-Garmin-Paired-App-Version": "10861",
  "X-Garmin-Client-Platform": "Android",
  "X-App-Ver": "10861",
  "X-Lang": "en",
  "X-GCExperience": "GC5",
  "Accept-Language": "en-US,en;q=0.9",
};

export type ConnectTokens = { accessToken?: string; refreshToken: string; clientId: string };

export type KeyValue = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** Sets only if absent; true when this caller got it. */
  lock(key: string, ttlSec: number): Promise<boolean>;
  del(key: string): Promise<void>;
};

export type ConnectConfig = { redisUrl: string; redisToken: string; tokenKey: string };

/** undefined when workouts are not configured, so the read-only server keeps working. */
export function loadConnectConfig(env: Record<string, string | undefined> = process.env): ConnectConfig | undefined {
  const redisUrl = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const redisToken = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  const tokenKey = env.GARMIN_TOKEN_KEY;
  if (!redisUrl || !redisToken || !tokenKey || tokenKey.length < 32) return undefined;
  return { redisUrl, redisToken, tokenKey };
}

/** Upstash-compatible Redis over REST. */
export function redisRest(url: string, token: string, fetchImpl: typeof fetch = fetch): KeyValue {
  async function command(args: string[]): Promise<unknown> {
    let r: Response;
    try {
      r = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new GarminError("UPSTREAM", "Could not reach the token store");
    }
    if (!r.ok) throw new GarminError("UPSTREAM", `Token store request failed (HTTP ${r.status})`, r.status);
    return ((await r.json()) as { result: unknown }).result;
  }
  return {
    get: async (k) => (await command(["GET", k])) as string | null,
    set: async (k, v) => void (await command(["SET", k, v])),
    lock: async (k, ttl) => (await command(["SET", k, "1", "NX", "EX", String(ttl)])) === "OK",
    del: async (k) => void (await command(["DEL", k])),
  };
}

const aesKey = (secret: string) => createHash("sha256").update(secret).digest();

export function seal(tokens: ConnectTokens, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", aesKey(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(tokens), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

export function unseal(sealed: string, secret: string): ConnectTokens {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", aesKey(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as ConnectTokens;
  } catch {
    throw new GarminError("UPSTREAM", "Stored Garmin tokens cannot be decrypted. Check GARMIN_TOKEN_KEY and seed again.");
  }
}

export async function saveTokens(kv: KeyValue, secret: string, tokens: ConnectTokens): Promise<void> {
  await kv.set(TOKENS_KEY, seal(tokens, secret));
}

function claims(jwt: string): { exp?: unknown; client_id?: unknown } {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

export type ConnectClient = {
  get<T>(path: string, query?: Record<string, string>): Promise<T>;
  /** null when Garmin answers with an empty body. */
  post<T>(path: string, body: unknown): Promise<T>;
  del(path: string): Promise<void>;
};

export function createConnectClient(opts: {
  kv: KeyValue;
  tokenKey: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): ConnectClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;

  const usable = (t: ConnectTokens): t is ConnectTokens & { accessToken: string } => {
    const exp = t.accessToken ? claims(t.accessToken).exp : undefined;
    return typeof exp === "number" && exp * 1000 - now() > EXPIRY_MARGIN_MS;
  };

  async function load(): Promise<ConnectTokens> {
    const sealed = await opts.kv.get(TOKENS_KEY);
    if (!sealed) throw new GarminError("UPSTREAM", "No Garmin Connect tokens stored. Run scripts/seed-tokens.ts first.");
    return unseal(sealed, opts.tokenKey);
  }

  async function call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new GarminError("UPSTREAM", "Could not reach Garmin Connect (network error or timeout)");
    }
  }

  async function refresh(old: ConnectTokens): Promise<ConnectTokens> {
    const r = await call(TOKEN_URL, {
      method: "POST",
      headers: {
        ...APP_HEADERS,
        Authorization: `Basic ${Buffer.from(`${old.clientId}:`).toString("base64")}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Cache-Control": "no-cache",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: old.clientId,
        refresh_token: old.refreshToken,
      }).toString(),
    });
    if (!r.ok) throw new GarminError("UPSTREAM", `Garmin Connect token refresh failed (HTTP ${r.status})`, r.status);
    const j = (await r.json().catch(() => null)) as { access_token?: string; refresh_token?: string } | null;
    if (!j?.access_token) throw new GarminError("UPSTREAM", "Garmin Connect token refresh returned no token");
    const clientId = claims(j.access_token).client_id;
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token ?? old.refreshToken,
      clientId: typeof clientId === "string" ? clientId : old.clientId,
    };
  }

  /** One refresh at a time across instances: two in parallel could invalidate each other. */
  async function accessToken(rejected?: string): Promise<string> {
    const current = await load();
    if (usable(current) && current.accessToken !== rejected) return current.accessToken;
    if (!(await opts.kv.lock(LOCK_KEY, 30))) {
      throw new GarminError("UPSTREAM", "Another request is refreshing the Garmin token. Try again in a few seconds.");
    }
    try {
      const latest = await load();
      if (usable(latest) && latest.accessToken !== rejected) return latest.accessToken;
      const next = await refresh(latest);
      await saveTokens(opts.kv, opts.tokenKey, next);
      return next.accessToken!;
    } finally {
      await opts.kv.del(LOCK_KEY).catch(() => {}); // the lock expires on its own
    }
  }

  async function request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const send = (token: string) =>
      call(API + path, {
        method,
        headers: {
          ...APP_HEADERS,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    let token = await accessToken();
    let r: Response;
    try {
      r = await send(token);
      // A 401 means Garmin refused the request, so repeating a write is safe.
      if (r.status === 401) {
        token = await accessToken(token);
        r = await send(token);
      }
    } catch (e) {
      if (method === "GET" || !(e instanceof GarminError)) throw e;
      throw new GarminError("UPSTREAM", `${e.message}. The change may or may not have been applied: check before retrying.`, e.status);
    }
    if (r.status === 429) throw new GarminError("RATE_LIMITED", "Garmin rate limit reached", 429);
    if (!r.ok) throw new GarminError("UPSTREAM", `Garmin Connect request failed (HTTP ${r.status})`, r.status);
    const text = await r.text().catch(() => "");
    if (!text.trim()) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GarminError("UPSTREAM", "Garmin Connect returned a non-JSON response", r.status);
    }
  }

  return {
    get: <T>(path: string, query?: Record<string, string>) =>
      request<T>("GET", path + (query ? `?${new URLSearchParams(query)}` : "")),
    post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
    del: async (path: string) => void (await request("DELETE", path)),
  };
}
