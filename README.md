# Garmin MCP

A remote MCP server (hosted on Vercel) that gives Claude and ChatGPT access to your Garmin Connect data, focused on history (trends in sleep, HRV, steps, weight, activities…). It is **read-only** unless you also set up the experimental [workout tools](#workouts-experimental-unofficial-api). It uses the [Garmin Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api). Personal use only: a single user.

Design: [docs/superpowers/specs/2026-11-15-garmin-mcp-design.md](docs/superpowers/specs/2026-11-15-garmin-mcp-design.md) (written in Portuguese)

## 1. Verified against a real account

The health and activity endpoints were written from Garmin's Swagger list and then checked against a real Garmin account: profile, steps, sleep, HRV, stress, Body Battery, weight, the activity list and summaries, and the daily summary all returned data. Hydration returned none for that account. Other accounts may differ, for example in the maximum range each endpoint accepts or in the response fields.

To re-check the response shapes against your own account, run this once in your terminal (it makes no changes):

```powershell
$env:GARMIN_API_KEY="<your Garmin key>"; npm run spike
```

It writes `docs/garmin-api-findings.md` (response shapes only, no personal values). If something differs, adjust `src/lib/garmin/metrics.ts` (`path`, `query`, `maxDays`, `extract`) and `src/lib/tools/activities.ts` / `details.ts` (parameters marked `UNVERIFIED`).

## 2. Environment variables

| Variable | What it is |
|---|---|
| `GARMIN_API_KEY` | Key from https://connect.garmin.com/app/settings/personalApiToken |
| `ACCESS_KEY` | Password for the OAuth login, **at least 20 random characters** (this is your main defense) |
| `ALLOWED_REDIRECT_HOSTS` | Recommended, e.g. `claude.ai,claude.com,chatgpt.com`. Without it, anyone can register a client pointing at their own site and try to trick you on the login page |
| `SIGNING_SECRET` | Secret used to sign tokens, at least 32 random characters |
| `GARMIN_KEY_EXPIRES` | Optional, `YYYY-MM-DD`: warns 14 days before your Garmin key expires |

Generate a random secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Never put real values in `.env.example`. For local runs use `.env.local`, which git ignores.

## 3. Deploy to Vercel

```bash
npm i -g vercel
vercel link
vercel env add GARMIN_API_KEY production
vercel env add ACCESS_KEY production
vercel env add SIGNING_SECRET production
vercel env add ALLOWED_REDIRECT_HOSTS production
vercel --prod
```

Do not enable "Deployment Protection" on the production URL: it would block the remote clients that need to reach `/authorize`, `/token` and `/mcp`.

## 4. Connect your clients

The MCP endpoint is `https://<your-project>.vercel.app/mcp`. The first time you connect, a page on your own server opens: enter your `ACCESS_KEY` once.

- **Claude Code:** `claude mcp add --transport http garmin https://<your-project>.vercel.app/mcp`, then run `/mcp` to authenticate.
- **claude.ai / desktop / mobile:** Settings → Connectors → Add custom connector → the URL above.
- **ChatGPT:** Settings → Connectors → developer mode → add a remote MCP server with the URL above (OAuth authentication).

## Tools

`get_health_series`, `get_activities_summary`, `list_activities`, `get_activity`, `get_daily_summary`, `get_profile` (all read-only). The optional workout tools are described below.

## Workouts (experimental, unofficial API)

The Personal API is read-only. Workouts go through the API used by the Garmin mobile app, as implemented by [python-garminconnect](https://github.com/cyberjunky/python-garminconnect). Garmin does not support this, it can stop working at any time, and the stored token gives **full access to your account**. Tools: `list_workouts`, `create_workout` (run and ride), `find_exercises` and `create_strength_workout` (with supersets and circuits; not yet tried against a real account), `schedule_workout`, `send_to_watch`, `delete_workout`. The other five have been tried against a real account from Vercel. With these variables set, anyone who can log in to the server (including sessions authorized earlier) can create and delete workouts.

### Setup

Do the basic [deploy](#3-deploy-to-vercel) first. You also need Python 3.12 or newer on your computer, and `npm install` run in this repository.

1. **Log in to Garmin once, on your computer.** The script asks for your email, password and MFA code, and saves the tokens in `~/.garminconnect/` (treat that folder like a password). It also creates a test workout called "Teste 5x3min", schedules it on the date you give and sends it to your last used watch:

   ```bash
   pip install "garminconnect[workout]"
   python scripts/garmin_workout.py YYYY-MM-DD
   ```

2. **Add a Redis store.** In the Vercel dashboard, add Upstash Redis from the Marketplace and connect it to the project. This should create `KV_REST_API_URL` and `KV_REST_API_TOKEN`.

3. **Add the encryption key.** Generate a random value (command in [Environment variables](#2-environment-variables)) and keep a copy for the next step:

   ```bash
   vercel env add GARMIN_TOKEN_KEY production
   ```

   Environments that share the store share the Garmin token, so give them the same `GARMIN_TOKEN_KEY`.

4. **Copy the tokens to Redis.** Create `.env.preview.local` (ignored by git) with `KV_REST_API_URL`, `KV_REST_API_TOKEN` (copy both from the store's dashboard) and `GARMIN_TOKEN_KEY` (exactly the value from step 3), then run:

   ```bash
   npx tsx --env-file=.env.preview.local scripts/seed-tokens.ts
   ```

   It prints `Tokens stored (encrypted).` Delete the file afterwards if you do not need it.

5. **Redeploy** with `vercel --prod` (new variables only apply to new deployments), reconnect your client so it picks up the new tools, and ask it to list your workouts (`list_workouts`). The test workout from step 1 should be there; you can then delete it.

Without those three variables the workout tools are not registered.

### If it stops working

- `Stored Garmin tokens cannot be decrypted`: the `GARMIN_TOKEN_KEY` on Vercel differs from the one used in step 4.
- `No Garmin Connect tokens stored`: run step 4, against the same store the deployment uses.
- `Garmin Connect token refresh failed`: delete `~/.garminconnect/garmin_tokens.json` and repeat steps 1 and 4 (this creates another test workout).

Refreshing on the server may invalidate the token saved on your computer.

## Security notes and limits

- The Garmin key, `ACCESS_KEY` and `SIGNING_SECRET` exist only as environment variables.
- Login codes are single-use **only within the same instance** and last 5 minutes, protected by PKCE. The login attempt limit is also per instance, in memory (weak on serverless), so `ACCESS_KEY` must be strong. For strict guarantees, implement the `Store` interface (`src/lib/auth/store.ts`) with Redis/KV.
- Old per-deployment URLs (`*.vercel.app`) keep serving the old code with the same variables; delete old deployments or protect the non-production URLs.
- Rotating `SIGNING_SECRET` invalidates all sessions. When your Garmin key expires, generate a new one and update `GARMIN_API_KEY` (and `GARMIN_KEY_EXPIRES`).
- Assumed plan: Hobby. Very long requests return a partial result with `reachedDate`.

## Development

```bash
npm install
npm test
npm run build
```
