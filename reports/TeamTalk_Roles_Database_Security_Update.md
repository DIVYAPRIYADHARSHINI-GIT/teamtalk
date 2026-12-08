# TeamTalk — roles, database updates and security hardening

**Validated release notes · 8 December 2026 · Asia/Calcutta (IST). Read-only rollout approved.**

The owner selected **Strengthen Admin / Member**, not new roles. Work is restricted to TeamTalk.
LeaveDesk and PayrollLite are excluded. The starting live baseline is the partial release at commit
`c32954fc3866cf3d05e2d8cb5e8b0dd09c914c15`. After validation and review of the exact data impact, the
owner approved deployment **with read-only live checks**, not the proposed QA-record/role-write plan.
Publication and post-deployment evidence are recorded separately; this validation note alone is not
proof that a hosted deployment has completed.

## User-visible additions

In **Admin panel**:

- **Permissions:** 15 named rules comparing the existing Admin and Member roles, with explicit membership, ownership and private-conversation boundaries. This is an overview—not a local permission editor, self-promotion switch or sign-in role selector.
- **Audit history:** successful administrative account creation, role changes, activation/deactivation, name/title changes and admin password resets. Shows server-derived actor/target identity snapshots, time and permitted change details; supports action filtering, refresh and bounded cursor pagination.
- Unjoined private channels show only their name and minimum archive-management properties. Descriptions, topics, membership/activity and content counts are withheld by the API, not merely hidden in the browser. The UI says **Unavailable**, not fabricated zero counts.

Members cannot open these Admin views or their API endpoints. Existing Admin/Member assignments are not changed by installing the update. Admin status still does not grant access to other people's DMs or unreadable private-channel history/files/exports. A member retains existing author/channel-creator rights where the policy permits them.

The currently deployed shared demo Admin login remains public. These improvements do **not** make that demo a confidential employee workspace. Employee OTP/email stays OFF; no account is promoted from a typed email address.

## Real database behavior

TeamTalk already uses real PostgreSQL for persisted reads/writes. This work does not replace it with browser storage or create a second database.

### Atomic account history

Migration `006_admin_account_audit.sql` only adds an audit table, constraints and indexes. It does not rewrite/delete accounts, memberships, messages or file bytes. There is no historical backfill or audit-retention purge.

Audit insertion shares the same transaction as the administrative business change and any session revocation. A rejected validation/authorization or an audit-insert failure cannot leave that requested account change half-committed. No-op account PATCHes neither rewrite rows nor fabricate audit events. Mixed PATCHes produce one event per changed category, atomically.

Audit records deliberately exclude dedicated email, password, hash, token, IP/user-agent and chat/file/media-content fields. Display names are explicit bounded snapshots; profile changes record the changed field names, not arbitrary before/after profile values.

**Limits:** there is no audit create/update/delete API, but this is not tamper-proof external logging. Database-owner access can alter rows. Ordinary user deletion nulls references while retaining snapshots; the existing explicit demo reset would clear the history through its existing cascade. No reset is performed as part of this upgrade. Sign-ins, ordinary profile self-service, messages/files, calls/meetings and denied/no-op actions are not claimed audited.

### Read/write consistency improvements

- HTTP content writes revalidate current role, account eligibility and real session within the transaction. Channel/membership/archive changes and message writes share a consistent lock order. An admitted operation may complete before a later revocation; if revocation wins first, subsequent authorization is re-evaluated.
- Message retry/deduplication paths recheck current read permission before returning hydrated data. A client ID is not a permanent read capability.
- Private announcement acknowledgement counts go only to authorized admin readers, not every admin.
- Scheduled delivery locks current author authority before channel/queue state. Offline eligible users can still deliver scheduled messages without a live session. Queue edits/cancellation and worker claims serialize; permitted delivery remains exactly once within its transaction.
- Upload pending-count and total-original-byte checks are serialized with insertion. Concurrent uploads cannot both consume the same remaining quota. Processing/hashing stays outside the quota lock. The existing default-off file-purge safeguard remains intact.
- The frontend no longer automatically replays ordinary writes after ambiguous HTTP502/503/504 responses. Safe reads and explicitly idempotent operations retain retry behavior. A server/proxy error does not prove that a write rolled back.
- Post-commit scheduled-queue notification failures no longer masquerade as rollback of a committed create/edit/cancel response. This is not a general durable notification outbox or generic exactly-once HTTP protocol.

Not every error means no database effect: worker failure diagnostics and call expiry may intentionally be committed while the attempted content/signaling action is rejected. Tests distinguish those cases from unauthorized business writes.

## Security checks and boundaries

- Existing server-side Admin/Member gates, account/session invalidation, last-eligible-admin protection and mailbox-policy safeguards are retained.
- Sensitive admin reads revalidate current admin eligibility/session. Private inventory/archive responses use a discriminated restricted DTO and never insert restricted summaries into the normal readable-channel cache.
- The HTTP demo-reset path rechecks its real actor inside the reset transaction before seed/table locks. No live reset or new reset workflow was introduced.
- Remote PostgreSQL options explicitly require certificate-verified TLS. Destination-query overrides are rejected rather than silently rerouting; driver SSL overrides are stripped. Only the narrow explicit loopback allowlist uses plaintext. This was tested at configuration/driver boundaries, not by making a real remote TLS connection.
- Role/ACL/worker/notification-FK lock ordering is covered by local PostgreSQL tests. Direct SQL or future writers that bypass the protocol are not protected by application-level serialization.
- Existing process-local authorization caching remains; out-of-process changes may await its TTL. Already-authorized reads/streaming are not universally retroactively cancelled.

These are focused source reviews and automated regression checks, **not an independent penetration test or security/WCAG certification**. Negative permission cases used synthetic local accounts only; no live security probes were made.

## Completed local verification

**3 of 3 consecutive complete pipelines passed on 8 December 2026, 11:09:37–11:28:05 IST.**
All39 process stages exited0. The161-file application/test/config fingerprint and every saved result/
private diagnostic-log hash were rechecked after completion and match.

Source SHA-256: `271e3a485b491b88f6ca06f7199c102f8885a2895fbf975c559b1207c433c0a2`.
[Full acceptance record](acceptance-20261208053937-f81df33d.json).

| Check in each of the three pipelines | Result |
| --- | --- |
| Backend and frontend typecheck | Passed |
| Tool tests | 5 of 5 |
| Backend suites | 648 of 648, 19 files |
| Frontend suites | 209 of 209, 8 files |
| Original complete browser journey | 256 of 256 |
| Employee-link, production / StrictMode | 54 of 54 / 54 of 54 |
| Numeric OTP, production / StrictMode | 33 of 33 / 33 of 33 |
| Native synthetic-media collaboration | 43 of 43 |
| New roles/audit browser journey | 29 of 29 |
| Syntax / production build | 19 scripts checked / passed |
| Real emails / live requests in new journey | 0 / 0 |

| Pipeline | Finished IST | Roles/audit run |
| --- | --- | --- |
| 1 of 3 | 11:15:45 | `20261208-111517-1a904584` |
| 2 of 3 | 11:21:54 | `20261208-112125-17c6bc31` |
| 3 of 3 | 11:28:05 | `20261208-112736-30038b45` |

All16 fixture listening ports were confirmed released. The final desktop/phone views were inspected;
[reviewed synthetic screenshots](evidence/access/README.md) are retained separately from raw captures.
The earlier standalone29-check pass was pre-freeze evidence, not counted as one of these pipelines.
The original suite ran256 rather than the afternoon255 because its retained before-13:00 scheduling
case applied; no original assertion was removed.

The first collaboration run counted7 non-fatal warnings after teardown began; the next two counted0.
All runtime/cleanup assertions and exits passed, but the older harness retains warning counts rather
than text. The cause is not established; TEST-WARN-01 remains a caveat. All new roles/audit runs recorded
zero warnings. No blanket claim of completely warning-free server output is made.

The browser journey uses actual production-built UI, API, WebSockets and a fresh private PostgreSQL database. It exercises:

- Member denial and no login role picker.
- Real admin account creation, promotion/demotion and permission changes reaching another browser.
- Deactivation/reactivation and password-reset session revocation.
- Correct audit actor/target/deltas, no credential/email fields, no-op behavior, filtering and unique cursor pages.
- Restricted private-channel inventory/history/export boundaries.
- Persistence after browser reload and a real API/database-pool restart.
- Desktop/phone, light/dark accessibility checks and complete fixture shutdown.

The initial browser attempt `rbac-browser-20261208-105838-fcad2126.json` failed because its author expected16 rules while the real policy defines15. The corrected assertion checks the full named contract and exact API/UI ID match, not a guessed count. Its failed screenshot/result remain retained. No application permission was relaxed.

A separate frontend regression reproduced2 failures/16 passing controls for ambiguous write retries before correction: `non-idempotent-retry-baseline.json`. Other reviewed risks were code-derived before their defensive fixes; they are not falsely represented as executed pre-fix exploits. Parent-run combined tests subsequently exercised the corrected behavior. Worker tests were reconciled to the new legitimate serialization order rather than waiting for a blocked account mutation while retaining its worker's channel blocker.

The final source-frozen series includes the permissions-disclosure polish and the full original,
auth, native collaboration and new roles/audit journeys. No previous partial-release acceptance was
reused as proof. The accepted working tree was based on `c32954f`. Only documentation and reviewed
evidence were changed after that snapshot; release commit/provenance must identify these tested bytes.

## Approved deployment impact and live-check boundary

The owner explicitly selected **“Deploy, but keep live checks read-only”**, followed by
**“Confirmed — proceed with read-only rollout.”** They confirmed the existing free/no-card setup,
a current database backup/restore point, and a normal PostgreSQL TCP URL without destination-query
overrides. These private prerequisites are **owner-attested**, not independently inspected or restored.
Database/signing-key settings, OTP/email-off and no-purge policy remain unchanged. No paid resources,
new accounts, QA records or live role/status/content writes are authorized for the check.

- Additive 006 audit schema and new admin read endpoints.
- More restrictive private metadata and transactional authorization; no new role or permission escalation.
- No account/message/file reset or automatic upload purge; retained history consumes some database storage.
- Remote database URLs with ambiguous destination overrides fail closed; the owner confirmed compatibility privately without sharing the URL.
- API restart/migration locks can interrupt the free-host connection briefly; recovery readiness was confirmed by the owner.
- The proposed QA live-write plan was **not selected**. Post-deployment checks are ordinary sign-in,
  authorized GET/view checks, and cleanup of only the test's own sessions. Automatic read markers are
  intercepted. No live role changes, test data, negative security probes, meeting creation or calls.

Fresh pre-release baseline at13:35 IST passed3 of3 checks:9 accounts/9 active,196 messages,7 attached
files,93,916 stored file bytes and8 channels. Account identity/role/status fingerprints are private;
counts are in `live/access-20261208-133546-810cef75-before.json`. This is not a full database backup.

Existing services: [frontend](https://teamtalk-iota.vercel.app), [API](https://teamtalk-api-xe2q.onrender.com), `wss://teamtalk-api-xe2q.onrender.com/ws`, [repository](https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk).

Free-only/no-card restrictions remain. Render sleep/restarts and shared quotas apply; no TURN is provisioned. Vercel Hobby remains personal/non-commercial. Real employee enrollment still needs a verified sender and eligible workplace hosting; no services or dependencies were added by this task.

**NR-01 remains OPEN / not reproduced. TEST-WARN-01's cause remains unverified. Lint is not configured.** Built in Designer using its AI agent; the exact underlying model ID is unavailable. Current validation is dated 8 December 2026 IST; earlier 4/7 December evidence retains its original provenance.
