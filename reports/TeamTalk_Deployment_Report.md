# TeamTalk — Deployment Report

> **Deployed and live acceptance verified.** Warm browser checks passed **12/12**. The genuine 21-minute Render idle/wake test passed **16/16**, completed at **11:57:04 IST on 4 December 2026**. Existing local suites remain green. NR-01 and lint limitations remain open as stated below.

| Field | Details |
| --- | --- |
| Date | 4 December 2026, IST (Asia/Kolkata) |
| Product | TeamTalk — real-time team communication demo |
| Development platform | Designer, local macOS workspace; TypeScript/Node; installed Chrome for browser verification |
| AI model | Designer AI agent; the exact underlying model identifier is not exposed in this session |
| Frontend | React + Vite + Tailwind, static deployment on **Vercel Hobby** |
| Backend | Express REST API + `ws` WebSockets on Render; Blueprint explicitly specifies **Free** |
| Database | PostgreSQL; **Neon Free** was the owner-provisioned target. Database connectivity is verified through the API; the private connection string and provider billing account were not inspected |
| Git identity | `Divya Priyadharshini <divyapriyadharshini@softage.ai>` |

## Live addresses

- **Frontend:** https://teamtalk-iota.vercel.app
- **Backend:** https://teamtalk-api-xe2q.onrender.com
- **Health endpoint:** https://teamtalk-api-xe2q.onrender.com/health
- **WebSocket endpoint:** `wss://teamtalk-api-xe2q.onrender.com/ws`
- **GitHub:** https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk — branch `main`

Use the canonical frontend address above. Per-deployment and other Vercel aliases are not automatically allowed by the backend's exact-origin policy.

## What was delivered

1. A static-only Vercel project linked to the GitHub repository's `main` branch, with production API/WSS environment variables, SPA rewrites and the `frontend/dist` build output. **The backend is not hosted on Vercel.**
2. A one-service Render Blueprint with `plan: free`, production startup/health settings and both public CORS names pinned to the canonical frontend origin. Database and signing-secret entries were not replaced with literal values.
3. Credential-free frontend/backend `.env.example` files and a step-by-step `DEPLOY.md`, including all settings, secret-handling rules, startup behavior and free-tier caveats.
4. Additive configuration tests and an opt-in live acceptance harness with two independent Chrome processes, per-document WebSocket evidence, authenticated file-hash verification and a real 21-minute idle test.
5. Safe test-result JSON and privacy-redacted screenshots. Raw captures and private Chrome profiles remain local and excluded from Git.
6. This report in Markdown and locally generated PDF, with safe machine-readable results and reviewed evidence. The final publication uses a normal commit/push, not a force-push; remote/clean-tree status is verified at handoff.

No chat features or business logic were replaced. Channels, messages, uploads, migrations, seed behavior and reconnect implementation were retained. Only deployment/environment configuration and test/report tooling changed. No new dependency, paid service or payment detail was added by the agent.

## Deployment settings and data behavior

Vercel builds from the repository root using `npm ci --prefix frontend --include=dev` and `npm run build --prefix frontend`; it serves `frontend/dist`. Its public production variables are:

- `VITE_API_URL=https://teamtalk-api-xe2q.onrender.com`
- `VITE_WS_URL=wss://teamtalk-api-xe2q.onrender.com/ws`

The `/ws` suffix is required. The app can also derive this endpoint when the explicit WebSocket variable is omitted.

Render uses `npm ci --prefix backend --omit=dev` and `npm start --prefix backend`, binds the host port, and checks `/health`. Both `CORS_ORIGIN` and the higher-precedence legacy `CORS_ORIGINS` are set to `https://teamtalk-iota.vercel.app`. Live health and browser preflight responses were checked against this exact origin.

The app already used PostgreSQL in development and tests; no SQLite conversion was needed. Startup applies pending migrations once and seeds only an empty database. It does not wipe existing data on redeploy. Uploads and thumbnails are stored in PostgreSQL `bytea`, not Render's temporary disk. The 5 MB per-file and 250 MB original-upload-byte limits are unchanged; thumbnails, indexes, messages and metadata consume additional database storage.

## Local verification

The full pipeline ran without reducing the existing suites:

| Check | Result |
| --- | --- |
| Backend/frontend typecheck | Passed |
| Backend tests | **91 of 91** — existing 85 plus 6 deployment checks |
| Frontend tests | **50 of 50** — existing 43 plus 7 deployment checks |
| Credential-tool tests | **5 of 5** |
| Production build | Passed |
| Full browser suite, final local run `20261204-112222` | **256 of 256**, finished 11:25:59 IST; preparation run `20261204-093322` also passed 256/256 |
| Script syntax checks | **13 of 13**; the revised live harness was syntax-checked again before its final idle run |
| Accessibility in that run | 184 views; zero axe violations and zero unresolved measured review findings |
| Lint | **Not configured**, not claimed as passed |

The old 141-browser-check figure is obsolete. The current suite has 255 checks in the evening and 256 while its existing same-day scheduling shortcut is available. Existing test sources were preserved. Accessibility results are automated Chromium evidence, not a screen-reader or physical-device certification.

## Live verification

Warm live run: **`20261204-110603-267fdfb0` — 12 of 12 checks passed**, completed at **11:06:51 IST**.

- Two different demo people signed in through the real form in separate Chrome processes/profiles.
- Both connected to the exact Render WSS endpoint. Each direction delivered a uniquely labelled message once, with the matching `message.created` frame and without refreshing the recipient.
- An image was uploaded through the actual file input, displayed to the other browser and fetched with that browser's own authenticated session. The original **41,619 bytes** matched SHA-256 `865ec64d299a1c9f372d7d27a4b77a5b484a6052b1964fb4de12d167d1e7999b`.
- A conversation deep link survived a hard reload with the authenticated session intact.
- One browser was taken offline while the other posted a message. On reconnect, the missing message was synchronized once. **This network-emulation check is not claimed as Render sleep.**
- No unexpected browser errors remained, and all launched browsers closed.

### Genuine Render sleep/wake — passed, 16 of 16

Run `20261204-113443-3444fecf` confirmed zero online identities, then completed **1,260,031 ms of real idle time** from **11:35:17 to 11:56:17 IST**. **Both browser processes were closed**, retaining their private signed-in profiles. Recorded HTTP attempts/responses, WebSocket attempts/frames and Node backend calls were all **zero** during the interval. No deployment or push was performed in that window.

On reopening those profiles, the actual waking message was observed and captured in both browsers at **11:56:23 IST**. Browser A became signed-in/live after **31.885 s**, browser B after **32.932 s**, measured from the start of reopening; neither made a login request. Each established a new WSS-ready connection and fetched its bootstrap state.

The backend's process uptime was **2,272 s** before idle and **11 s** after waking, confirming a restart across the idle interval. The existing QA messages and the uploaded file were intact; authenticated readback in both browsers matched the original byte count and SHA-256. Both post-wake message directions delivered once via WSS without recipient refresh. No unexpected browser errors remained, and all test browsers closed.

An earlier attempt (`20261204-111320-aad9ed8d`) was correctly aborted after 687,278 ms: its offline-emulated browser still produced two HTTP attempts and one response. That incomplete window is **not** counted as a sleep verification. Closing both browser processes removes this source of background traffic and restarts the full timer.

The successful method demonstrates real idle restart/wake with saved-session recovery; it does not claim a single page stayed open for the whole idle period. The separate warm test verifies in-page offline/reconnect resynchronization. These are measured observations for this deployment, not an always-on or fixed-latency guarantee.

Reviewed privacy-redacted evidence is in `reports/evidence/deployment/`: `render-waking-message.png`,
`post-wake-persistence.png` and `live-messages-upload.png`. Blank regions intentionally hide unrelated
content/container styling; they are not app-layout defects. Safe run JSON is under `reports/live/`.

## Bugs, configuration issues and test corrections

| Item | Classification and resolution |
| --- | --- |
| Initial Vercel project request rejected `nodeVersion` with HTTP 400 | Provider-request mistake, not an app bug. Removed the unsupported creation field; Vercel assigned supported Node 26.x. No app code changed |
| Initial endpoint probe inspected `/theme.js` instead of the application module | Probe mistake. Selected the module script; both public endpoints and the CSP were verified in the actual production output |
| Render initially allowed localhost rather than the deployed frontend | Deployment configuration issue. Both public CORS names were made consistent in the Blueprint; live CORS health/preflight checks subsequently passed. No secret value was requested or logged |
| New CSP unit-test helper lacked Vite's typed receiver | Test-authoring error caught by typecheck. Supplied the receiver without changing assertions; the entire pipeline then passed |
| First live offline probe counted a pre-reload socket | Test-bookkeeping error. The saved screenshot showed the real offline banner; CDP retained an old-document socket record. Tracking now distinguishes full-document loads from SPA navigation, while still requiring a new close event and no current open socket. The full live smoke rerun passed |
| First sleep attempt still saw two online identities shortly after disconnect | Precondition failure, not a completed sleep test. It stopped before the timer. The guard now permits heartbeat/presence drainage, still requires zero online identities, and starts the full 21-minute timer only afterwards |
| Offline-emulated browser produced traffic during an earlier idle attempt | The guard stopped the run after about 11½ minutes; no sleep pass was claimed. The final method closes both browsers for the entire 21 minutes and reopens their saved authenticated profiles afterwards |

Original failed outputs and captures are retained; they were not relabelled as successful. Historical application bugs and fixes remain in `reports/BUG_LOG.md`.

## Still open and limitations

- **NR-01 — not reproduced:** one earlier prefix-search check failed once. Follow-up probe/repeat checks passed; no speculative search-logic change was made. It remains open.
- **Lint — not configured:** no unapproved linter/package was installed.
- Demo logins, including the admin account, are intentionally public. Do not store confidential information. Upload validation is not antivirus scanning, and automated tests are not a security certification.
- Scheduled messages cannot be sent while Render is asleep; overdue work is sent when the service resumes. PDF export has the previously documented unsupported-glyph limitations; CSV preserves Unicode.
- The harness verifies no traffic from its own browsers/process during idle. It cannot prevent unrelated visitors or independently exclude an externally forced restart; its timing, uptime and UI observations are recorded explicitly.

## Free-tier limits

Published provider documentation was checked on **4 December 2026**. The actual account dashboard remains authoritative; quotas can change.

| Provider | Relevant limits and consequences |
| --- | --- |
| Render Free | 750 free instance hours shared across the workspace each month; sleeps after 15 idle minutes without inbound HTTP/WebSocket messages; wake-up is approximately one minute, not guaranteed. 512 MB RAM and ephemeral local storage. Bandwidth/build quotas also apply; do not upgrade or add payment details if exhausted |
| Neon Free | Published allowances: 1 GB storage/project, 20 GB account-wide cap, 100 CU-hours/project/month and 5 GB public transfer/project/month; free scale-to-zero after 5 idle minutes. Actual SQL usage includes more than the application's upload cap |
| Vercel Hobby | Personal/non-commercial use; 100 deployments/day; documented allowances include 100 GB Fast Data Transfer, 10 GB Fast Origin Transfer and 1 million CDN requests. This deployment uses static hosting, not WebSocket Functions |

Active browsers and other Render services can consume the shared hours. No keep-alive service was added to defeat sleep. If a quota or permission blocks operation, stop and use an approved free resolution—not a paid upgrade.

Official references: [Render Free](https://render.com/docs/free), [Render compute plans](https://render.com/docs/compute-plans), [Render Blueprint sync](https://render.com/docs/infrastructure-as-code), [Neon plans](https://neon.com/docs/introduction/plans), [Neon free quotas](https://neon.com/faqs/free-plan-limits-and-quotas), [Vercel Hobby](https://vercel.com/docs/plans/hobby), [Vercel limits](https://vercel.com/docs/limits).
