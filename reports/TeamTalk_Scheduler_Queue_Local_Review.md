# TeamTalk — scheduler/account and queue lock-order handoff

8 December 2026 · IST (Asia/Calcutta)

**Parent integration update, 8 December 2026:** the two obsolete test sequences described below were
reconciled without weakening the worker locks. All648 backend tests, including the67 new worker cases,
passed in the combined preflight. This document retains the source-only authoring handoff; current
full acceptance is in [the update report](TeamTalk_Roles_Database_Security_Update.md).

## Historical authoring evidence status: source-derived, PostgreSQL regressions then UNRUN

- **No backend tests, PostgreSQL connection, API/WS server, worker, migration, or root build were executed by this agent.** The parent owns serial PostgreSQL execution.
- Backend `npm run typecheck` passed, including the new regression source. This is compilation only, not proof of database behavior.
- Scoped `git diff --check` passed for the owned production files. The existing content-access changes in `access.ts` were retained.
- New suite: **67 expected parameter-expanded cases, authored but not executed**. The cases below are expectations, not observed passes or a pre-change runtime baseline.
- Only TeamTalk was accessed. No live host, provider environment file, LeaveDesk/PayrollLite work, dependency installation, `npx`, root build, commit, push, deployment, reset, or data deletion was performed.

This supplements the scheduler follow-up in [TeamTalk_Content_Access_Local_Review.md](TeamTalk_Content_Access_Local_Review.md). That historical report and all pre-existing tests were left unchanged by this agent.

## Exact modified/new files

| File | Changes in this task |
| --- | --- |
| [services/access.ts](../backend/src/services/access.ts) | **Additions only:** `ScheduledAuthor` and `lockScheduledAuthor(t, userId)`. The existing `withContentActor`, channel/ACL helpers and account key are unchanged. The new worker helper takes the shared account advisory guard and user `SHARE`, without constructing an `AuthUser` or reading sessions. |
| [services/scheduler.ts](../backend/src/services/scheduler.ts) | Ordered `withDueMessage` entry/claim for both delivery and unexpected-error bookkeeping; identity/due/status rechecks; authority/channel/queue locks outside the sending savepoint; retryable transaction SQLSTATEs; explicitly separate post-commit live-update failure from message failure. Heartbeat/start/stop/rearm timing is unchanged. |
| [routes/inbox.ts](../backend/src/routes/inbox.ts) | Only scheduled-queue behavior plus its imports/helper: real authoritative HTTP actor for list/create/edit/send/cancel; channel-before-scheduled locking; current posting ACL for create/edit/send; same-owner cancellation/history semantics retained; response precedes best-effort pending-count notification. |
| [tests/scheduler-lock-order.test.ts](../backend/tests/scheduler-lock-order.test.ts) | New isolated real-app/local-PG regression source; 67 expected cases. No existing test/setup/helper was edited. |
| This report | New source-derived evidence and parent execution handoff. |

No edits to `admin.ts`, DTOs/shared API types, `db.ts`, `files.ts`, message/channel services, auth/account helpers, migrations (including 006), frontend, or existing reports/tests. Notification-read/readmark, saved-message and search handlers in `inbox.ts` are untouched.

## Lock protocol and why it closes the documented gap

### Background delivery

1. An **unlocked candidate read identifies only the author**. It is neither authority nor a claim.
2. Begin a transaction; set `READ COMMITTED` **before any transaction read**.
3. Take shared transaction advisory lock **727408**. Admin account mutations already take its exclusive side before any actor/target row lock.
4. Read/lock the author `FOR SHARE`, including current activity, email/domain eligibility fields and role. **No session lookup or live-session requirement.** Missing/ineligible authors can still produce an intentional failure diagnostic when a pending queue row remains.
5. An unlocked queue location read, filtered by candidate author/pending/due time, identifies the channel.
6. Lock that channel `FOR NO KEY UPDATE` **before claiming a scheduled row**. Channel deletion cascades the queue; a disappeared channel is skipped rather than treated as a new send failure.
7. Claim with `FOR UPDATE SKIP LOCKED`, rechecking **ID, author, channel, pending status and due time** after account/user/channel waits. Read the current body from this claimed version. A cancellation, reschedule, ownership change or another completed delivery is not trusted from the earlier lookups.
8. Create `SAVEPOINT sending`; validate author eligibility and current channel/posting permission; use the existing inserter for the message and its dependents.
9. Commit message plus `sent` queue state together, or roll back the content savepoint and record `failed` with its intentional diagnostic. The account/user/channel/scheduled locks were acquired **before** the savepoint and survive its rollback until the outer transaction ends.

The worker does not take an account or user lock late inside the message inserter. Its existing channel reacquisition is a lock it already holds; it is not a scheduled-row-to-channel wait. A deactivator cannot hold an exclusive user row while waiting for the worker's scheduled row, because it must first obtain the exclusive account guard. User `SHARE` blocks changes to eligibility/role through message commit while remaining compatible with notification/call/meeting FK `KEY SHARE`.

The existing inserter still refreshes user/ACL state; it now runs under the caller's earlier user and channel locks. Its old comment about full worker serialization being outstanding is historical and may be refreshed by its owner; that file was not edited here.

### HTTP queue operations

The unchanged `withContentActor` supplies:

`READ COMMITTED → shared account 727408 → user SHARE → real session SHARE`.

Queue writes continue with:

`channel NO KEY UPDATE → scheduled FOR UPDATE (existing item) → update/delete`.

- Create checks the fresh actor's channel/posting rights under the channel lock before insertion. The existing pending-count limit remains; this is not a new cross-channel quota-serialization scheme.
- Edit and send-now first locate **only the actor's own** item without locking, acquire its channel, then lock/re-read that same owner/channel row. They check status and current posting permission after the waits. Supplied future times are validated again after lock acquisition.
- List remains an own-draft/history view, including failed items after channel membership is lost. It revalidates the real actor/session but does not turn own history into a new private-channel read capability.
- Cancel/history dismissal remains allowed for the active, authenticated owner even after losing channel membership or after archive. It follows the same lock order but does not require permission to post. Removing a sent history row does **not** remove its message.
- Sent edits still return 400; nonpending send-now still returns 404; failed retry still requires a new time; same-owner checks and missing-item opacity are retained. Requeuing or editing for a now-disallowed channel is rejected without changing the queue.

Account mutation, upload quota (727409 then channel `SHARE`), audit 006, call and meeting code were not changed. These paths acquire no new quota, call, meeting or audit locks.

## Commit, response, failure and retry semantics

- A content rejection is **not** “zero database effects”: its attempted message/readmarks/notifications roll back to the savepoint, while `scheduled_messages.status = 'failed'` and its error intentionally commit.
- Existing transient connection failures, plus SQLSTATE **40001, 40P01, 55P03 and 57014**, abort the entire attempt and propagate to the existing scheduler retry path. The pending row is not converted into a permanent failed item. No in-transaction retry or duplicate message insertion is introduced.
- Unexpected nontransient errors retain the existing generic failed-item behavior, but reacquire locks with the same protocol and recheck due/status/identity before recording it. A cancelled item or a new future send time is not overwritten by this fallback.
- Worker message insertion and `sent_message_id`/`sent` state share one transaction. Concurrent workers can wait on a channel, then recheck/skip the queue row. **Exactly-once here means one committed delivery per scheduled row**, not a durable exactly-once WebSocket stream or an idempotent arbitrary HTTP POST.
- Successful schedule create/edit/cancel sends its **201/200/204 response from the committed result before** starting best-effort `notifyPending`. A pending-count read/notification failure is caught and logged as post-commit; it cannot become a 502/503-style create failure or trigger server-side insertion again. Send-now likewise returns the transaction's row without a post-commit DB response lookup.
- Worker post-commit hydration/notification failures are logged as **committed/live-update failed**. They do not change a sent item to failed or requeue it. Stored state remains authoritative; this is not a durable notification outbox.
- Lost HTTP responses or genuinely ambiguous transaction-commit/transport failures still require reconciliation. No client idempotency key/schema change was added. The parent's non-idempotent frontend retry correction remains necessary.

## New suite — expected cases only

| Group | Expected cases | Assertions authored, not observed |
| --- | ---: | --- |
| Fixture confinement/sessionless/exactly-once | 4 | Loopback-only config/no OTP/purge default; verified offline author with zero session rows; two workers produce one message/notification; separately held queue row is skipped until a later pass. |
| Account/user ordering | 10 | Deactivation and demotion first vs worker first; real shared/exclusive advisory waits; scheduled row remains unclaimed while waiting on account/user; activity/unverified/outside-domain/demo changes after a user wait; user SHARE blocks a late eligibility change; stale candidate author is not trusted. Admin actions retain their expected 006 audit entries. |
| Channel and queue ordering | 9 | Removal/archive before vs after delivery; edit/cancel before worker; edit/send/cancel after worker; due/status rechecks, retained sent message after history dismissal. |
| Savepoint/retry/error bookkeeping | 8 | Late rejection rolls back actual content/readmarks/notifications; channel/account locks survive rejected savepoint; injected PG 08006/40001/40P01/55P03 roll back/retry; actual backend cancellation produces 57014 after observed lock wait; unrelated nontransient failure does not block the next item or create audit events. |
| HTTP actor/ACL/status | 31 | Five endpoints × four delayed invalid actor/session states; three fresh-role announcement checks; create/edit/send after remove/archive; own-list/cancel after ACL loss; other-user opacity; failed retry/sent/history status behavior. |
| Post-commit response/read failure | 5 | Create/edit/cancel respond while the pending-count read is still held, then that read fails; worker hydration/pending-count failures cannot roll back or duplicate a committed delivery. |
| **Total** | **67** | **UNRUN** |

### Determinism and isolation

- The suite uses a random dedicated database **inside the existing `tests/global-setup.ts` throwaway PostgreSQL at loopback port 54310**. It refuses another host/port. The existing setup owns disposal; no setup or dependency changes are required.
- It starts the real application only when the parent executes tests, with verified synthetic accounts, real signed test sessions where HTTP needs them, no demo seed, test-only email transport, no OTP calls, previews disabled and no external call signaling. Scheduler/cleanup/call-maintenance timers are stopped; workers run only explicitly within cases.
- Real statements execute before timing gates. Lock evidence requires `pg_stat_activity.wait_event_type = 'Lock'`, the specific statement, and the **known blocking PID in `pg_blocking_pids`**. Advisory mode/grant state is additionally checked via `pg_locks`. Polling has a short cadence, but elapsed waiting is never the proof of a lock.
- Retry SQLSTATE injection uses controlled server-side `RAISE` after real writes, explicitly not a claim that a natural outage or deadlock occurred. The cancellation case blocks on a private test advisory key, observes that wait, then cancels **that suite worker's PID** to obtain a real 57014. Post-commit read failures are injected at the read boundary after real commits.
- Fixture history is retained; after each case only that case's still-pending synthetic items are retired with a failed marker. Queue cancellation is exercised through its normal endpoint. No reset, truncation, upload purge or outside-fixture deletion is added.

## Parent action required before the combined backend run

**Two existing content-access cases have an obsolete test ordering. They were not edited or removed.**

In the original [content-access.test.ts](../backend/tests/content-access.test.ts) sequences, the `role` and `unverified` variants held a raw channel lock, started a worker and then **awaited an account/user change before releasing that channel**. The strengthened worker correctly holds account/user authority while waiting for the channel. The parent corrected those fixture orderings before execution; this was a source-derived harness conflict, not an observed production deadlock or a reason to weaken the worker lock.

Preserve the coverage, but have the parent adjust those two sequences:

- For **mutation-first rejection**, let the account/user change win first, observe the worker waiting on that lock, then commit/release and expect failed delivery.
- For **worker-first permission**, start (but do not synchronously await) the later mutation, observe its account/user wait, release the channel, then await both. Expect one permitted delivery followed by the account/user change.

The existing membership/archive variants remain consistent with channel serialization. The new suite includes both legitimate account orderings and retains the same-sessionless delivery expectation.

### Serial execution handoff (parent only)

From the project's `backend/` directory, with **no other shared test-PG suite running**:

```sh
npm run test -- tests/scheduler-lock-order.test.ts
```

After the parent reconciles the two existing harness sequences, run the content-access, API/scheduler/extras, employee-auth, admin-policy-audit, auth-race, upload, call/meeting and remaining backend suites on the parent's serialized schedule. Frontend build/browser checks also remain with the parent. No command in this section was executed by this agent.

## Source-level restrictions and limits

- These locks rely on all production ACL/account writers obeying the established protocol. Out-of-band SQL/DDL that changes author/channel identities or updates membership without the channel lock is not an alternative production authorization path.
- The shared account guard intentionally delays admin account mutations while a worker/content transaction waits on a channel. `SKIP LOCKED` applies to the scheduled row; channel acquisition itself may wait. This patch does not promise lock-free throughput or a hard latency bound.
- Company policy configuration is the existing server configuration; no live configuration mutation or session impersonation facility was introduced.
- General notification/readmark/search behavior and parent-owned admin/private metadata/DTO/frontend changes are out of scope. No universal “all errors roll back everything,” durable WS delivery, or whole-application concurrency guarantee is claimed.
- Runtime lock evidence, test results and browser acceptance are **still pending parent execution on final source**.
