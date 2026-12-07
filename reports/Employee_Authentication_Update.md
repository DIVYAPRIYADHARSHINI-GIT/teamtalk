# TeamTalk — employee email authentication update

**Updated 7 December 2026 · Asia/Calcutta (IST) · local implementation; live activation blocked**

**Later scope decision:** the owner approved a partial **demo** release with employee OTP/email OFF.
This report preserves the earlier authentication/local-acceptance history; it is not a statement that
the later partial build enables employee access. The upload-preserving partial release passed a fresh
3 of3 pipelines at15:54 IST; current release/hosting evidence is in [BUILD_LOG](BUILD_LOG.md) and
[README](../README.md). Employee-mode activation still needs the separate sender/eligibility gates.

**Product/platform:** TeamTalk, built in Designer using its AI agent. React/TypeScript/Vite static frontend; Express/`ws` persistent backend; PostgreSQL. The exact underlying AI model identifier is not exposed. No new paid service or dependency was introduced by these features.

## Current requested behavior

The owner selected exact-domain enrollment for **`softage.ai`**, a confirmed initial-administrator mailbox, **numeric email OTP**, and ordinary password sign-in after verification. The initial-admin address belongs in private host configuration, not public API configuration or application source. `yourname@softage.ai` is only an example, not a privileged account.

The final journey is:

**Name + company email → six-digit emailed code → password + confirmation → explicit sign-in → chat.**

The code request and successful code exchange issue no chat session. Password choice occurs only after mailbox proof. The UI has accessible masked-by-default show/hide controls. Optional `EMAIL_VERIFICATION_METHOD=link` remains a compatibility path, not the requested rollout. See [employee setup](../EMPLOYEE_ACCESS.md) and [the complete collaboration guide](../COLLABORATION.md).

## Implemented safeguards

- Exact ASCII domain validation before lowercase normalization; no subdomain/suffix/lookalike bypass.
- OTP uses cryptographic randomness, a challenge/email-bound HMAC, 10-minute expiry and a durable five-bad-attempt cap. A six-digit code is not stored as a plain low-entropy SHA hash.
- Successful exchange issues a fresh 256-bit, hash-at-rest, single-use completion proof valid for another 10 minutes. Code/proof/password stay in component memory, not browser storage or URLs.
- The newest confirmed-sent OTP remains authoritative, including consumed/exchanged rows. A failed or pending resend does not invalidate the previous delivered code. Provider acceptance is not proof of inbox receipt.
- Single-use completion rechecks current domain, account eligibility, signup policy and challenge state transactionally. It preserves existing user IDs/content, consumes outstanding challenges and revokes pre-verification sessions. There is no automatic login.
- Only the configured mailbox can claim the initial admin role after proof, once; first arbitrary signup and old unverified roles confer no privilege. Admin-created temporary-password accounts cannot bypass verification in employee mode.
- REST, WebSocket authentication, signed files and scheduled-message delivery enforce verified-company eligibility. The persistent employee-policy marker prevents reopening an activated database as a public demo by omitting a flag.
- Durable send reservations: 60 seconds between requests, five/address/hour, default 75/rolling 24 hours. Failed/uncertain sends consume budget; one-use verification operations are not automatically replayed.
- Password reset/change and session insertion/revocation serialize on user rows. Admin account mutations recheck actor role/eligibility/session under a consistent lock and count only eligible administrators.
- Session-cache invalidation also marks active reads, so a pre-revocation result cannot refill the cache after logout/reset. Cache hits enforce actual expiry. Transient database failures remain errors, not fabricated sign-outs. Invalidation is process-local; cross-instance/out-of-band changes can remain stale until the 15-second TTL.
- Frontend requests are scoped to the session that started them. Late401s/retries cannot use or sign out a newer account. Logout/media cleanup is immediate; old-token revocation is bounded and best-effort.
- Intentional same-origin tab-shared authentication remains unchanged. Signing out in one tab signs the others out; media ownership uses a separate in-memory document UUID.

## Verification status and provenance

**3 of 3 consecutive complete stable-source pipelines passed on 7 December 2026, 13:34:25–13:55:03 IST.** All 36 process stages exited successfully. [The acceptance record](acceptance-20261207080424-e3a421f2.json) preserves commands, exact counts, individual result files and private diagnostic hashes.

| Check, in each of the three pipelines | Result |
| --- | --- |
| Syntax / backend and frontend typecheck / production build | 18 scripts checked / passed / passed |
| Tool tests | 5 of 5 |
| Backend tests, including the cache/account/migration regressions | 355 of 355 |
| Frontend tests | 183 of 183 |
| Original complete browser suite | 255 of 255 |
| Production / development-StrictMode OTP browser | 33 of 33 / 33 of 33 |
| Production / development-StrictMode employee-link browser | 54 of 54 / 54 of 54 |
| Native local synthetic voice/video/meetings | 43 of 43 |
| Real emails sent | **0** |

| Pipeline | Completed (IST) | Original-browser run | Collaboration run |
| --- | --- | --- | --- |
| 1 of 3 | 13:43:46 | `20261207-133502` | `c3dfacf25bd5817f` |
| 2 of 3 | 13:49:38 | `20261207-134424` | `3d8da8002e812bef` |
| 3 of 3 | 13:55:03 | `20261207-135011` | `8ebdfae317358114` |

All source, result and private log hashes were rechecked after completion. The 145-file
application/test/config SHA-256 is `91e3826f586ab99d268dc8dbb99d6a0c7f8c4592a397284e782621b411df883b`.
The tested tree is based on local commit `3bd9c1a` plus the saved, uncommitted update—not a published
revision. Subsequent edits are documentation/reviewed evidence only. The first deliberately
interrupted series remains **0 of 3** in `acceptance-20261207074813-ee3b0107.json`; it is not counted.

Each original run audited 184 views with zero axe violations/unresolved measured findings. Each
collaboration run audited 21 views with no remaining violations/unresolved findings after four
explicitly adjudicated live-media prerecorded-caption review items. This is not full accessibility
certification. [Reviewed final UI copies](evidence/collaboration/README.md) contain no credentials or
physical-camera content. All fixture cleanup checks passed and OTP runs recorded zero server warnings.

Collaboration runs 1 and 3 nevertheless counted six **non-fatal warnings after teardown began**;
run 2 counted zero. Their original text was not retained. An unchanged-source, count-only diagnostic
follow-up passed 43 of 43 with zero warnings, so the historical cause remains unverified. This caveat
is tracked as TEST-WARN-01; the accepted tests are not a claim of completely warning-free server output.

The OTP/link runs use actual built UI, API and private PostgreSQL, with in-process captured test mail. They now explicitly select/report production or development React. Earlier builds inherited `NODE_ENV=test` and included development React despite their old production-build descriptions. The original employee persistence assertion was also corrected to check all three fixture messages **after** reload, exactly once.

The new populated historical migration test runs actual001 SQL plus its ledger, inserts users/sessions/channels/memberships/messages/file bytes, then applies pending002–005 through the unchanged runner. Three checks cover preservation, full-batch rollback/retry and legacy link challenge fields. Earlier employee tests demonstrated current-schema **mode-transition** preservation, not this pre-002 upgrade. This does not replace an approved production backup/recovery procedure.

### Historical checkpoints, not current acceptance

The older checkpoint carried186 backend /50 frontend /5 tools,255 original-browser (`20261204-145124`) and53 employee-link (`20261204-145500`) checks. Later pre-hardening source carried292 backend /100 frontend /5 tools and255 original-browser (`20261204-203236`),53 link and23 OTP checks.

Those raw files are dated **4 December 2026 by their runner**, whereas later session metadata/current runs are **7 December2026 IST**. The discrepancy was not independently explained; raw dates are preserved, not silently relabelled. The historical original-browser suite has255 or256 checks because its existing before-13:00 same-day scheduling case is time-dependent. No original assertion was removed to obtain a smaller count.

## Bugs and corrections retained

Full classifications and failed attempts remain in [BUG_LOG](BUG_LOG.md).

- **AUTH-BUG-01:** reopening a same-tab legacy verification link did not rerun a mount-only fragment scrub. Native hash/router handling now scrubs before paint and ignores stale completions. Failed run `20261204-142555` remains. The screenshot does not display an address-bar token; the automated assertion establishes the failure.
- **AUTH-BUG-02:** a scheduled message queued by an unverified legacy account could send after employee activation. Delivery now rechecks employee eligibility; the failed item is retained and a positive exactly-once case remains. The preserved PNG is rendered test-log evidence, not an app screenshot.
- **Account mutation/password races:** baseline28 failed /5 controls passed;33 focused corrected tests pass. See `../backend/tests/auth-account-races.evidence.json`.
- **Session cache races/expiry:** baseline19 failed /7 controls passed, reproduced twice; all26 corrected tests pass. See `../backend/tests/auth-session-cache.evidence.json`.
- **HTTP session races:** baseline8 failed /4 controls passed; all12 corrected tests pass. See `api-session-race-baseline.json`.
- **Recovery UX:** unknown/stale settings no longer guess link mode; resend method responses can correct the form. Recoverable409 responses retain an in-memory proof for manual retry. The409 browser scenario is deliberately injected, not a claimed reproduction of a real database collision.
- **Password policy mismatch:** all creation forms now match the server's existing ASCII-letter/digit predicate, while allowing other characters in addition.
- **Call lifecycle/relay policy:** attempt-scoped cleanup, late capture/signaling guards and fresh per-call configuration are covered by58 controller tests and separate native browser media checks. TURN credentials now cover the supported call cap plus bounded setup/skew margin; no real TURN relay was tested/provisioned.

Tests also caught harness/type/configuration errors. Failures were retained and corrected without dropping the application assertions. Fixture shutdown now observes PostgreSQL connections closed before stopping the private cluster; the production and StrictMode OTP reruns recorded no server warnings. Older warning interleavings were not fully retained, so they are not claimed as proven application runtime bugs.

## Live state and rollout gates

| Existing service | URL |
| --- | --- |
| Public demo | <https://teamtalk-iota.vercel.app> |
| API | <https://teamtalk-api-xe2q.onrender.com> |
| WebSocket | `wss://teamtalk-api-xe2q.onrender.com/ws` |
| Repository | <https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk> |

**This update has not been pushed/deployed, employee mode has not been activated, and no real email sender or TURN service has been configured.** These URLs identify existing services, not fresh live verification of this source. A push to main would trigger deployments and include the earlier local authentication checkpoint.

Before activation:

1. **Completed locally:** three consecutive full source-frozen pipelines. Exact publication candidates still require owner approval; private diagnostics/profiles/auth captures must not be published.
2. Confirm an authorized free provider/sender and DNS ownership. The owner/IT operator verifies real delivery through the provider while employee mode is still off. Do not equate provider acceptance with receipt.
3. Resolve workplace-hosting eligibility: **Vercel Hobby is personal/non-commercial**, so the existing public demo cannot simply be repurposed for employee production. No paid upgrade/card-required workaround or unapproved host migration is permitted.
4. Obtain controlled rollout approval. Enter keys directly in provider/Render private fields, never chat/source/logs. Keep database/signing-key/data intact. The administrator and an approved second employee enter their own OTP/password privately for live acceptance.

See [EMPLOYEE_ACCESS.md](../EMPLOYEE_ACCESS.md) for the gated steps and [COLLABORATION.md](../COLLABORATION.md) for official free-limit sources checked7 December. Resend publishes100/day and3,000/month; actual private entitlements/no-card eligibility remain uninspected. Render sleeps, Neon quotas apply, and no idle keepalive workaround is used. Restrictive-network calling without TURN is not guaranteed.

## Remaining limits

- **NR-01 remains OPEN / not reproduced**. No search-logic fix was invented, and later passes do not close it.
- **Lint remains not configured.** Type/syntax checks are not lint.
- Local synthetic native media does not certify physical devices, mobile browsers, cross-machine or corporate NAT/TURN operation. Built-in live captions are absent; no full WCAG/security certification is claimed.
- Email enrollment is not MFA, SSO or ongoing employment verification. Administrators must deactivate leavers and use an approved recovery procedure.
- This Markdown update and the collaboration guide are current working deliverables. The older deployment PDF was not regenerated and is not an employee/calling release report.
