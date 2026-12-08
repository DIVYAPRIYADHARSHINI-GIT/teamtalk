# TeamTalk — local content-access review and regression handoff

7 December 2026 · IST (Asia/Calcutta)

**Parent integration update, 8 December 2026:** the scheduler follow-up and private-admin response
minimization were subsequently implemented. The combined backend suite passed648 of648 tests,
including this suite; the new browser journey passed29 of29. Full three-pipeline acceptance is
recorded separately in [the current update](TeamTalk_Roles_Database_Security_Update.md). The notes
below preserve this agent's earlier source-only authoring checkpoint, not a claim about current gaps.

## Historical authoring evidence status

- **Prior behavior is source-derived. No pre-change baseline was executed under this task.**
- **No backend tests, API/WS server, PostgreSQL connection, migrations or workers were executed by this agent.** The shared PostgreSQL test setup must be run serially by the parent.
- `npm run typecheck`, from the project's `backend/` directory: passed, including compilation of the new test suite. This was a static check, not database evidence.
- Scoped `git diff --check`: passed for the owned production-source changes.
- New suite: **45 expected parameter-expanded cases, not executed here**. Browser acceptance is also pending with the parent.
- All work stayed in the TeamTalk checkout. No dependency installation, commit, push, deployment, live host, external provider, stored secret, reset or purge operation was performed by this agent. Runtime OTP/configuration and the no-purge default were not changed.

## Files owned and changed here

| File | Change |
| --- | --- |
| [services/access.ts](../backend/src/services/access.ts) | HTTP content actor transaction, explicit channel ACL lock, channel-before-root/message lock order, admin-reader audience query |
| [services/channels.ts](../backend/src/services/channels.ts) | Retain real `AuthUser` sessions; use authoritative role/eligibility and the channel lock for membership, edits, archive and DM visibility changes |
| [services/messages.ts](../backend/src/services/messages.ts) | Guard both duplicate paths, serialize posting with channel ACL changes, refresh worker eligibility after waits, restrict initial ack audience |
| [routes/messages.ts](../backend/src/routes/messages.ts) | Locked actor/ACL checks for message mutations; transactional acks and bookmarks; current-role hydration for edit/pin/preview responses; guarded ack detail; filtered ack updates |
| [content-access.test.ts](../backend/tests/content-access.test.ts) | New isolated PostgreSQL/API/WS regression suite; does not modify existing tests/helpers/setup |
| This report | Source-derived reasoning, verification limits and serial execution handoff |

The audit agent's migration 006, role policy and admin-account audit changes were preserved. Shared DTOs, frontend, admin routes, database helper, upload route, scheduler and existing tests were not edited by this agent. Other owners may have concurrent changes in those files. No change to the channel route file was necessary.

## Source-derived findings and resulting semantics

### 1. A client ID is not a read capability

Previously the duplicate lookup hydrated an existing authored message without a current channel read check, including recovery after a unique conflict. Both paths now run in a fresh HTTP actor transaction, hold the requested channel lock and call `requireRead` before hydrating.

- Removed private members receive the ordinary not-found error, not current reactions/pins/poll/file/ack metadata from a retry.
- Revoked/expired/ineligible HTTP actors are rejected even if middleware authenticated earlier.
- The locked, current role controls viewer-specific hydration, including admin-only ack counts.
- Dedupe remains read-based: an eligible reader can retrieve an existing send from an archived channel, or from a public channel they have left. A genuinely new send still needs posting permission.
- Cross-conversation client-ID reuse remains a conflict. The existing unique index is retained; a genuine unique violation rolls back its transaction before a separately authorized recovery read.

### 2. Posting and ACL changes have a common channel order

Before this change, posting could read membership/archive state, wait on a thread root, then insert after membership removal or archive had committed. Membership add/remove/join/leave, channel edit/archive and existing-DM visibility changes now take the same channel lock as content writes. Access is read in a separate statement after the lock wait.

A writer that obtains the lock first may finish before removal/archive. A removal/archive that wins first makes the later writer re-evaluate and reject. This preserves valid concurrent operations rather than unconditionally making the later revocation win.

Thread root locks precede reply locks. A posted reply's root lookup includes its channel ID in the locking query, so a wrong-channel root does not acquire an unrelated channel's message lock. Pins also benefit from channel serialization of their per-channel count check.

### 3. HTTP actor authority is transactional, not the cached request role

`withContentActor` requires the real `AuthUser`; it does not accept a synthetic scheduler login. It reads active/employee eligibility, current role and the real session under locks. HTTP channel service signatures retain session identity rather than narrowing to `Who`.

The role-sensitive create-announcement, top-level announcement, channel management, pin, delete-other, close-other-poll and remove-preview paths use that current role. Author/creator rights are independent of admin status and remain available after demotion where the existing policy permits them. The Admin archive entry point still requires a current admin; ordinary archive preserves creator rights.

Session expiry is checked again before commit: locks prevent revocation but cannot prevent elapsed time during a resource/FK wait. A late expiry rolls back the requested business mutation. This does **not** assert that every HTTP error in the application implies zero database effects.

### 4. Private acknowledgement activity is not global admin activity

Both the initial announcement count and the subsequent acknowledgement update select active admins who can read that channel: public-channel readers or actual private members. Private outsider admins and removed private admin members are excluded; public outsider admins retain their existing reader access. Regular members receive their own acknowledgement event, not admin counts.

Ack insertion and its notification-read update now commit together with the actor and channel checks. Ack detail reads also revalidate the admin role and channel access in a transaction.

## Lock/FK review — source reasoning, runtime confirmation pending

HTTP order:

1. `READ COMMITTED`, so statements after waits use fresh snapshots.
2. Shared transaction advisory lock `727408`, paired with the existing exclusive admin-account mutation lock.
3. Actor user `FOR SHARE`, then its session `FOR SHARE`.
4. Channel `FOR NO KEY UPDATE`.
5. Thread root, then message `FOR UPDATE`, then dependent rows as needed.

The shared advisory lock does not serialize content operations with each other. It prevents an account admin from holding its own user row while waiting on a content actor that, in turn, needs an FK reference to that admin for a notification. The key is intentionally mirrored from the other owner's account-mutation helper; any future key change must keep both sides coordinated.

User/session `SHARE` permits FK `KEY SHARE`; using actor `FOR UPDATE` instead would allow opposing users' notification inserts to deadlock. Channel `NO KEY UPDATE` serializes content/ACL writers while permitting channel FK `KEY SHARE`, used by call/meeting creation. This work does not acquire call or meeting row locks. The new suite includes real concurrent call/meeting FK inserts while content locks remain held, plus opposing notification writers and an account mutation queued behind content.

**All writers that revoke channel membership or archive a channel must follow this protocol.** Raw SQL that bypasses it is not an ACL implementation; existing FK constraints only preserve references. The tests' controlled SQL changes either hold the channel lock or deliberately arrange a normal fixture/role transition to exercise the boundary.

## Original handoff, subsequently completed: scheduler/account serialization

**Full background actor serialization was not completed at this checkpoint.** The later work is
described in [the scheduler handoff](TeamTalk_Scheduler_Queue_Local_Review.md).

[services/scheduler.ts](../backend/src/services/scheduler.ts) originally locked a pending scheduled row first. Account deactivation in [routes/admin.ts](../backend/src/routes/admin.ts) takes the account guard and user row first, then updates pending scheduled rows. Adding a late blocking user/account guard inside that old `insertMessage` entry would invert the order. The follow-up reorders the worker entry rather than adding that late lock.

The owned inserter therefore locks/reloads the channel and re-reads current worker role/eligibility after channel/root waits, but does **not** acquire a late actor lock. This closes the stale ACL wait path and catches role/eligibility changes committed before that read. It cannot guarantee that a worker's role/eligibility remains unchanged after its last read, nor eliminate the pre-existing worker/deactivation FK inversion.

A coordinated completion should change the worker entry order: use an unlocked candidate lookup only to locate the author, then acquire the shared account guard and an eligible-user lock **before** claiming/rechecking the scheduled row with `SKIP LOCKED`, and then acquire channel/content locks. Recheck due/status/identity after waits. Keep the worker sessionless: an offline, verified, active user with no live sessions must still be able to deliver a permitted scheduled message. Preserve the worker's savepoint/failure-diagnostic semantics. Do not pass a forged `AuthUser` or reuse the HTTP-only wrapper as a scheduler bypass.

Scheduled-queue CRUD in [routes/inbox.ts](../backend/src/routes/inbox.ts) was also outside this ownership. No worker/account lock-order completion or queue-route rewrite was attempted by this agent.

## New regression suite — expected assertions, not observed passes

| Group | Expected cases | Main assertions |
| --- | ---: | --- |
| Persistence / guarded dedupe / rollback | 8 | Real authorized writes persist; public/archive dedupe is retained; removed private member retry is opaque; actual `23505` recovery rechecks membership/session; rejected partial attachment/reply rolls back; valid attachment subsequently persists |
| Delayed HTTP actor authority | 22 | Ten role-sensitive actions reject a demoted admin; four author/creator rights remain; current-role duplicate strips admin ack counts; six invalid actor/session states reject delayed duplicate reads; actual elapsed expiry rolls back an already-started write |
| PostgreSQL lock/FK ordering | 7 | Both ACL-before-write and write-before-ACL orderings for removal/archive; account guard ordering; opposing notifications; wrong-channel roots; call/meeting FK compatibility |
| WS audience / worker / expiry diagnostics | 8 | Private vs public admin-reader counts on creation and ack; denied acks leave business state unchanged; offline sessionless verified worker delivery persists; four changed worker permissions produce failure diagnostics without messages; expired signal conflict can coexist with a persisted call expiry |
| **Total** | **45** | **Not executed in this task** |

Isolation: the suite creates a randomly named database inside the existing loopback-only throwaway PostgreSQL at test port 54310. It generates normal verified synthetic accounts and session credentials in memory, starts the actual application with no demo seed, no OTP requests, no preview fetching and no external signaling configuration. It uses only the in-memory test email transport, never a real provider. It retains fixture history, closes its own sockets and ends its own live call fixtures; existing global setup owns disposal. It does not call reset or alter other tests.

Only timing is instrumented: real transactions and statements still execute. ACL ordering cases observe `pg_blocking_pids`/`pg_stat_activity` lock waits instead of treating a short delay as proof. Unique-conflict coverage commits an ordinary synthetic message fixture between lookup and insert so PostgreSQL, not a mock, raises the uniqueness violation.

### Parent's serial execution handoff

With no other backend suite or shared test-PG process running, from the project's `backend/` directory:

```sh
npm run test -- tests/content-access.test.ts
```

Then run the relevant existing API/account/call/meeting/upload suites in the parent's serial schedule and complete browser acceptance. Do not run this command concurrently with another suite: the existing global setup owns one shared PG directory/port. This report contains no runtime output and must not be used as a passing test record.

## Diagnostic and remaining scope boundaries

- Requested content mutations rejected inside the new transaction roll back their business writes. The tests inspect affected business tables, not merely HTTP status.
- A scheduled message can intentionally persist `failed` plus an error while its attempted message insertion is rolled back. That is expected worker bookkeeping.
- Call signaling can return a conflict after call expiry was intentionally committed by the handler or maintenance worker. The test expects a retained `missed`/`ring_timeout` record and no forwarded signal, not universal database immutability after an error.
- Existing post-commit WS delivery/notification behavior is not a durable outbox and was not broadly redesigned. Admin-ack audience is filtered at selection time; no claim is made of a universal cross-process delivery/ACL atomicity guarantee.
- Ordinary history/search/read routes still have their existing middleware/read guards; this patch is not a wholesale replacement of read authentication or its cache. The specific duplicate-read and ack-detail boundaries described above are strengthened.
- The parent owns admin inventory/private response metadata and frontend retry work. In particular, channel archive's service result is still the existing DTO; private Admin response minimization is the parent's separate route/DTO responsibility.
- Runtime regression results and full worker/account serialization remain the principal outstanding verification/correction items.
