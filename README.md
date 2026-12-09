# TeamTalk

A lightweight team communication app: channels, direct messages and live conversations in a responsive three-pane workspace.

**Live demo:** [teamtalk-iota.vercel.app](https://teamtalk-iota.vercel.app) · **API:** [teamtalk-api-xe2q.onrender.com](https://teamtalk-api-xe2q.onrender.com) · **Source:** [GitHub](https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk).

Deployment and live verification are recorded in [the report](reports/TeamTalk_Deployment_Report.md); setup is documented in [DEPLOY.md](DEPLOY.md). This is a public demonstration project, not a security certification or a claim of production readiness. Use the canonical frontend link above; other Vercel aliases are not automatically allowed by CORS.

Historical demo evidence, carrying **4 December 2026 runner timestamps**: live smoke **12 of 12**, genuine 21-minute Render idle/wake **16 of 16**, local browser **256 of 256**, backend **91 of 91**, frontend **50 of 50**, tools **5 of 5**. This is not acceptance evidence for the newer OTP/calling source. The waking UI was captured and both saved sessions reconnected in about 32–33 seconds in that run, not a latency guarantee. The [historical PDF](reports/TeamTalk_Deployment_Report.pdf) remains unchanged. Later session metadata/current work is dated **7 December 2026 IST**; older raw evidence is not silently relabelled.

## Features

**Task Management and workspace sections:** `/tasks` provides employee assignments/progress,
explicit team monitoring, HR read-all views, final manual reviews and Admin-owned reporting/status
management. Global roles remain Admin/Member; no links, HR grants or account activation are automatic.
The screenshot-inspired sidebar reuses existing **Chats, Updates (announcements), Communities
(channel browsing), Media (file search), More → Starred (saved messages)** and adds participant-only
**Calls history**. **Meta AI** is a disclosed external link, not a built-in assistant or content-sharing integration.

The owner authorized publication on **9 December 2026**, accepted the risk for recreatable
demo/sample data and explicitly chose the reuse-existing feature scope. No database reset or real
employee grants are implied. The public demo remains unsuitable for confidential employee/HR data.
Rollout scope and exact combined-source verification are recorded in the pre-publication
[release report](reports/TeamTalk_Task_Navigation_Release.md).

**Final combined-source acceptance, 9 December 2026 at 12:49:32 IST:** **3/3 full pipelines,
45/45 stages** on unchanged source, including **874/874 backend, 423/423 frontend, 62/62 tasks
and 83/83 workspace-section browser checks per run**. Existing chat/auth/collaboration/Admin
stages remain included. [Exact acceptance record](reports/acceptance-20261209064120-f5839b33.json).
Build and test-process timing caveats are retained in the report; automated checks are not a security certification.

**Historical task-only acceptance:** 8 December 2026 at 23:02:54 IST, 3/3 pipelines, 42/42 stages,
681/681 backend, 291/291 frontend and 62/62 task-browser checks per run.
[Exact earlier task acceptance](reports/acceptance-20261208165906-0e3180f6.json) and
[historical local review](reports/TeamTalk_Task_Management_Local.md). It is not reused for the
subsequent navigation, call-history, privacy and release-wording changes. Warning caveats are retained.

**Roles and database-security upgrade:** Admin tools include a fixed Admin/Member permissions overview
and atomic account audit history, with tighter database/authorization checks. No existing role is
automatically changed. The owner approved a rollout with read-only live checks; exact publication and
verification status are recorded in [BUILD_LOG](reports/BUILD_LOG.md) and the
[update report](reports/TeamTalk_Roles_Database_Security_Update.md).

Historical roles/audit verification completed **8 December 2026 at 11:28 IST: 3 of 3 complete pipelines passed**,
including 648 of 648 backend, 209 of 209 frontend and 29 of 29 new roles/audit browser checks per run.
[Exact new acceptance record](reports/acceptance-20261208053937-f81df33d.json).

**Partial release: OTP is disabled in this release. Existing accounts keep normal email/password sign-in.**

The partial release preserves all uploads by default (`PURGE_UNUSED_UPLOADS=false`) and does not reseed
the existing database. Deployment status and the refreshed preservation-check acceptance are recorded
in [BUILD_LOG](reports/BUILD_LOG.md); a source change alone does not update the hosted site.

**Optional employee-access mode (OFF):** implements exact-domain registration using a **six-digit
numeric email OTP**, then password setup and explicit password sign-in. It is not enabled by this
partial demo release. Activation still requires proven delivery and separate employee-rollout approval.
The current public-demo signup/sign-in behavior remains. Details and limitations are in
[EMPLOYEE_ACCESS.md](EMPLOYEE_ACCESS.md) and [the update report](reports/Employee_Authentication_Update.md).

**Partial build contents:** password show/hide buttons, live availability choices, red Offline
indicators, native 1:1 WebRTC voice/video and two-person meeting invitations/calendar export.
Direct-media tests do not certify restrictive networks without TURN. See [COLLABORATION.md](COLLABORATION.md)
for usage, limitations and the distinction between local and live verification.

**Partial-release local acceptance, 7 December 2026 at 15:54 IST:**
**3 of 3 consecutive full pipelines passed**, including the upload-preservation safeguard, on one
unchanged source fingerprint: backend 363 of 363, frontend 183 of 183, tools 5 of 5, original browser 255 of 255,
link 54 of 54 and OTP 33 of 33 in both production and development-StrictMode, collaboration 43 of 43.
Syntax/typecheck/build passed; **lint is not configured** and **NR-01 remains open/not reproduced**.
See the [exact acceptance record](reports/acceptance-20261207100040-8ab85ee8.json).

**Hosting gate:** [Vercel Hobby](https://vercel.com/docs/plans/hobby) is personal/non-commercial. Its
suitability for workplace production cannot be assumed; no paid upgrade or alternative host has been
silently provisioned. Keep confidential employee data out of the public demo.

- Public/private channels, membership, topics, descriptions and archiving.
- Direct messages and small group conversations.
- WebSocket delivery, typing indicators, presence, unread counts and paginated history.
- Threads, mentions, reactions, own-message editing/deletion, Markdown and code blocks, link previews.
- Images/documents with size/type/content validation, image previews and a per-channel files tab.
- Pins, saved messages, full-text message/file search and channel/person/date filters.
- Admin-only announcements with read confirmations and counts.
- Single/multiple-choice polls with live results; scheduled messages.
- Channel mute, mention-only notifications and do-not-disturb hours.
- Admin member/role management and channel CSV/PDF exports.
- Light/dark themes, persistent theme selection, desktop and phone layouts, reconnect feedback.

The fictional **Sunbird Studio** demo has eight people, twelve conversations and seeded messages, files, polls and scheduled messages. Three one-click demo accounts are offered on the sign-in screen. These are public shared accounts: never put private information in a demo workspace.

## Stack and structure

| Folder | Purpose |
| --- | --- |
| `frontend/` | React, TypeScript, Vite, Tailwind, Zustand; static browser application |
| `backend/` | Express REST API, `ws` WebSocket hub, PostgreSQL via `pg`; TypeScript executed by Node |
| `shared/` | Shared API types |
| `e2e/` | Multi-user Chromium tests, accessibility/layout audit and bounded local service supervisor |
| `tools/` | Local development, credential storage, smoke checks and evidence helpers |
| `reports/` | Bug log, build/permission history and test results |

Every mutation uses the REST API; WebSockets deliver events. Uploaded bytes are kept in PostgreSQL, not an ephemeral host filesystem. There is no backend compilation step. Use Node **22.18 or newer**, npm and PostgreSQL; local development/tests start an embedded PostgreSQL supplied by an existing project dependency.

## Run locally

From the project folder:

```sh
npm run setup
npm run dev
```

The development launcher starts the database, API and frontend on loopback only:

- Web app: <http://localhost:5310>
- API: <http://localhost:4310>
- Database: localhost port 54320

Stop the launcher with Ctrl+C; it stops its child services. `node tools/dev.mjs --api-only --no-watch --max-seconds 120` is a bounded API-only alternative. The launcher has an explicit `--reset` option that destroys the selected local database; do not use it unless you intend to discard that data.

### Credentials and existing local data

No fixed demo password, signing key or database password is shipped in source.

- Local database credentials and the default signing secret are generated once and saved to the adjacent `.devdb.credentials.json`, with owner-only file permissions. Both this file and the database are Git-ignored. Keep a private backup if you need the local database later.
- Demo credentials are derived at runtime from the host's signing secret using a domain-separated HMAC. They remain stable across restarts with the same secret and are supplied to the one-click demo buttons. **They are intentionally public while demo mode is enabled**, not private employee accounts.
- At startup in demo mode, only the three marked demo accounts have legacy hashes synchronized. Real account passwords and conversation data are not reset.
- If an older local database has no credentials file, the launcher refuses to guess or overwrite it. Supply its existing database password privately through `DEV_DB_PASSWORD`, or select a new `DEV_DB_DIR`.
- Test credentials are generated per run. The browser-test supervisor keeps its signing secret through API stop/start tests.

At the owner's request, two credential-free templates are included: `backend/.env.example` and `frontend/.env.example`. Real environment files remain ignored. Set private values through the process environment or hosting dashboard; never paste credentials into source, reports, commits or chat. The backend template leaves both required secret fields empty.

## Configuration

For a separately hosted backend, set at least `DATABASE_URL`, a strong `JWT_SECRET` of at least 32 characters, and `CORS_ORIGIN` containing the exact frontend origin. The existing `CORS_ORIGINS` alternative still supports several comma-separated exact origins and takes precedence if both names are set. `NODE_ENV=production` changes the bind address to accept the host's connections. Use `PORT` and `TRUST_PROXY_HOPS` as required by the actual host setup. No secret belongs in any `VITE_` variable.

| Variable | Meaning |
| --- | --- |
| `VITE_API_URL` | Public API origin compiled into the frontend; local default is `http://localhost:4310` |
| `VITE_WS_URL` | Optional full public WebSocket URL; otherwise derived from the API origin with `/ws`. Use HTTPS/WSS in production |
| `CORS_ORIGIN` / `CORS_ORIGINS` | Exact allowed frontend origin(s), shared by REST and WebSocket checks |
| `DEMO_MODE` | Enables the public demo buttons and demo-only operations; off by default outside the local launcher |
| `SEED_DEMO` | Seeds an empty database; defaults to the demo-mode setting |
| `ALLOW_SIGNUP` | Allows account creation; on by default. Turn it off for an invite-only workspace |
| `WORKSPACE_NAME` | Workspace display name |
| `MAX_FILE_MB` / `STORAGE_LIMIT_MB` | Per-file / overall upload limits; defaults 5 / 250 MB |
| `LINK_PREVIEWS` | Fetches titles/descriptions of public links; on by default |
| `SESSION_DAYS` | Session lifetime; defaults to seven days |

`backend/src/config.ts` is the complete, validated settings contract. Invalid settings are reported by name, not by printing secret values. `FAST_PASSWORD_HASH` and `LINK_PREVIEW_ALLOW_PRIVATE` are test-only switches and are ignored in production.

## Checks

```sh
npm run typecheck
npm test
npm run build
node e2e/run.mjs --quiet
```

- `npm test` includes the local-credential tests, real PostgreSQL/API/WebSocket tests, frontend logic tests and additive deployment configuration checks.
- Browser tests use the installed Chrome via `puppeteer-core`, not a downloaded browser. The harness builds the frontend and starts/stops its own test database and API. It includes a real server stop/restart, multiple signed-in people, light/dark checks and an axe-core audit at desktop/phone widths.
- `node e2e/run.mjs --scratch --quiet` keeps trial screenshots separate. Failed real runs retain screenshots, diagnostics and the server log locally. Do not run overlapping copies of the browser suite: its test ports are fixed.
- `npm run smoke -- <API-origin>` checks a running API without changing application data.
- **Lint is not configured.** Typecheck and Node syntax checks are not a substitute. No new lint package was installed without approval.

See `reports/BUG_LOG.md` for individual fixes and evidence, `reports/BUILD_LOG.md` for the work/permission record, and `reports/e2e-results.json` for the latest browser run. Original screenshots and raw evidence remain local under `reports/screenshots/` and are excluded from Git to avoid publishing credentials or workstation-specific details; any published pictures are separately reviewed copies.

## Limits and deployment status

- **NR-01 remains open, not reproduced:** one prefix-search browser check failed once. The recorded follow-up had 240 probe searches and 561 checks in a 40-round search repeat, all passing; a later direct API probe also passed. This is not recorded as a fixed bug. New failures retain more diagnostics.
- Accessibility checks are automated. They do not replace screen-reader, voice-control or physical-device testing.
- Link-preview tests use a local test website; they do not establish compatibility with every external site.
- PDF export replaces unsupported glyphs, including Tamil and emoji, with a visible replacement mark. CSV preserves Unicode text.
- The scheduler runs only while the backend is awake; overdue messages are sent after it wakes. It is not an always-on delivery guarantee.
- Demo access is public. JWT authentication, hashed passwords, access rules and upload checks do not make a public demo suitable for confidential business data. Upload validation is not antivirus scanning.
- The hosting split is a static frontend on Vercel Hobby, a WebSocket backend on Render (Blueprint specifies Free) and the owner-provisioned PostgreSQL/Neon Free setup. Configuration, measured verification and dated quota references are in `DEPLOY.md` and the deployment report. The private database connection/billing account was not inspected by the agent. Do not upgrade or add payment details.
- The owner authorized this free-tier deployment on 4 December 2026. Stop for login or repository-access permissions. Do not infer permission for paid services, destructive changes or unrelated projects from the presence of build scripts.

The PDF fonts and their licence are in `backend/assets/fonts/`. Other runtime dependencies and their versions are listed in the three package manifests/lockfiles.
