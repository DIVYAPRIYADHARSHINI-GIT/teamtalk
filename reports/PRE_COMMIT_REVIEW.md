# TeamTalk — pre-commit review

**3 December 2026 · IST · pre-commit snapshot, approved at 22:07 IST**

Proposed destination: `github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk`.

At the time of this review, the local repository was on `main` with nothing staged or committed and no remote operation or deployment performed. The owner subsequently replied **OK** at 22:07 IST, approving a normal commit and normal push of this exact list. This document preserves the review snapshot, not a live GitHub status. No force-push, deletion or deployment is authorized.

## Work completed

- Continued TeamTalk only and recovered the interrupted test/evidence state.
- Updated the bug/build logs, including BUG-12 (Admin tabs covered by pop-ups), BUG-13 (author's missing preview), BUG-14 (sender's message disappearing on reconnect) and open NR-01.
- Removed fixed demo/test credential values from source. Credentials now come from runtime generation/derivation; real accounts are not reset. Local database credentials are kept in a private ignored file.
- Kept one-click demo login without displaying its password. Added regression checks for credential persistence and preservation of real accounts.
- Added the README, verification record and five visually reviewed after-fix screenshots.

## Verified results

| Check | Result |
| --- | --- |
| Browser run 1, 21:21:04–21:24:45 | **255 of 255** |
| Browser run 2, 21:27:17–21:30:58 | **255 of 255** |
| Browser run 3, 21:31:05–21:34:38 | **255 of 255** |
| Accessibility, each browser run | 184 screen views; zero axe violations; zero unresolved measured review findings |
| Final backend/frontend typecheck, after browser series | Passed |
| Backend tests | **85 of 85** |
| Frontend tests | **43 of 43** |
| Local credential-tool tests | **5 of 5** |
| Node script syntax checks | **11 of 11** |
| Standalone production build | Passed |
| Real local launcher: fresh start and existing-database restart | Passed; demo login and session preserved; private-file permissions checked; services stopped |
| Lint | **Not configured — not reported as passed** |

The application/test source was unchanged throughout the three browser runs. All commands were local. Test details and the source digest are in `verification.json`; the latest browser assertions are in `e2e-results.json`.

## Still open

1. **NR-01, not reproduced:** a prefix-search check failed once in the earlier chat. Follow-up evidence: 240 probe searches, 561 checks in a 40-round search repeat, and 300 direct API probes passed. Nothing was changed in the search implementation and the finding remains open.
2. **Lint:** no lint tool is configured, and no unapproved package was installed. Adding one requires separate approval.
3. **Commit/push:** approved at 22:07 IST for this exact list; this review snapshot is not evidence of remote push completion.
4. **Deployment/live testing:** not performed and not authorized in this stage. No live URL exists for this project yet.

Automated accessibility results do not replace testing with assistive technology or physical devices. PDF and free-host/scheduler limitations are documented in the README.

## Publication boundary

- No `.env` files, including `.env.example`, are proposed.
- No private credential files, keys, dependencies, database files, temporary outputs, hosting metadata or build output are proposed.
- Fixed demo/test credential literals were removed. Candidate-text review found no remaining credential values or private workstation paths; runtime variables and cryptographic code necessarily remain.
- Original screenshots/raw logs are preserved locally under ignored `reports/screenshots/`; they are **not** included. Some historical bug-log links intentionally point to that local archive.
- The **five** PNGs listed below were inspected individually. They show fictional demo/test data, not displayed credentials or private user information. The two other binary candidates are licensed font files.
- No original bug evidence was deleted. No new packages, accounts or hosting resources were created.

## Proposed contents: 111 files

| Group | Files |
| --- | ---: |
| Root README, ignore rules and package manifests | 4 |
| Backend source, migration, tests, config and licensed fonts | 48 |
| Frontend source, tests, config and public assets | 36 |
| Browser-test harness | 4 |
| Shared API types | 1 |
| Local tools and credential tests | 7 |
| Reports, verification and reviewed evidence | 11 |
| **Total** | **111** |

### Exact file list

```text
.gitignore
README.md
backend/assets/fonts/NotoSans-Bold.ttf
backend/assets/fonts/NotoSans-Regular.ttf
backend/assets/fonts/OFL.txt
backend/assets/fonts/README.md
backend/migrations/001_init.sql
backend/package-lock.json
backend/package.json
backend/src/api.ts
backend/src/app.ts
backend/src/auth/middleware.ts
backend/src/auth/password.ts
backend/src/auth/tokens.ts
backend/src/config.ts
backend/src/context.ts
backend/src/db.ts
backend/src/http.ts
backend/src/limits.ts
backend/src/migrate.ts
backend/src/routes/admin.ts
backend/src/routes/auth.ts
backend/src/routes/channels.ts
backend/src/routes/files.ts
backend/src/routes/inbox.ts
backend/src/routes/messages.ts
backend/src/routes/shared.ts
backend/src/server.ts
backend/src/services/access.ts
backend/src/services/channels.ts
backend/src/services/cleanup.ts
backend/src/services/dto.ts
backend/src/services/export.ts
backend/src/services/files.ts
backend/src/services/messages.ts
backend/src/services/previews.ts
backend/src/services/scheduler.ts
backend/src/services/search.ts
backend/src/services/seed.ts
backend/src/services/text.ts
backend/src/services/users.ts
backend/src/types.ts
backend/src/ws/hub.ts
backend/tests/api.test.ts
backend/tests/extras.test.ts
backend/tests/global-setup.ts
backend/tests/helpers.ts
backend/tests/unit.test.ts
backend/tsconfig.json
backend/vitest.config.ts
e2e/guard.mjs
e2e/lib.mjs
e2e/run.mjs
e2e/services.mjs
frontend/index.html
frontend/package-lock.json
frontend/package.json
frontend/public/favicon.svg
frontend/public/theme.js
frontend/src/App.tsx
frontend/src/components/AdminPage.tsx
frontend/src/components/AuthPage.tsx
frontend/src/components/ChannelView.tsx
frontend/src/components/Composer.tsx
frontend/src/components/EmojiPicker.tsx
frontend/src/components/Markdown.tsx
frontend/src/components/Message.tsx
frontend/src/components/MessageList.tsx
frontend/src/components/Sidebar.tsx
frontend/src/components/ThreadPanel.tsx
frontend/src/components/common.tsx
frontend/src/components/modals.tsx
frontend/src/components/panels.tsx
frontend/src/components/ui.tsx
frontend/src/index.css
frontend/src/lib/api.ts
frontend/src/lib/config.ts
frontend/src/lib/emoji.ts
frontend/src/lib/format.ts
frontend/src/lib/images.ts
frontend/src/lib/notify.ts
frontend/src/lib/socket.ts
frontend/src/main.tsx
frontend/src/store/drawer.ts
frontend/src/store/reducer.ts
frontend/src/store/store.ts
frontend/src/types.ts
frontend/tests/logic.test.ts
frontend/tsconfig.json
frontend/vite.config.ts
package-lock.json
package.json
reports/BUG_LOG.md
reports/BUILD_LOG.md
reports/PRE_COMMIT_REVIEW.md
reports/e2e-results.json
reports/evidence/BUG-12-admin-tabs-desktop.png
reports/evidence/BUG-12-admin-tabs-phone.png
reports/evidence/BUG-13-poster-preview.png
reports/evidence/BUG-14-reconnected-message.png
reports/evidence/README.md
reports/evidence/sign-in.png
reports/verification.json
shared/api-types.ts
tools/dev.mjs
tools/local-check.mjs
tools/local-credentials.mjs
tools/local-credentials.test.mjs
tools/shot-pdf.mjs
tools/shot-text.mjs
tools/smoke.mjs
```

Approval covers this 111-file set. Recheck the candidate list and credentials scan, stage only the reviewed set, verify the staged contents again, then make a normal commit and normal push. Approval/status notes may record the decision; application and test source must retain the verified digest. Do not deploy.
