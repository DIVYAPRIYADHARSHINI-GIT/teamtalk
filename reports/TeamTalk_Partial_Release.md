# TeamTalk — partial release deployment and read-only verification

**7 December 2026 · Asia/Calcutta (IST)**

**Result: partial upgrade published; live read-only browser verification passed 25 of 25 checks at 16:01:08 IST. Employee OTP/email verification remains OFF.**

## Release and URLs

- Frontend: <https://teamtalk-iota.vercel.app>
- API: <https://teamtalk-api-xe2q.onrender.com>
- WebSocket: `wss://teamtalk-api-xe2q.onrender.com/ws`
- Repository: <https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk>
- Published commit: [`c32954fc3866cf3d05e2d8cb5e8b0dd09c914c15`](https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk/commit/c32954fc3866cf3d05e2d8cb5e8b0dd09c914c15)
- Commit subject: `Release partial collaboration upgrade with OTP disabled`
- Normal push advanced remote main from `05755ee` to `c32954f`; no force push, history rewrite or unrelated repository operation.
- Vercel production: `dpl_GgqtTX8pujV6RWTSCc7YN3asrbWB`, created 15:57:26 IST; inspected Ready. The stable frontend alias points to `https://teamtalk-3w67agtet-divya-6411.vercel.app`. GitHub's Vercel status is successful for the exact published commit.
- Render's new authenticated call configuration, meetings and availability endpoints returned 200. Exact Render deployed Git SHA was **not independently inspected** because private dashboard access was unavailable; endpoint behavior and live UI/API integration were verified instead.

TeamTalk uses React/TypeScript/Vite static hosting with an Express/`ws` Render backend and PostgreSQL. Built with the Designer AI agent; the exact underlying AI model identifier is unavailable. LeaveDesk and PayrollLite were not touched.

## Approved scope and safeguards

The owner explicitly approved **“OK — partial demo, read-only checks”** after the exact UI/schema/restart/file-retention and no-TURN risks were explained. The owner then separately confirmed Render Free/no-card, employee auth/mail off with unchanged database/signing key, and a current no-cost database backup or usable restore point. These private hosting/recovery details are **owner-attested**, not independently inspected or restored by the agent. Existing GitHub/Vercel authorization was verified through their installed CLIs; no login/permission gate was bypassed.

Published partial-build contents:

- Password eye/show and crossed-eye/hide controls.
- Saved Available, Away, Do not disturb and In a meeting choices; truthful connection-aware Offline styling.
- Native 1-to-1 browser voice/video call controls, not PSTN/group calls.
- Two-person meeting scheduling/list/edit/cancel/calendar support.
- Account/password/session-race and media lifecycle hardening included in the tested code.

Configuration:

| Setting | Partial-release policy |
| --- | --- |
| `EMPLOYEE_AUTH` | `false`; existing accounts keep password sign-in |
| `EMAIL_PROVIDER` | `disabled`; no mail requested or sent |
| `SEED_DEMO` | `false` in the deployment template; no reset/reseed invoked |
| `PURGE_UNUSED_UPLOADS` | `false` by default and in the template |
| `CALLS_ENABLED` | `true`; confirmed by live authenticated configuration |
| `CALL_MAX_SECONDS` | 3600; confirmed live |
| TURN | Unconfigured; live `relayConfigured=false` |

The README includes: **“OTP is disabled in this release.”** Existing public-demo access remains; this is not an employee-private production rollout or an assertion that Vercel Hobby allows commercial workplace production.

## Data impact and comparison

Pending migrations are additive: verification support fields/tables, user availability, and call/meeting metadata. Verification support remains inactive with employee mode off. No migration deletes accounts, messages, files or memberships. No reset, replacement database, signing-key rotation, password reset or provider account creation was performed by the agent.

Automatic unused-upload deletion now requires an explicit opt-in. Default/false preserves even unattached files older than 24 hours; this was verified with real isolated PostgreSQL bytes/thumbnails and app restarts. Existing expired-session/stale-preview housekeeping and explicit user-initiated deletion remain unchanged. Retained unused uploads may consume quota.

| Live aggregate | Before deployment | After deployment |
| --- | ---: | ---: |
| Accounts / active accounts | 9 / 9 | 9 / 9 |
| Messages | 195 | 195 |
| Attached files | 7 | 7 |
| Stored original-file bytes | 93,916 | 93,916 |
| Channels | 8 | 8 |

All pre-release account fingerprints matched on stable identity/profile/role/active fields. Private fingerprints remain under ignored `.tmp`; no account contents/passwords were published. Counts and metadata fingerprints are **not a full byte-level production database audit or backup**, and they do not replace the owner's confirmed recovery facility.

## Local acceptance before publication

The upload-preserving partial source passed **3 of 3 consecutive complete pipelines**, 15:30:40–15:54:10 IST, with all source/result/private-log hashes verified before staging.

| Check in each pipeline | Result |
| --- | --- |
| Tool tests | 5 of 5 |
| Backend tests | 363 of 363 |
| Frontend tests | 183 of 183 |
| Original full browser suite | 255 of 255 |
| Employee-link browser, production / StrictMode | 54 of 54 / 54 of 54 |
| Numeric OTP browser, production / StrictMode | 33 of 33 / 33 of 33 |
| Native synthetic-media collaboration | 43 of 43 |
| Syntax / typecheck / production build | 18 scripts checked / passed / passed |

[Acceptance JSON](acceptance-20261207100040-8ab85ee8.json). The 146-file application/test/config SHA-256 is `097d978962cb1691085047e26ae29d7361c1400eb48b318731cab8f53985d259`. OTP compatibility tests used in-process test mail; they did not enable the feature live. All three newer collaboration runs recorded zero server-warning counters. Historical failures and TEST-WARN-01 were retained, not rewritten.

Before committing, 143 exact TeamTalk candidates were reviewed. No filled environment file, database, profile, dependency/build output, raw auth capture, private key, real credential or unreviewed binary was staged. The four published screenshots were previously visually inspected synthetic/empty-field local evidence. The required repository-local author identity was used; no package/lockfile dependency changes were made.

## Live verification — what passed and what was not tested

[Before report: 3 of 3](live/partial-20261207-154908-c67afee0-before.json) · [After report: 25 of 25](live/partial-20261207-160036-ad622797-after.json)

| Requested check | Verified live |
| --- | --- |
| Sign-in | Two existing public demo member accounts signed in through the normal email/password form. Their password visibility controls worked. No new account was created. The owner's private password/account was not requested or independently exercised. |
| Messages | Existing 1-to-1 message history rendered; both authenticated WebSockets reached ready. No message was posted, edited or deleted. |
| Status | Server availability loaded and all four choices rendered. **No choice was saved**, so persistence/change broadcast was not retested live. |
| Meetings | The authenticated list loaded from the live API and scheduling fields rendered. **No meeting was created/edited/cancelled**, and calendar contents were not retested live. |
| Calls | Voice/video controls rendered; live calling configuration is enabled with no TURN. **No call was placed/accepted; live connection is NOT TESTED.** |
| Browser errors | Zero page errors and zero console errors in both test browsers. |
| OTP | Public configuration remains demo/password mode with no employee-verification requirement. |

The read-only probe allowed only GET requests, login/logout and WebSocket authentication/presence. It intercepted one automatic read-marker request rather than updating the server's unread state, denied any media-permission request, and recorded no unexpected attempted writes. It created/revoked three own sessions in the after-check, plus one baseline session and one readiness-probe session; online/last-seen metadata can update normally. Both browser processes closed and their own sessions were revoked. No raw message/file contents, credentials, auth frames, SDP/ICE or device data were retained in reports.

## Limitations and open items

- No actual live call connection, physical microphone/camera, mobile browser or cross-network test occurred under the approved read-only scope. Local native synthetic audio/video exchanged real RTP, but that is not proof of internet connectivity.
- **Without TURN, restrictive office/mobile NAT/firewall combinations may fail to connect.** No free/paid TURN account or relay was provisioned.
- [Render Free](https://render.com/docs/free) supports the [WebSocket backend](https://render.com/docs/websocket), but sleeps/restarts, quotas and non-zero deployment interruption apply. No idle keepalive workaround is used.
- [Vercel Hobby](https://vercel.com/docs/plans/hobby) remains personal/non-commercial. The owner approved a partial demo, not an eligible confidential employee-production claim. No paid upgrade/card or new hosting resource was added by the agent.
- **NR-01 remains OPEN / not reproduced.** No search fix is inferred from later passing tests.
- **TEST-WARN-01**: older nonfatal teardown warnings were counted but their exact cause was not retained/reproduced. They are not erased by newer zero-warning runs.
- **Lint is not configured.** Type/syntax checks are not lint. No full security/WCAG/physical-device certification is claimed.
- Earlier raw evidence has 4 December runner labels, later work is 7 December IST; older dates remain unchanged, with their provenance discrepancy disclosed in the prior reports.

This post-deployment report and JSON are saved locally for review. They are not immediately pushed again, avoiding an unnecessary second auto-deployment/restart of the just-released service. The application release and README are already published at `c32954f`.
