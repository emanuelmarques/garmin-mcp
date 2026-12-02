/**
 * Copies the tokens from a local python-garminconnect login into Redis, encrypted.
 * Only the refresh token is sent, so the server's first call must refresh it.
 * Prints no secrets.
 *
 *   npx tsx --env-file=.env.preview.local scripts/seed-tokens.ts
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConnectConfig, redisRest, saveTokens } from "../src/lib/garmin/connect";

async function main() {
  const config = loadConnectConfig();
  if (!config) {
    throw new Error("Set KV_REST_API_URL, KV_REST_API_TOKEN and GARMIN_TOKEN_KEY (32+ characters).");
  }
  const file = join(homedir(), ".garminconnect", "garmin_tokens.json");
  const t = JSON.parse(await readFile(file, "utf8")) as { di_refresh_token?: string; di_client_id?: string };
  if (!t.di_refresh_token || !t.di_client_id) throw new Error(`No refresh token in ${file}. Log in again.`);
  await saveTokens(redisRest(config.redisUrl, config.redisToken), config.tokenKey, {
    refreshToken: t.di_refresh_token,
    clientId: t.di_client_id,
  });
  console.log("Tokens stored (encrypted).");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : "Failed");
  process.exitCode = 1;
});
