# Tasks backend — provisional local handoff

> **Historical authoring handoff, not the latest verification status.** The “UNRUN” statements below
> describe the original worker only. The parent subsequently mounted the router, maintained the
> migration-preservation expectations, and ran the full backend suite. Later review also added
> deadline/NUL/overdue regressions and shared UI/API text normalization. Current verified counts,
> retained failures, provisional policy and release gates are in
> [the local module report](../../reports/TeamTalk_Task_Management_Local.md). No live approval is implied.

## Status and boundaries

**Implementation and regression sources are authored; the PostgreSQL/API/WebSocket regressions have NOT been run by this worker.** Only backend TypeScript checking and a diff-format check were executed. Typechecking passed after both new suites were written; it does not validate SQL or prove runtime behavior.

The permission-choice prompt was skipped. The recommended policy is implemented as a **PROVISIONAL LOCAL default, NOT approved for live use**. No commit, push, deployment, live request, account reactivation/grant on live, installation, dependency change, database startup/migration/test execution, or reset operation was performed by this worker. Work stayed inside TeamTalk; checked-out HEAD remains `20c456a`.

Existing account roles, account Active-management routes/protections, mail/OTP configuration and `PURGE_UNUSED_UPLOADS=false` were not changed. The authored test configurations explicitly keep employee authentication/mail disabled and upload purge off. No shared task/API types were edited.

## Exact worker-owned files

- `backend/migrations/007_task_management.sql` — four additive module tables and constraints/indexes; no existing-row rewrite or backfill.
- `backend/src/services/tasks.ts` — transaction-local policy, tasks, hierarchy, fixed-action access history, truthful summaries and scoped invalidation.
- `backend/src/routes/tasks.ts` — exact relative routes; exports **`taskRoutes()`**.
- `backend/src/auth/role-policy.ts` — four permission-description entries only; no change to `ROLE_POLICY`, the role enum or admin/member behavior.
- `backend/tests/tasks.test.ts` — authored isolated real-app/API/PG/WS regressions.
- `backend/tests/task-migration.test.ts` — authored real pre-007 rollback/upgrade/data-preservation/restart regressions.
- `backend/tests/tasks.evidence.md` — this unrun-status handoff.

## Parent integration / known test maintenance

Parent owns the app mount and frontend/eventbus integration. Mount the router under the existing API router:

```ts
import { taskRoutes } from './routes/tasks.ts';
// inside createApp(), before mounting api at /api:
api.use('/tasks', taskRoutes());
```

The event is exactly `{ t: 'tasks.changed' }`, with no `data`, IDs, task title, review, progress or scope. The frontend should invalidate/refetch authorized task views on it. Parent handles existing `user.updated` refresh behavior for account status/role/profile changes.

**Existing suite requiring parent maintenance:** `backend/tests/migration-preservation.test.ts` still lists migrations only through 006 and hard-codes `total: 6` at several upgrade/idempotence assertions. Adding 007 makes those old current-schema expectations stale. This worker deliberately did not edit that existing suite or its historical fixtures. The new `task-migration.test.ts` explicitly tests the real pre-007 boundary and expects seven migrations. Do not describe the full old backend suite as passing until the parent updates those expectations and runs everything serially.

No type-contract change is needed or requested: the backend uses the parent's exact shared task contract, re-exported through the existing backend API type module.

## Implemented local rules and response semantics

- Workspace roles remain `admin` / `member`. No title/email-derived, self-service or transitive task grant.
- Everyone can read their own tasks, hierarchy and final reviews. Only the assignee may update progress, including when the assignee is an Admin.
- Primary Manager: create/edit/evaluate only for employees whose current explicit primary slot points to that actor. Team Lead and Higher-Level Manager slots are read/monitor only. A person may fill several slots without duplicate invalidations.
- HR is a separately Admin-assigned read-all module capability. HR alone does not assign/edit/evaluate. Admin may manage all tasks but may never self-review.
- `mine` is always available. `team` requires at least one explicit reporting slot. `all` requires HR/Admin. Privileged unavailable scopes are 403; hidden and unknown task IDs return the same 404.
- Context people and Admin directory use display-only summaries. Internal eligibility email fields are never serialized into these DTOs. Missing hierarchy rows are revision 0, all-unassigned and HR false; GETs never create them.
- New assignees and changed reporting links must be active/eligible under the existing account policy; offline connectivity does not mean inactive. Authorized supervisors/HR/Admin retain historical access to inactive employees. An unchanged inactive historical supervisor link may remain.
- **Consequential conservative choice:** a new HR grant also requires an active/eligible target. Existing inactive HR settings can remain unchanged or be revoked, without granting login or reactivating anyone.
- Hierarchy revision is required. Self-reporting and cycles over all three outgoing supervisor edges are rejected. A no-op keeps its revision/time, creates no row if absent, appends no history and sends no event.
- Title 2–150, description at most 4,000 and review comment 1–2,000 Unicode code points after control-character cleanup/normalization/trim. These new text fields reject angle brackets (not HTML rendering/sanitization). Priorities are low/normal/high. Due times require timezone-qualified ISO instants or null and are returned in UTC.
- Assignment is immutable. Task details are editable only by Admin/current primary Manager before a review. Todo requires 0%; done requires 100%; in-progress/blocked stay below 100%. Completing sets `completedAt`; reopening an unreviewed task clears it.
- One final integer rating 1–5 and non-empty manual comment per completed task; no self-review, overwrite, metadata change or progress change after review. DTO permission flags reflect the current locked policy.
- List, performance and history limits default to 25 and are bounded to 1–100. Keysets are descending task ID, employee ID and access-event ID respectively. Cursor parsing rejects arrays/fractions/scientific notation. Search is a parameterized literal case-insensitive substring over title/description; SQL wildcard characters are not wildcard instructions.
- List `total` and `summary` use the full scoped status/assignee/search filter, independent of the current `before` cursor. Performance includes zero-task people in its authorized employee scope; all-scope includes all accounts, including inactive accounts. Unreviewed averages are null; ratings average only actual manual evaluations. No automatic score or ranking is returned.

## Locks, audit and invalidation

The new documented positive singleton advisory namespace is **727410**, distinct from existing account mutation 727408, upload quota 727409, auth/migration/seed locks and negative call-user locks.

Order is always:

1. Existing `withContentActor`: shared account guard, current eligible actor, current live session, READ COMMITTED.
2. Organization 727410: shared for all module reads, exclusive for all module writes.
3. Task/module rows. Module code never upgrades the account guard or takes an exclusive user/session lock.

Organization state is loaded only after the lock wait, without a cache. Hierarchy/HR changes and final reviews commit with their dependent history/revision writes; failures roll the transaction back. Existing end-of-transaction session-expiry checks remain in effect.

Hierarchy and HR changes append only fixed `hierarchy.changed`, `hr.granted`, `hr.revoked` actions with IDs and persisted display-name snapshots bounded to 60 code points. They share the same transaction as the change. There is no arbitrary metadata, credential/email, task content or review text column in access history. No new audit update/delete, task delete or purge endpoint exists.

Successful writes invalidate only eligible current readers; hierarchy/HR changes use the union of old and new readers to clear former-reader caches. Changed targets and eligible Admins are included. The event carries no content. No-ops/denials/rollbacks emit nothing. Delivery is best-effort after commit; WS failure is logged without reporting a successful database change as rolled back.

## Authored regression inventory — ALL UNRUN

`tasks.test.ts` targets a new `teamtalk_tasks_test` database. `task-migration.test.ts` targets a separate new `teamtalk_task_migration_test` database. Both derive credentials only from the existing throwaway global setup and verify its loopback endpoint, database identity and data-directory identity before creating anything. Name collisions fail; neither suite drops/reuses an existing database. Helpers/global setup are unchanged.

Authored coverage includes:

- Admin / assignee / primary Manager / Lead / Higher / HR / outsider policy and DTO flags; display-only people and no automatic grants/default rows.
- Self/mixed-edge cycles, repeated supervisor slots, stale/no-op revisions, strict arbitrary-role/payload rejection and no-state-change denials.
- Active versus offline; inactive employee history, no new assignment/grant, existing inactive links and existing self/demo Active protections.
- Owner-only progress, primary-Manager metadata versus read-only monitoring, completion/reopening, final manual review, no self-score/overwrite and concurrent stale-review/hierarchy races.
- Scope/search/keyset/summary privacy, literal wildcard and injection-like search strings, bounded cursors, zero-task performance and real manual averages.
- Real SQL constraint failures after hierarchy/history writes and after the review insert, asserting full rollback and no WS event.
- Persisted bounded history identities, exact history columns/actions, no email/credential/arbitrary payload, and no workspace-role/identity changes from task administration.
- Queued requests held at actual PostgreSQL organization locks while Manager/Lead/Higher/HR access is revoked; fresh active/session/role checks after middleware; actual account/org lock waits without inversion.
- Deduplicated current/affected-former WS audiences; exact payload-free events; unrelated users receive none; no-op/denied requests send none; simulated post-commit WS failure leaves committed writes successful.
- Actual pre-007 SQL/ledger rollback after DDL, additive/idempotent upgrade with all legacy/core rows and columns preserved, unchanged account IDs/password hashes/bytes, stored task/hierarchy/review after full app/pool restart, original attachment/thumbnail downloads, and a real DELETE-statement trigger proving unused-upload purge remains off.

For the parent, after mounting the route, run the focused suites **serially with no other root/backend test run active**, using the already-installed runner (no install/npx):

```sh
npm test -- tests/tasks.test.ts tests/task-migration.test.ts
```

Working directory: the TeamTalk `backend` directory. This command is a handoff instruction, **not an executed result**.

## Verification actually performed and limitations

- `npm run typecheck` in TeamTalk/backend: passed after writing implementation and both new suites.
- `git diff --check` in TeamTalk: passed for the tracked working diff. New files were inspected/typechecked, not staged.
- `git rev-parse --short HEAD`: `20c456a`.
- No backend/root test execution, live network/database action, deployment or visual/frontend verification by this worker.

The first-module design deliberately loads the small workspace directory/hierarchy into transaction-local maps and serializes module writes; paged task/history/performance SQL remains bounded. This is not a claim of large-organization load validation. Audit/review append-only behavior is an API/service guarantee, not protection against a database owner. Existing external demo-reset `TRUNCATE CASCADE` behavior can still clear dependent module tables; no reset was invoked or added. Best-effort WS invalidation is not a durable outbox or a distributed event bus. Provisional policy and authored regression sources are not production approval or a broad security certification.
