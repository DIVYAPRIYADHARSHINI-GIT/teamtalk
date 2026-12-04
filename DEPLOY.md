# TeamTalk — free-plan deployment

Updated **4 December 2026 (IST)**. This guide documents configuration. Measured outcomes and limitations are recorded separately in [the deployment report](reports/TeamTalk_Deployment_Report.md).

## This deployment

- Canonical frontend: <https://teamtalk-iota.vercel.app>
- Backend: <https://teamtalk-api-xe2q.onrender.com>
- WebSocket: `wss://teamtalk-api-xe2q.onrender.com/ws`
- Health: <https://teamtalk-api-xe2q.onrender.com/health>
- The Blueprint now pins **both** `CORS_ORIGIN` and `CORS_ORIGINS` to the canonical frontend. Do not use a deployment-specific alias for ordinary visits.
- For a fork or a different frontend domain, change both public origin values before synchronizing the Blueprint. Database/signing secrets stay private and are not checked into this repository.

## Architecture and non-negotiable boundaries

```text
Browser → Vercel Hobby: static React/Vite frontend only
Browser → Render Free: HTTPS REST API + WSS /ws
Render → Neon Free: PostgreSQL, including uploaded file bytes
```

- Repository: <https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk>, branch `main`.
- **Keep the repository root (`.`) as the Root Directory on both hosts.** Commands below select `frontend/` or `backend/`; the shared TypeScript contract in `shared/` stays available. Do not combine these commands with a `frontend/` or `backend/` Root Directory.
- No API or WebSocket server runs on Vercel. There is no root `api/` Functions directory; Vercel publishes only `frontend/dist/`.
- Free plans only. Do not add payment information, start a paid trial, select a paid instance, attach a paid disk, or upgrade to get around a quota. Stop and ask the owner if a host requires any of those.
- Stop for account login, GitHub App repository permission or other authorization. Never guess an account/workspace, copy someone else's credentials, or put secrets in chat, screenshots, reports, commands or Git.
- This deployment retains the **public fictional demo**. Shared admin/member demo accounts are offered to every visitor. Do not use it for confidential office data. Vercel Hobby is restricted to personal/non-commercial use.
- The app already uses PostgreSQL for local development and tests. No SQLite migration or database compatibility change is required.

## Commands and repository files

| Host/purpose | Exact setting |
| --- | --- |
| Vercel framework | Vite |
| Vercel root | Repository root (`.`), not `frontend/` |
| Vercel install | `npm ci --prefix frontend --include=dev` |
| Vercel build | `npm run build --prefix frontend` |
| Vercel output | `frontend/dist` |
| Vercel Node | A supported version satisfying `>=22.18`; the currently documented default is 26.x, also used by the local checks. Keep the dashboard/engine setting compatible |
| Render type/runtime | Web Service / Node |
| Render instance | **Free** |
| Render root | Repository root (`.`), not `backend/` |
| Render build | `npm ci --prefix backend --omit=dev` |
| Render start | `npm start --prefix backend` (runs `node src/server.ts`) |
| Render health check | `/health` |
| Render Node | `NODE_VERSION=24.22.1`, pinned in the Blueprint; native TypeScript requires Node 22.18+ |

`vercel.json` contains the frontend build/output settings and SPA rewrites, so reloading `/c/...` or another browser route serves the app rather than a 404. It does **not** proxy `/api` or `/ws`; browser requests go directly to Render.

`render.yaml` provisions one free Node web service, with no disk, Render database, worker or cron job. It uses `autoDeployTrigger: commit`. The backend runs TypeScript directly, so production installation can omit its development dependencies. The root test-tooling package, including embedded PostgreSQL, is not installed on either host.

The two committed `.env.example` files are documentation templates only. Real `.env`/`.env.local` files remain ignored. Backend `npm start` reads process variables; it does not automatically load a local `.env`. For a standalone local API, Node's explicit `--env-file=.env` option is available. Normal local development remains `npm run dev` from the repository root and requires no Neon credentials.

## 1. Confirm accounts and publish the tested configuration

1. Use the owner's existing GitHub, Neon, Render and Vercel accounts. Confirm the intended account/workspace before creating resources.
2. Confirm **Neon Free**, **Render Free**, and **Vercel Hobby** in their dashboards. If free capacity or a required region is unavailable, stop; do not change another project's resources to make room.
3. Run the local checks below. Push the tested deployment configuration to `main` using the owner's requested repository-local Git identity. Render reads its build files from GitHub, so this configuration push precedes its first deployment.
4. The final report/verified public URLs can be committed in a later normal push. Do not force-push or delete data.

## 2. Create the Neon database

1. Open <https://console.neon.tech/>. Sign in when prompted; the owner completes any login or permission step.
2. Create a **new dedicated Free project** named `teamtalk`. Do not reuse a database containing another app's tables.
3. Select PostgreSQL **18**, matching the local test database. The schema is plain PostgreSQL with no required extensions.
4. Prefer the free Singapore region if offered, to match the Blueprint's Render Singapore region. If it is not offered, choose matching/nearby available free regions on both providers before deployment; ask the owner rather than silently changing an existing project.
5. Use the new project's default branch, default database (normally `neondb`) and owner role. Leave free scale-to-zero enabled. Do not request a paid compute size or paid availability feature.
6. Open **Connect**, choose that database/role and enable **connection pooling**. Copy the connection string **directly into Render's private `DATABASE_URL` field** in the next step. Do not paste it into this file, chat or a shell command. Keep the TLS parameters supplied by Neon.
7. Do not run a manual schema reset. The first backend start will create `schema_migrations`, apply the SQL migration and seed an empty workspace.

The database client verifies remote TLS certificates. Do not add `sslmode=disable`, disable certificate verification, or set `NODE_TLS_REJECT_UNAUTHORIZED=0` for Neon. Pooled and direct connections are supported; the migration/seed locks are transaction-scoped and work through Neon pooling.

## 3. Deploy the Render backend

### Blueprint route (preferred)

1. Open <https://dashboard.render.com/> and confirm the intended workspace.
2. Choose **New → Blueprint** and connect `DIVYAPRIYADHARSHINI-GIT/teamtalk`, branch `main`.
3. If the repo is not visible, stop and have the owner grant the Render GitHub App access to **this repository only**. Do not request broader access silently.
4. Review `render.yaml`: exactly one service named `teamtalk-api`, type Web Service, Node runtime, **Free** instance, no disk or Render Postgres. The actual public hostname is assigned by Render; do not assume it matches the requested service name.
5. Enter `DATABASE_URL` privately from Neon. Let `JWT_SECRET` be generated by the Blueprint (`generateValue: true`); retain the generated value across later deployments.
6. Confirm the two public CORS values in the Blueprint match the actual stable frontend origin. For this deployment they are both `https://teamtalk-iota.vercel.app`. For a new fork whose domain is not yet known, a temporary exact local origin may be used during bootstrap, but both values must be replaced before calling that deployment complete.
7. Confirm the plan remains Free and apply the Blueprint. If a payment form or paid-only requirement appears, stop.
8. Watch the deploy log. Successful startup includes database connection, applied/already-applied migrations, an optional first-time seed message, and a listener on port 10000.
9. Record Render's actual **HTTPS service origin** as `API_ORIGIN` (for example, a provider-assigned `https://…onrender.com`; no `/api` suffix).
10. Open `API_ORIGIN/health`. A ready service returns HTTP 200 with `ok: true` and `db: "ok"`. A successful build alone is not a successful deployment.

### Manual web-service equivalent

If using **New → Web Service** instead, select the same repo/branch and every command from the table above. Leave Root Directory blank, choose Node and **Free**, set health path `/health`, and enter the environment table below. Use the dashboard's secret-generation facility or a password manager for `JWT_SECRET`—never a checked-in example value.

### Render environment — exact placement and values

| Name | Value/source | Private? |
| --- | --- | --- |
| `DATABASE_URL` | The new Neon project's pooled connection string, copied directly into Render | **Yes** |
| `JWT_SECRET` | Blueprint-generated random secret; at least 32 characters; retain on redeploy | **Yes** |
| `NODE_ENV` | `production` | No |
| `NODE_VERSION` | `24.22.1` | No |
| `PORT` | `10000` | No |
| `LISTEN_HOST` | `0.0.0.0` | No |
| `CORS_ORIGIN` | Final `WEB_ORIGIN`, e.g. the **actual** stable `https://…vercel.app` origin, no path or wildcard | No |
| `CORS_ORIGINS` | For this deployment, the **same exact `WEB_ORIGIN`** as `CORS_ORIGIN`. This legacy plural name wins if both are set, so an old localhost value must not remain. It can hold several comma-separated exact origins when explicitly required | No |
| `TRUST_PROXY_HOPS` | `1`, for the Render proxy | No |
| `DEMO_MODE` | `true` (public fictional demo) | No |
| `SEED_DEMO` | `true` (seeds only when there are no users) | No |
| `ALLOW_SIGNUP` | `true`, preserving existing demo behavior | No |
| `WORKSPACE_NAME` | `Sunbird Studio` | No |
| `SESSION_DAYS` | `7` | No |
| `MAX_FILE_MB` | `5` | No |
| `STORAGE_LIMIT_MB` | `250`, the existing original-upload-byte cap | No |
| `LINK_PREVIEWS` | `true` | No |
| `RATE_LIMITS` | `true` | No |
| `LOG_REQUESTS` | `true` (the application logs paths without query strings, not tokens) | No |
| `FAST_PASSWORD_HASH` | Leave unset or `false`; ignored in production | No |
| `LINK_PREVIEW_ALLOW_PRIVATE` | Leave unset or `false`; ignored in production | No |

REST CORS and WebSocket Origin checking read the same resolved list. Do not use `*` or `https://*.vercel.app`. Preview deployments are not automatically trusted; add a specific preview origin only with approval if preview testing is genuinely needed.

## 4. Deploy the Vercel frontend

1. Open <https://vercel.com/new> and confirm the owner's **Hobby** scope. If login or repository access is needed, the owner completes it.
2. Import `DIVYAPRIYADHARSHINI-GIT/teamtalk`, branch `main`.
3. Keep **Root Directory `.`**. The checked-in `vercel.json` supplies Vite, the prefixed install/build commands and `frontend/dist` output. If the dashboard shows overrides, make them match the command table exactly.
4. Add these **Production** environment variables before deploying:

   | Name | Exact value |
   | --- | --- |
   | `VITE_API_URL` | `API_ORIGIN` from Render, using `https://`, no `/api`, no trailing slash |
   | `VITE_WS_URL` | The same Render hostname using `wss://`, with `/ws` appended |

   For example, if Render actually assigned `https://example-service.onrender.com`, the two values would be that HTTPS origin and `wss://example-service.onrender.com/ws`. These example strings are not claimed TeamTalk URLs.

5. Do **not** place `DATABASE_URL`, `JWT_SECRET`, account tokens or other secrets on Vercel for this static app. Every `VITE_*` value is public in the built JavaScript.
6. Deploy on Hobby. Record the actual stable production alias as `WEB_ORIGIN`; a requested project name might already be taken. Use the assigned URL, not a guessed address and not the per-deployment hash URL.
7. Changing a `VITE_*` variable requires a new frontend build/deployment. They are compiled at build time.
8. Do not judge login/CORS until step 5 below has finished. A temporary origin mismatch during this two-host bootstrap is a configuration state, not evidence that the app's login logic is broken.

## 5. Connect the final origins

1. In Render → the TeamTalk API service → **Environment → Edit**, set **both** `CORS_ORIGIN` and `CORS_ORIGINS` to the exact `WEB_ORIGIN` Vercel assigned; no trailing slash.
2. Choose **Save, rebuild, and deploy**, and wait for the new deployment to be Live. If the service is Blueprint-managed, synchronizing the updated Blueprint applies the checked-in public values; when Auto Sync is off, use **Render Dashboard → Blueprints → this Blueprint → Manual sync**. A normal code deployment alone does not apply `render.yaml` environment settings to a manually created web service.
3. Do not change `DATABASE_URL` or regenerate `JWT_SECRET`. The existing database and sessions should survive; pending migrations are applied once and seeding is skipped on an existing workspace.
4. Confirm `API_ORIGIN/health` is healthy again.
5. Open `WEB_ORIGIN` and use a demo sign-in button. The frontend uses HTTPS requests to Render and a WSS connection to `/ws` on Render—not to Vercel.
6. Reload a conversation URL directly. Vercel's SPA rewrite should return the app rather than a 404.

## 6. Upload persistence and free storage

**Use the existing Neon-backed upload implementation. No new storage provider is needed.** Multer buffers a checked upload in memory, then the server stores its bytes and optional thumbnail in PostgreSQL `bytea` columns. A successful upload therefore survives Render restarts, redeploys and free-service spin-down. The API still applies membership checks and authenticated download/thumbnail access.

The existing limits are 5 MB per file and 250 MB of original upload bytes. The latter is **not a cap on the entire Neon database**: thumbnails, messages, indexes, metadata and Postgres overhead also consume storage. Monitor Neon's usage dashboard and stop uploads/ask the owner before approaching its free quota. Do not buy storage or delete existing data to recover space without approval.

This avoids Render's ephemeral-disk loss without Cloudinary, paid object storage or another API key. It is appropriate for a small demo, not an unlimited file-sharing service. A manual demo reset or intentional data deletion still removes the corresponding database records; persistence does not protect against those actions. Backups/point-in-time recovery have their own provider limits and are not promised by this setup.

## 7. Tests — do not reduce the suite

Run from the repository root, using the already approved dependencies:

```sh
npm run typecheck
npm test
npm run build
node e2e/run.mjs --quiet
```

The current browser suite is larger than the older 141-check version: normally 255 checks, or 256 while the same-day scheduling shortcut is offered. Run the whole real suite; do not use `--only`, `--scratch`, disabled rules or a reduced pass threshold as final evidence. New environment/CSP tests are additive; existing backend/frontend/browser checks remain intact. Lint is still **not configured**, not a passing check.

### Live acceptance checklist

- `/health` returns 200 and a successful database query.
- Frontend root and a refreshed conversation URL load over HTTPS.
- In two independent browser contexts, sign in as two different demo people.
- Send a uniquely labelled test message from each browser; verify the other receives it without refresh and that WSS frames are used.
- Upload a small generated image/document, send it, inspect/download it from the other browser and verify its contents.
- Interrupt one browser's network, observe offline/reconnect feedback, restore the connection and verify delivery/resynchronization without duplicate messages.
- Verify that an upload/message remains after an approved backend restart/redeploy, with the same database and signing secret.
- Record which reconnect test actually ran. Browser offline/online simulation is **not** proof of a real Render idle spin-down. To verify that separately, close all app sessions, allow at least 15 idle minutes, then measure the next wake-up and check the UI; do not use keep-alive pings to defeat free-tier sleep.
- Save failure evidence immediately if a real bug appears. Do not log credentials, request Authorization headers or signed file-link query strings. Leave existing data untouched; label newly created verification data clearly.

### Repeat the guarded live checks

```sh
node e2e/live.mjs --web https://teamtalk-iota.vercel.app --api https://teamtalk-api-xe2q.onrender.com --mode warm
```

A successful run prints its complete `SLEEP_COMMAND` with the safe warm-result path. Run that command
only after closing all other app/health tabs. It confirms zero online identities, then waits a fixed
**21 minutes with both test browser processes closed** before attempting wake/reconnect by reopening
the same signed-in profiles. It verifies no reauthentication and new live sockets. It does not shorten
the wait or replace it with network emulation; the warm test separately covers in-page offline/online
resynchronization. Do not push or deploy during the idle window. Offline emulation alone is not used
to establish server idleness because Chromium background/preflight traffic can still invalidate it.

The harness uses only intentionally public demo credentials in memory, creates clearly marked QA
messages/uploads, and does not reset/delete data. Private Chrome profiles are kept under ignored
`.tmp/live/`. Public result JSON is allowlisted; screenshot captures hide unrelated content and
container styling for privacy and are labelled accordingly. Their blank regions are not app layout
defects. Check failures must be investigated, not silently removed.

## 8. Redeployment, troubleshooting and rollback boundaries

- Push normal commits to `main`; Render's Blueprint is configured for commit-triggered deployment. Confirm Vercel's GitHub integration and production branch are connected in its dashboard rather than assuming automatic deploy works.
- Migrations run before the HTTP listener and are recorded in `schema_migrations`, inside one transaction with an advisory lock. Seed runs only when the users table is empty. No reset command, `TRUNCATE`, or database deletion belongs in a hosting build/start command.
- A sign-in page that says the API address is missing needs Vercel's production `VITE_API_URL` and a new build.
- A CORS/WebSocket 403 needs the exact stable Vercel origin in Render, not a wildcard and not an outdated alias. Check plural-variable precedence.
- A database startup failure needs the correct new project's connection string and TLS; inspect redacted logs, not secrets. Do not solve it by disabling TLS or deleting tables.
- A 502/503 while waking may take around a minute. The existing UI reports waking/reconnecting and retries. The scheduler sends overdue work when the backend resumes; it cannot deliver while the service is stopped.
- Keep the previous Git commit available for an application rollback. Do not blindly reverse SQL migrations, reset Neon or overwrite data; seek approval and use a verified backup strategy for any destructive recovery.
- If a quota is exhausted or billing details are requested, stop and ask whether to wait for reset or consider an approved free alternative. Do not upgrade, add payment details or alter unrelated services.

## Free-tier limits and sources

Official documentation checked on **4 December 2026**. Confirm the actual account/dashboard entitlement before creating resources; quotas and policies can change.

| Platform | Relevant published limits/behavior |
| --- | --- |
| Render Free | 750 free instance hours **shared per workspace per month**; spins down after 15 minutes without inbound HTTP requests or WebSocket messages; wake-up is approximately one minute, not a latency guarantee; 512 MB RAM; ephemeral filesystem; separate bandwidth/build-minute quotas. Without a payment method, exceeding applicable allowances can suspend services or disable builds rather than authorize an upgrade |
| Neon Free | 1 GB storage per project, capped at 20 GB account-wide; 100 CU-hours per project/month; 5 GB public network transfer per project/month; up to 100 projects and 10 branches/project; free scale-to-zero after 5 minutes of inactivity. These are quotas, not a guarantee of 24/7 capacity |
| Vercel Hobby | Personal/non-commercial use; 100 deployments/day; documented allowances include 100 GB Fast Data Transfer, 10 GB Fast Origin Transfer and 1 million CDN requests. This app is static on Vercel and does not require Functions; Hobby is not a substitute for the persistent WebSocket backend |

Active WebSocket traffic can keep Render awake and spend the shared hours. TeamTalk already pauses a tab left in the background for 15 minutes. Other projects in the same Render workspace also consume the allowance. Do not promise always-on availability on this stack.

Sources:

- Render free services: <https://render.com/docs/free>
- Render compute plans: <https://render.com/docs/compute-plans>
- Render WebSocket inactivity clarification: <https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages>
- Render Blueprint schema: <https://render.com/docs/blueprint-spec>
- Render Node versions: <https://render.com/docs/node-version>
- Neon plans: <https://neon.com/docs/introduction/plans>
- Neon free quotas: <https://neon.com/faqs/free-plan-limits-and-quotas>
- Vercel Hobby: <https://vercel.com/docs/plans/hobby>
- Vercel limits: <https://vercel.com/docs/limits>
- Vercel configuration: <https://vercel.com/docs/project-configuration/vercel-json>
- Vercel Node versions: <https://vercel.com/docs/functions/runtimes/node-js/node-js-versions>

## Required final report

Record the actual completion date/time in IST, product **TeamTalk**, development/deployment platforms, the AI model identifier if available (otherwise state that it is not exposed), configuration-only changes, deliverables, actual local/live test results, bugs, public frontend/API/GitHub URLs and free-tier caveats. Never claim an unobserved live or idle-wake check passed. Keep **NR-01: not reproduced** and **lint: not configured** visible until genuinely resolved. Verify the final normal push and clean working tree.
