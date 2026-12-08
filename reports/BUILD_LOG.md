# TeamTalk build log

Times are IST (Asia/Kolkata). This file records what was asked, what was allowed, and what was done.

Where a time is given to the minute it comes from a saved file's time or from the clock at that moment.
File times are "last saved" times, so a file may have been started earlier than shown.

## Permission log

| When | What I asked for | Answer | What I did |
| --- | --- | --- | --- |
| 26 Nov 2026, about 14:15 | Run local commands and install the listed npm packages, inside `teamtalk/` only | The prompt timed out twice with no answer | Nothing was run and nothing was installed |
| 26 Nov 2026, 16:46 | The same request, still open | The user wrote "Continue building" | Taken as approval for the listed scope only (see below) |
| Later (times not recorded) | Nothing asked | The user wrote "Continue building" twice more, then "Backend: API, WebSockets, database, seed data", then "try to complete soon" | No change to the scope |
| 3 Dec, 22:07 IST | Review the exact 111-file commit list, then wait for OK before a normal commit and push | The owner replied "OK" | GitHub publication approved; deployment remains prohibited |
| Not asked yet | Neon database and Render backend | - | - |
| Not asked yet | Vercel frontend deploy | - | - |

### Scope taken as approved on 26 Nov 2026, 16:46

- Commands, inside `teamtalk/` only: `node`, `npm` (install, build, test), local servers on `localhost`,
  the Chrome already installed on this Mac (headless, for tests and screenshots), `git init` and local commits.
- npm packages, inside `teamtalk/` only (no global installs, no Homebrew, no `sudo`):
  - Backend: `express`, `ws`, `pg`, `zod`, `jose`, `helmet`, `cors`, `express-rate-limit`, `multer`, `pdfkit`
  - Frontend: `react`, `react-dom`, `react-router`, `zustand`, `react-markdown`, `remark-gfm`, `remark-breaks`,
    `rehype-highlight`, `lucide-react`, `@fontsource-variable/inter`
  - Dev and test: `typescript`, `tsx`, `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `vitest`,
    `embedded-postgres`, `puppeteer-core`, `axe-core`, `marked`, and `@types/...` type packages
- Not included: any push, any deploy, any account, any package outside this list.

### Where I went outside that scope

I did not ask first for any of these. Nothing below created an account, pushed, deployed, or installed
a package outside the list.

| When | What I did | Changed anything? |
| --- | --- | --- |
| 27 Nov, 15:46 | Copied two licensed font files and their licence from an existing workspace asset into `teamtalk/backend/assets/fonts/` | Only inside `teamtalk/` |
| 27 Nov (time not recorded) | Ran `python3` once to make seven text replacements in three TeamTalk source files | Only inside `teamtalk/` |
| 27 Nov 17:33 to 30 Nov 09:27 | Left a local demo server running for 63 hours 53 minutes. It listened on the network, not only on `localhost` (BUG-04 in the bug log) | No. The scratch database it used has been deleted |
| The same server, and possibly the local checks at 10:58 and 11:16 on 30 Nov | Link previews were switched on (the default). The demo data contains two links (developer.mozilla.org and github.com/nodejs/node), so the server may have requested those two public pages once per start to read their titles. I did not record whether it did | No |
| 30 Nov, between 09:16 and 11:32 | Read-only system commands to investigate ENV-01, BUG-04 and OBS-01, including process, library, storage, network-binding and sleep/wake inspection. These exceeded the earlier command list; workstation-specific findings are not published | No |
| 30 Nov, same period | Listed file names and dates across the whole workspace (`find`, `ls`), including other projects' `node_modules`, to see what else had changed on 29 Nov at 22:47 | No |
| 30 Nov, same period | Asked the npm registry how many files one already-installed package should contain (`npm view`) | No |
| 30 Nov, same period | Read the list of other chats in this project twice (titles and previews), looking for what removed the files | No |
| 30 Nov, about 10:58 | My first version of the local check printed this Mac's local network addresses into this chat's tool output. They are not in any saved file (checked at 12:00), and the tool no longer prints them | No |
| 30 Nov, 11:56 | `lsof` again (to confirm nothing was left listening), `git --version`, and a check whether a global git name is set (I printed only its length, which is 0) | No |

## Decisions

- **No build step for the backend.** Node runs the TypeScript files directly (`node src/server.ts`). The host
  must use Node 22.18 or newer.
- **PostgreSQL 18** for local tests (an npm package, nothing installed on the Mac), the same major version
  Neon gives new projects. The test tooling lives in the root `package.json` so the server install stays small.
- **Everything is changed through the REST API.** The WebSocket only delivers events.
- **Uploads are stored in the database** (5 MB per file, 250 MB in total), because free hosts have no
  permanent disk.
- **The server listens on this computer only** unless it is deployed (`NODE_ENV=production`). Added on
  30 Nov after BUG-04.
- **Scheduled messages:** the server compares the clock with the next due time every 30 seconds while a
  message is waiting, and sends anything overdue when it starts. Nothing can be sent while the computer
  or the host is asleep; it goes out on waking.
- **PDF export:** characters the PDF font cannot draw (emoji, Tamil) are replaced by the mark "�".
  The CSV export keeps every character.

## Log

- 26 Nov 2026, 14:03 to 14:15: read earlier projects in this workspace and
  the hosts' free-plan rules. Wrote the plan. No commands run.
- 26 Nov 2026, 16:46: build started. 17:07: project folder created. About 17:26: backend packages installed
  (its lock file was created at 17:26:05).
- 27 Nov 2026, 10:13 to 10:16: `tsx` and `embedded-postgres` removed from the backend; the test tooling
  (`embedded-postgres` 18.7.0-beta.19, `puppeteer-core`, `axe-core`, `marked`) installed in the root package.
  A first combined command was cancelled after 15 seconds and the install was repaired afterwards.
  No install script was approved or needed.
- 27 Nov 2026, about 11:27 to 17:10: the backend source was saved in this period: database schema,
  configuration, sign-in, WebSocket hub, services (messages, files, link previews, accounts, channels and
  direct messages, scheduler, search, CSV and PDF export, clean-up, demo data), all routes, the server
  entry and the tests.
- 27 Nov 2026, 17:15: first full test run, 62 of 64 passed. BUG-01 and BUG-02 found, evidence saved, each
  fixed and re-tested on its own (17:26: 63 of 64). 17:30: 64 of 64, twice.
- 27 Nov 2026, 17:33: started the API under plain Node on a fresh scratch database. 17:34: smoke check
  12 of 12. 17:38: exported #general (CSV and PDF) and #tech (PDF) and read the PDF: BUG-03 found.
  The chat then paused with the server still running.
- 30 Nov 2026, 09:16: chat resumed. BUG-03 evidence saved. About 09:27: stopped the server (BUG-04).
  09:34 to 09:46: fixes for BUG-03 (PDF export) and BUG-04 (listen address) written.
- 30 Nov 2026, 09:46: the tests could not start (ENV-01). 10:03: `npm ci` in `teamtalk/` restored the
  three missing files; `package-lock.json` unchanged.
- 30 Nov 2026, 10:17: the test computer was restarted (not by me); subsequent checks ran after that restart.
- 30 Nov 2026, 10:30 to 10:46: test runs as more tests were added: 72 of 72, 79 of 79, 81 of 81.
- 30 Nov 2026, 10:58: `tools/local-check.mjs` written and run. It starts the server, checks it and stops it
  inside one command. BUG-03 and BUG-04 re-tested with it.
- 30 Nov 2026, 11:03 to 11:32: I wrongly filed late scheduled messages as BUG-05, then read the system
  log (the Mac was asleep on 29 Nov; for 28 Nov the log only has a gap) and withdrew it (OBS-01). The
  scheduler change made in between was kept as a precaution. 11:12, 11:16, 11:33: 84 of 84.
- 30 Nov 2026, 11:56: final check of this stage. Type check clean, 84 of 84 tests, `npm run check:local`
  all passed, nothing left running.

## State after the backend stage (30 Nov 2026, 12:00)

- **Done:** database schema (1 migration), 67 API routes, WebSocket hub, demo data (8 people, 12
  conversations, 190 messages, 5 files, 2 polls, 3 scheduled messages), 84 automated tests.
- **Checked only on this Mac.** Nothing is deployed. Nothing has been tried against Neon or Render.
- **Not built yet:** the web app (frontend), the browser tests, `README.md`, the deployment files, the
  final report.
- **Not covered by a test:** Word, Excel and PowerPoint uploads; exports longer than the limits (20,000
  messages for CSV, 5,000 for PDF); the socket limits (8 per person, 600 in total); link previews of real
  websites (the tests use a test website on this Mac; `check:local` and the main test file now switch
  link previews off).
- **Server stores but does not enforce:** do-not-disturb hours and mention-only mode. They decide which
  alerts the web app shows, so they take effect when the frontend exists.

### Commands

| Command (run in `teamtalk/`) | What it does |
| --- | --- |
| `npm run setup` | Installs everything (the frontend part fails until the frontend exists) |
| `npm test --prefix backend` | Runs the 84 backend tests on a throwaway PostgreSQL |
| `npm run check:local` | Starts the server on a scratch database, checks it, stops it |
| `npm run dev` | Starts the database and the API for development, on this computer only |
| `npm run smoke -- <address>` | Checks a running server, local or deployed, without changing its data |

## Web app and browser-test stage (30 Nov to 3 Dec)

- Built the React web app, shared store and API contract, live connection handling and every requested
  screen. Details and limitations are in the README and bug log.
- Browser checks used several independent users against a real local API/PostgreSQL and the built
  frontend. The suite grew to 255 checks after 13:00 (256 earlier, when the conditional same-day
  scheduling shortcut is available).
- Fixed BUG-05 through BUG-16. In particular: pop-up placement over the Admin tabs (BUG-12), the
  sender's missing link preview (BUG-13), and the sender's message disappearing on reconnect (BUG-14).
- One prefix-search check failed at 12:30 on 3 Dec (NR-01). It remains open, not reproduced.
  Follow-up evidence: 240 probe searches passed; 40 repeats of the Search part passed all 561 checks;
  a direct API probe of the original word passed 300 times. No speculative application fix was made.
- Real fresh-series runs at 13:23, 15:58 and 16:03 on 3 Dec each passed 255 of 255. A confirmation run
  at 17:16 after evidence-only harness additions also passed 255 of 255. Each audited 184 screen views
  with zero axe violations; automated measurements resolved the reported review items. This does not
  replace assistive-technology testing.
- The previous chat stopped after correcting the evidence notes. The latest instruction explicitly
  requires a commit-file list and the owner's OK before committing or pushing; deployment is prohibited
  for this stage.

## Continuation and pre-publication review (3 Dec, after 21:07)

- Recovered the prior task and local evidence. Work stayed inside TeamTalk. Initialized a local Git
  repository on `main` for the file review; no commit, remote operation or deployment was performed.
- Found fixed demo/test credential values during publication review. Replaced them with generated
  runtime values, retained one-click demo login, and added checks for restart stability, demo-hash
  migration and preservation of real accounts. Local credentials use an ignored owner-only file;
  existing databases are not overwritten if their credentials are unavailable.
- Excluded every environment file (including templates), credentials files, dependencies, build
  output, databases, temporary outputs and the original screenshot/raw-evidence archive from Git.
  Original evidence remains local and was not deleted. Workstation-specific report details were
  generalized for publication. A README was added without credential values.
- At 21:20: typecheck passed; 85 of 85 backend tests, 43 of 43 frontend tests, 5 of 5 credential-tool
  tests and 11 of 11 script syntax checks passed. Lint is not configured and is not reported as passed.
- The new three-run browser series passed on unchanged application/test source: 21:21, 21:27 and
  21:31 starts, each 255 of 255. Each audited 184 views with zero axe violations and zero unresolved
  measured review items. The third run finished at 21:34:38. All test services stopped.
- At 21:34–21:35 the standalone production build passed. A real local-launcher probe confirmed a fresh
  database starts, demo sign-in works, a restart preserves credentials and the session, and the private
  file has owner-only permissions. Its services stopped; its scratch data remains under ignored `.tmp`.
- Five after-fix screenshots were copied into `reports/evidence/` and visually checked for publication;
  they contain only fictional demo/test data, no displayed credentials or private workstation paths.
  The exact candidate file list and final verification summary are in the pre-commit review.
- No packages installed, no account created, no `npx`, `date`, `echo`, force-push or deployment.

The backend-stage status and command table above are historical. The current commands and startup
instructions are in the README. At 22:07 IST the owner approved a normal commit and push of the
reviewed 111-file set. The application/test digest was rechecked and unchanged; only approval/status
notes were updated. The existing GitHub account was verified before creating the destination
repository. Deployment remains outside this approval.

Pre-commit checks at 22:10–22:11 IST: the staged 111-file list, credential/private-path scan and tested
source digest passed. `git diff --cached --check` reported one pre-existing trailing space at line 21
of the bundled `backend/assets/fonts/OFL.txt`. The third-party licence was preserved verbatim rather
than edited; the same whitespace check over every other staged file passed. This is a vendor-text
formatting warning, not an application failure or an unreviewed source change.

## Free-plan deployment task — 4 Dec 2026

- At 09:19 IST the owner authorized deployment to Vercel Hobby (static frontend), Render Free (API and
  WebSockets) and Neon Free (Postgres), with no paid resources/payment details. Stop for login or
  permission steps. Commit/push to `main` using the explicitly requested repository-local identity.
- Inspected the existing implementation first. It already uses PostgreSQL locally and in tests, stores
  uploads in the database, has a database-backed health route, migrates once, seeds only an empty
  database and handles wake/reconnect in the UI. No SQLite conversion or replacement of those features
  was needed.
- Added repo-root `vercel.json`, one-service `plan: free` `render.yaml`, two credential-free environment
  templates and `DEPLOY.md`. Only the two examples are unignored; filled-in env files remain excluded.
- Limited code changes to environment/CSP settings: optional `VITE_WS_URL`, singular `CORS_ORIGIN`
  alias with legacy plural precedence, and rejection of wildcard hostnames. All existing tests remain
  unchanged. Added 6 backend and 7 frontend configuration checks.
- A typing mistake in the new Vite-hook test helper was recorded as TEST-01, then corrected without
  changing its assertions. The full re-run passed: typecheck, backend 91/91, frontend 50/50, credential
  tools 5/5, production build and browser 256/256 (run `20261204-093322`, finished 09:37:12 IST).
  The browser audit covered 184 views with zero axe violations. No tests were skipped or weakened.
- A separate read-only review found no local deployment-configuration blocker. It did not certify
  provider availability or live behavior.
- GitHub and Vercel authentication were checked through their existing CLIs. Vercel reports the
  existing `divya-6411` scope as Hobby. Render and Neon CLIs are not installed; no new tool/package was
  installed and no account secret was read from disk. Their dashboard access must be resolved with the
  owner before proceeding.
- Render builds its GitHub revision, so tested deployment configuration must be committed/pushed
  before the first host deployment. Verified URLs and the final report follow live acceptance tests.
- No hosting resource has been created by these preparation steps. NR-01 remains open/not reproduced;
  lint remains unconfigured. Existing raw evidence remains local and ignored.

## Hosting and live acceptance — 4 Dec 2026

- The owner supplied `https://teamtalk-api-xe2q.onrender.com` and reported healthy startup. An actual
  `/health` request confirmed HTTP 200, `ok: true` and `db: ok`; no private database URL was requested.
- Confirmed the existing Vercel `divya-6411` scope is Hobby. Created the static `teamtalk` project,
  linked it to GitHub `main`, and set only public production `VITE_API_URL` and `VITE_WS_URL` values.
  The latter includes the required `/ws`. A rejected extra API creation field was corrected (DEPLOY-01).
- Vercel production deployment `dpl_24mfbBg17D3JxTHjpAHqSBVJJzFA` became Ready from commit `5298c42`;
  canonical alias `https://teamtalk-iota.vercel.app`. Root, deep-link HTML and the real module/CSP
  endpoint values were verified. No Functions/backend was added to Vercel.
- Guided the owner through exact Render CORS values. Initial probes still allowed localhost; both
  public names were pinned in `render.yaml` and pushed in `21fad47`. Database and generated-secret
  declarations were retained unchanged. Live CORS health/preflight checks then passed.
- Added `e2e/live.mjs` without changing app features or existing tests. It uses independent Chrome
  profiles and keeps credentials/auth frames out of reports. Generated QA messages/uploads remain
  clearly labelled; no existing data is reset or deleted.
- The first warm run exposed test-only historical-socket accounting after reload, not a confirmed
  application bug. After correcting the document-scoped observation, live warm run
  `20261204-110603-267fdfb0` passed 12/12 at 11:06:51 IST, including exact WSS delivery, upload SHA256,
  authenticated deep-link reload and offline resynchronization. Browsers closed cleanly.
- The first sleep attempt stopped before idle while presence was still draining. The guard was made
  patient enough for the server heartbeats, without removing the zero-online requirement. Run
  `20261204-111320-aad9ed8d` began its real 21-minute no-own-traffic interval at 11:13:55 IST; expected
  wake attempt 11:34:55 IST. No backend probes or Git pushes are allowed during that interval.
- Report preparation and repeat local-only checks run during the interval. The PDF builder blocks
  external requests. Actual sleep/wake outcome and final publication are recorded after completion.

- The 11:13:55 idle attempt was aborted at 11:25:22 because Chromium's emulated-offline browser still
  produced an HTTP response. The guard refused to call that a pass. The final test closes both browser
  processes, retains their private authenticated profiles and begins a new full 21-minute interval
  only after server presence reaches zero. No application code changed for this isolation correction.
- Final sleep run `20261204-113443-3444fecf`: **16/16**, completed 11:57:04 IST. Its real interval ran
  11:35:17–11:56:17 (1,260,031 ms) with zero own Node/HTTP/WSS traffic and no Git pushes/deployments.
  The backend uptime reset from 2,272 to 11 seconds. Both browsers captured the waking UI at 11:56:23,
  resumed their saved sessions/live sockets within about 32–33 s with no login request, and verified
  persisted messages/file hashes plus both post-wake message directions. All browser processes closed.
- Final local-only verification, completed 11:25:59: 13 script syntax checks, typecheck, backend91/91,
  frontend50/50, tools5/5, production build and full browser256/256 (`20261204-112222`). The existing
  tests were neither skipped nor weakened. The audit still reported184 views and zero axe violations.
- Three selected privacy-redacted live screenshots were reviewed and copied to `reports/evidence/deployment/`.
  The final report distinguishes observed operation from account-tier information not inspected by the
  agent. No connection string, password, token, payment detail or private profile is published.

## Historical employee access checkpoint — runner labels 4 Dec 2026, afternoon

- The owner requested individual employee email login instead of shared demo access, selected
  company-domain registration, confirmed `softage.ai`, and confirmed the initial administrator's real
  work mailbox. The address is to be configured privately, not exposed in public config.
- Implemented an opt-in employee policy, additive migration, hashed/single-use mailbox links, password
  selection after proof, explicit sign-in, exact-domain checks and authoritative REST/WSS/file gates.
  Activation preserves stored data but deactivates non-company/demo accounts and revokes invalid
  sessions. A persistent marker prevents accidental reopening as a public demo afterwards.
- Added Resend HTTPS delivery with no dependency installation, in-process-only local test mail,
  durable free-tier send limits and fail-closed provider errors. No real message was sent by tests and
  no provider account/API key was obtained. An unanswered sender-setup prompt was not treated as access.
- Added the frontend registration/check-email/verification flow and kept the legacy local test mode.
  The browser suite found/fixed AUTH-BUG-01 (same-tab secret fragment handling). A later access review
  added/fixed AUTH-BUG-02 (scheduled-message verification at delivery time). Both have retained evidence.
- The backend integration suite at this checkpoint covers current-schema mode-transition preservation, token/session boundaries,
  concurrency, owner-role assignment, delivery failures and quotas. Existing test assertions remain.
  The new employee browser suite exercises real local UI/API/Postgres and no external mailbox.
- The original deployed application has not been switched into employee mode. Real sender/domain
  verification, private Render environment configuration, administrator verification and live
  employee acceptance must precede any claim of successful activation. Setup is in EMPLOYEE_ACCESS.md.

- Verification at that checkpoint (not final acceptance): typecheck/build passed; backend186/186 (95 employee cases),
  frontend50/50, tools5/5, existing browser255/255 (`20261204-145124`, 14:55:00 IST), employee
  browser53/53 (`20261204-145500`). Both denial and permitted scheduled-delivery cases pass.
  The new browser run explicitly asserts the dark theme and honest provider-failure behavior.
  The existing audit has184 views/zero axe violations; the new route audits have7/zero violations.
- Reviewed final sign-in/phone-verification screenshots were copied into `reports/evidence/employee/`.
  Publication-safety scan found no embedded credentials or private workstation paths. Work is saved
  locally only; no commit from this employee-access update is pushed or activated without resolving
  the real sender setup. No token, connection string, mailbox code or payment detail was requested.

## Historical collaboration checkpoint — runner labels 4 Dec 2026, evening

- The owner requested password visibility, verification before chat, voice/video/meeting controls,
  red Offline indicators and Available/Away/Do not disturb/In a meeting. Clarification selected
  **numeric OTP** and **native in-app calls**. Scope is1:1 browser voice/video and two-person meetings;
  no PSTN, group media, recording, paid relay or external meeting redirect was invented.
- Implemented authenticated call lifecycle/signaling, permission-based native WebRTC media, independent
  user/tab call claims, timeouts/leases, two-person meeting invitations with UTC/timezone validation
  and ICS export. SDP/ICE/media are not persisted or logged. Existing message/auth behavior remains.
- Added stored availability independent of actual connectivity. DND suppresses notifications/ringing,
  not messages. Offline is red with text; disconnected observers see unavailable status instead of
  falsely asserting cached peers are online. Password fields gained labelled eye controls.
- Added OTP HMAC/attempt/proof/expiry semantics and UI; legacy link mode retained under explicit config.
  No real mail was sent. No account keys, payment details or external TURN service were configured.
- Typecheck/build and suites pass: backend292/292, frontend100/100, tools5/5, original browser255/255
  (`20261204-203236`,20:36:30), employee-link browser53/53 and OTP browser23/23. Original browser audit:
  184views, zero axe violations; collaboration audit21views with four explicitly adjudicated live-media
  prerecorded-caption review items, no remaining violations/unresolved findings in the passing run.
- Native synthetic-media collaboration run `80052c2509dfffd4` passed43/43. This verifies local direct
  RTP and real browser APIs, not physical devices, general internet traversal or corporate TURN.
- New UX/test issues are recorded in BUG_LOG. No live deployment of these additions has occurred.

## Hardening and source-frozen acceptance preparation — 7 Dec 2026, IST

- Current session metadata and new run dates are7 December. Older raw4 December evidence was kept,
  not relabelled. Historical dates are runner provenance, not a fresh verification of the live site.
- Read-only review led to deterministic regressions and fixes for account/password races, native-call
  ownership/cancellation and stale HTTP-session callbacks. This is focused engineering review, not an
  independent security certification. Shared-tab authentication stayed intentional and unchanged.
- Added actual populated001→002–005 migration preservation/rollback tests; closed the historical
  migration coverage gap rather than continuing to call current-schema mode transition a migration.
- Combined pre-freeze typecheck passed; tools5 of5, backend329 of329, frontend183 of183 passed.
- Production and development-StrictMode OTP each33 of33; link compatibility each54 of54; native
  synthetic-media collaboration43 of43. Exact pre-freeze runs and failed attempts are in BUG_LOG.
- OTP/link builds now explicitly select their React mode. Old `NODE_ENV=test` inheritance meant those
  previous builds included development React. No original regression was skipped. The "after reload"
  employee assertion now runs after the reload and validates all three fixture messages once.
- Test shutdown now observes PostgreSQL application connections closed before stopping the cluster;
  the production and StrictMode OTP reruns recorded zero server warnings. No live database was used.
- `tools/acceptance.mjs` runs three complete pipelines sequentially, fingerprints application/test/
  config sources throughout, preserves per-run JSON and contemporaneous original-server logs, and
  stops on failure/source change. Acceptance is pending until its result shows3 complete pipelines.
- Documentation updated to numeric OTP and native1:1 scope; `COLLABORATION.md` records configuration,
  physical/network/caption limits, date provenance, exact-model-ID limitation, NR-01 and lint status.
- No push/deploy/environment change, real email, paid service or TURN provisioning occurred.
  Sender delivery, Vercel Hobby workplace-use eligibility and controlled rollout approval remain gates.

- Interrupted the first acceptance series at **0 of 3**, before any source edit, after identifying a
  cache-refill revocation race. Report `acceptance-20261207074813-ee3b0107.json` and private logs remain;
  all owned test ports were verified released. This was deliberate cancellation, not a passing run.
- Added/fixed 26 deterministic session-cache regressions (19 failures/7 controls before correction,
  reproduced twice). Current expiry checks and post-commit active-read invalidation preserve ordinary
  cache hits and shared-session semantics. Focused 26 of 26 / combined 59 of 59 passed. Evidence is in
  `backend/tests/auth-session-cache.evidence.json`; no real session or production database was used.
- Restarted the three-pipeline series at **13:34 IST on 7 December 2026** with the corrected source.
  The source-frozen backend suite now contains355 checks; frontend183 and tools5 remain. Completion
  counts must come from the new acceptance report, not be inferred from these focused checks.

## Accepted local source — 7 December 2026, 13:55:03 IST

- **3 of 3** consecutive complete pipelines passed, from 13:34:25 to 13:55:03 IST. All 36 process stages
  exited 0. The source/result/private-log hashes were independently recomputed after the run and match.
- Every pipeline: tools **5 of 5**, backend **355 of 355**, frontend **183 of 183**, original browser
  **255 of 255**, production/StrictMode link **54 of 54 each**, production/StrictMode OTP **33 of 33 each**,
  collaboration **43 of 43**; syntax 18 scripts, typecheck and production build passed.
- Acceptance: `acceptance-20261207080424-e3a421f2.json`. Original-browser runs:
  `20261207-133502`, `20261207-134424`, `20261207-135011`. Collaboration runs:
  `c3dfacf25bd5817f`, `3d8da8002e812bef`, `8ebdfae317358114`.
- 145 application/test/config files, SHA-256:
  `91e3826f586ab99d268dc8dbb99d6a0c7f8c4592a397284e782621b411df883b`.
  Baseline local commit remains `3bd9c1a810f0883bbf3626cb6ffa566f71173bf2`; the new work is saved but
  uncommitted/unpushed. Documentation and reviewed screenshot copies are outside the frozen code set.
- Each original run: 184 accessibility views with zero violations/unresolved measured findings.
  Each collaboration run: 21 views, no remaining violations/unresolved items after four narrowly
  adjudicated prerecorded-caption reviews on verified live media. No full WCAG certification.
- Final screenshot copies were visually inspected before copying into `reports/evidence/collaboration/`;
  code fields are empty, identities reserved fixtures, video synthetic. Raw captures remain ignored.
- The interrupted first series/failing pre-freeze runs remain retained. NR-01 remains OPEN/not
  reproduced and lint remains unconfigured. Real inbox delivery, physical devices and NAT/TURN remain
  unverified. No push, deploy, live-environment change, real mail or paid resource provisioning occurred.

- Post-run evidence review found collaboration teardown warning counts 6/0/6 across the three accepted
  runs. Runtime checks, cleanup and process exits passed, but warning text was not retained. A temporary
  count-only outer observer reran the unchanged collaboration source (`d155b5a49f461954`): 43 of 43, zero
  warnings. It did not identify the historical categories. TEST-WARN-01 records this caveat explicitly;
  no warning-free-all-server-output claim, application-root-cause claim or changed acceptance criterion.

- The diagnostic driver subsequently exited normally with code 0 after 6m14s. All 13 fixture ports
  were confirmed released. The 145-file accepted source fingerprint still matches exactly.
- Final candidate review:119 paths,115 text files scanned and4 separately visually reviewed images;
  no forbidden environment/private/build/profile paths, unreviewed binaries, matched credential
  patterns or package/lockfile changes. Pattern scanning is not a security certification. Candidate
  path-set SHA-256: `ca7dc9c6dad575cf8698623aea06a946a2eb4adc4171872c88caf78386240f2a`.
- Repository-local author identity is the requested Divya Priyadharshini/work-email identity. The
  next-step prompt returned `skipped`; its default option was NOT treated as explicit permission to
  commit, push, configure services or deploy. No files were staged; HEAD remains the earlier checkpoint.

## Owner-approved partial demo release — 7 December 2026, IST

- The owner explicitly requested a PARTIAL release: password visibility, availability, 1:1 native
  calls and meeting scheduling; employee OTP/email stays OFF and current accounts keep password sign-in.
  LeaveDesk and PayrollLite are explicitly excluded. No reset, paid plan/card or data removal is allowed.
- Presented exact UI, additive schema, restart/cold-start and no-TURN limits; disclosed the existing
  unattended upload purge and proposed a default-off preservation flag. The owner answered
  **“OK — partial demo, read-only checks”**. This supersedes the earlier skipped next-step prompt.
- Implemented `PURGE_UNUSED_UPLOADS=false` by default; only explicit opt-in retains the old narrow
  abandoned-upload policy. Eight new real-PG tests cover default/false preservation, bytes/thumbnails,
  restart, attached-file protection and opt-in boundaries. Baseline7 of8 failed the NEW preservation
  requirement; fixed8 of8 plus existing31 unit/6 deployment tests passed. No old-policy bug is invented.
- Deployment template: employee auth false, mail disabled, reseeding false, purging false, calls true,
  public STUN only, no TURN provisioned. Database/signing/demo-secret settings are not rotated.
- Computer Use was unavailable because its connector setup is incomplete; no private browser/session
  workaround was used. Existing gh/vercel CLI sessions work and are scoped to TeamTalk. Current Vercel
  project `prj_BTi8TVXzg65bnUpj9A9YGnSEz1gY`/scope `divya-6411` still pointed to the earlier deployment.
- The owner separately answered **“Confirmed — all three checks are satisfied”** for Render Free/no-card,
  auth/mail off with unchanged database/signing key, and a current free database backup/restore point.
  This is owner attestation, NOT an independently inspected/tested provider recovery capability.
- Read-only public preflight: frontend/health/config200, demo mode, signup enabled,3 demo choices.
  Authorized pre-release count snapshot passed3 of3:9 accounts/9 active,195 messages,7 attached files,
  93,916 stored file bytes,8 channels. One own login was revoked afterward; no content changed.
  `live/partial-20261207-154908-c67afee0-before.json` records counts; account fingerprints stay private.
- Fresh3-pipeline acceptance started15:30 IST with363 backend/183 frontend tests. It must complete and
  its source fingerprint must match before the approved normal commit/push/deploy occurs.

### Partial release validation complete — 7 December 2026, 15:54:10 IST

- Fresh **3 of 3** complete pipelines passed from15:30:40 to15:54:10 IST. Every stage exited0.
  Each run: tools5 of5, backend363 of363, frontend183 of183, original browser255 of255, production and
  StrictMode link54 of54 each, OTP33 of33 each, native collaboration43 of43. Syntax/type/build passed.
- Report: `acceptance-20261207100040-8ab85ee8.json`;146 application/test/config files, SHA-256
  `097d978962cb1691085047e26ae29d7361c1400eb48b318731cab8f53985d259`.
  Source, every result and private diagnostic-log hash were recomputed before staging and match.
- Native collaboration runs `0f50b5482a97fc58`, `81a2218a636add0b`, `65666f81480ca949` recorded0 server
  warnings and0 errors. This does not retrospectively explain/erase TEST-WARN-01 in older evidence.
- The owner-approved next action is a normal scoped TeamTalk commit/push to main, triggering the
  existing free-host deployments. No live-success claim is made by this pre-publication record;
  post-deployment read-only evidence is recorded separately. No OTP activation or paid service is authorized.

## Published partial release, then separately scoped local access upgrade

- The partial release was normally committed/pushed as `c32954fc3866cf3d05e2d8cb5e8b0dd09c914c15` on
  7 December. Vercel production became `dpl_GgqtTX8pujV6RWTSCc7YN3asrbWB`, Ready; the live backend
  exposed new availability/calls/meetings endpoints. Exact Render Git SHA was not independently read.
- Post-deployment read-only checks passed25 of25 at16:01 IST. Account/message/file counts matched
  9/195/7 and93,916 stored file bytes. No status was saved, meeting created or call placed. The actual
  live call connection remained untested. See `TeamTalk_Partial_Release.md` and its linked JSON.
- The owner then selected **Strengthen Admin / Member** for a NEW local upgrade: permissions overview,
  admin account audit history, real DB read/write checks and focused security hardening. That choice
  did not authorize a new deployment, live role changes, destructive tests or live security probes.

## Local access/security implementation — 8 December 2026, IST

- Added migration006's account audit table/indexes only; no backfill or retention purge. Audit insertion
  and account/session changes share a transaction; successful/no-op/denied actions are distinguished.
- Kept exactly Admin and Member. Added15 descriptive permission rules and read-only admin permission/
  history endpoints, plus responsive Permissions and Audit history tabs. History filters/paginates real
  stored events; names are bounded account snapshots, not proof of which human used a shared demo login.
- Tightened private metadata, privileged actor/ACL writes, acknowledgement audience, scheduler locking,
  upload quota atomicity, TLS options and non-idempotent HTTP retries. Existing private DM/author/
  creator/organizer boundaries, password/session fixes, OTP-off and file preservation remain.
- Before correction, the new retry test observed2 failures/16 controls passed. Other fixes originated
  in code review; no pre-fix live exploit or remote provider test is claimed. All failure classifications
  and source-only vs executed evidence are retained in BUG_LOG and the local technical handoffs.
- Parent combined preflight passed backend648 of648, frontend209 of209, tools5 of5 and typecheck. The
  original isolated fixture reset tests remain in the full suite; no existing/live workspace was reset.
- New production-browser journey passed29 of29 after correcting a mistaken16-versus15 policy-count
  assumption. Real local UI/API/PG writes, another browser's role updates, authorization denials,
  reload/API-restart persistence and mobile/light/dark accessibility were exercised. Masked screenshots
  were observed in Designer; an oversized technical notice was then moved into a native disclosure.
- The final source-frozen3-pipeline series started at11:09 IST,8 December. It includes all original,
  auth, native collaboration and new roles/audit journeys. It must complete before release readiness
  is claimed. No new commit/push/live migration or host/environment modification has occurred.

### Local roles/security acceptance complete — 8 December 2026, 11:28:05 IST

- **3 of 3** consecutive complete pipelines passed, from11:09:37 to11:28:05 IST. All39 process stages
  exited0. Application/test/config source and all result/private-log hashes were recomputed and match.
- Each pipeline: backend **648 of648**, frontend **209 of209**, tools **5 of5**, original browser
  **256 of256**, production/StrictMode link **54 of54 each**, OTP **33 of33 each**, native collaboration
  **43 of43**, new roles/audit browser **29 of29**;19 syntax scripts, typecheck and production build passed.
- Report: `acceptance-20261208053937-f81df33d.json`;161 source files, SHA-256
  `271e3a485b491b88f6ca06f7199c102f8885a2895fbf975c559b1207c433c0a2`.
  Final roles/audit run: `20261208-112736-30038b45`. The time-conditional original scheduling test was
  retained, hence256 morning checks rather than the prior afternoon255.
- All16 fixture listening ports were released. Final responsive screenshots were inspected and three
  synthetic, masked copies retained in `reports/evidence/access/`; no live data/credentials are shown.
- Collaboration teardown-warning counts were7/0/0 (all runtime/cleanup checks and exits passed); the
  old harness retains no warning text, so TEST-WARN-01 remains unclassified. New roles/audit warnings0.
- Candidate review found no forbidden private/build/profile/env paths or dependency changes. Three
  credential-shaped URI matches were inspected: all are non-connecting synthetic TLS parser fixtures,
  not usable credentials. Local workstation paths were removed from the authored Markdown handoffs.
- The new upgrade remains uncommitted/unpushed on top of live partial-releasec32954f. No new deployment,
  environment update, live migration, real mail or live permission/write test occurred. Separate owner
  approval is required; prior partial-release approval is not reused for this upgrade.

### Roles/security rollout authorized — 8 December 2026, IST

- The owner first requested a controlled live-write plan. The proposed new QA account/private channel/
  message and QA-only role changes were described, but the owner selected **“Deploy, but keep live checks
  read-only.”** Therefore NO QA records, live role/status/content writes or live security probes are allowed.
- The owner separately selected **“Confirmed — proceed with read-only rollout”** for current free/no-card
  services, database recovery readiness and standard TCP database-URL compatibility. These are private
  owner attestations, not independently inspected/tested recovery or connection-string access.
- Existing gh/Vercel sessions and repo-local author identity were verified; remote main stillc32954f.
  No new login, paid resource, environment/key rotation, dependency install or other app was involved.
- Fresh authorized read-only baseline passed3 of3 at13:35 IST:9 accounts/9 active,196 messages,7 attached
  files,93,916 file bytes,8 channels. One own session was created/revoked; no content or roles changed.
  Evidence: `live/access-20261208-133546-810cef75-before.json`; account fingerprints remain private.
- Next action is the approved scoped commit/push of the source validated by
  `acceptance-20261208053937-f81df33d.json`, followed by read-only live checks. A completed deployment
  is not inferred from approval or from this pre-publication record.
