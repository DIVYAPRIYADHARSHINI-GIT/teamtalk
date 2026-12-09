# TeamTalk — Task Management local review

> **Historical task-only receipt, finalized 8 December.** On 9 December the owner subsequently
> authorized publication, accepted recreatable demo/sample-data risk, and explicitly chose new
> screenshot-inspired sections that reuse existing features. The prior skipped questions below
> remain part of the chronology, not the current authorization state. Source has changed; the
> 3/3 acceptance here remains evidence for its exact prior fingerprint only. See
> [the combined release report](TeamTalk_Task_Navigation_Release.md) for current verification and deployment status.

**Status: implemented locally; provisional permissions; NOT published.**

The live roles/audit/security release remains `20c456ab65d881df05bff102f92db13933215821`.
Its deployment approval and historical acceptance do **not** approve this module. The task-policy
question was skipped, even though the question result included a recommended-option identifier.
No live task records, reporting assignments, HR grants or account reactivations have been made.
No Task Management commit, push or deployment has been performed.

## What is available locally

Open **Task Management** in the left sidebar, alongside Meetings (`/tasks`). Existing accounts and
PostgreSQL are reused; there is no role chooser at sign-in or separate HR login system.

- **Tasks assigned to you:** assignments, status/progress, due dates and actual final manual reviews.
- **Team tasks:** current, explicitly assigned employees; task details, filters, pagination and factual summaries.
- **HR overall view / All tasks:** workspace-wide task and manual-review visibility for authorized accounts.
- **My hierarchy:** three explicit Team Lead / Manager / Higher Manager slots, including honest Unassigned/Inactive states.
- **Reporting administration:** Admin selects existing employees, changes the three slots, grants/revokes the HR module capability, and uses the existing protected Active/Deactivate account operation.
- **Performance & reviews:** actual task counts, overdue counts and averages of stored manual ratings. No automatic employee score, rank or inferred evaluation.
- **Module access history:** fixed-action hierarchy/HR changes; account status continues to use the existing account audit history.

Active/Inactive means **account access**, not online/away/offline presence. Reporting edits never
activate an account. No automatic hierarchy, HR capability or Manager grant is added.

## Provisional policy — explicit confirmation still required

| Actor | Read | Write |
| --- | --- | --- |
| Employee | Own tasks, reviews and hierarchy | Own task progress only |
| Current primary Manager | Tasks/reviews of employees whose explicit Manager slot points to them | Assign and edit task metadata; final review of completed tasks, never self-review |
| Team Lead / Higher Manager | Monitor employees explicitly linked to their slots | No assignment, metadata edit or review solely from these slots |
| HR capability | All employee task/performance/review records | No task write solely from HR capability |
| Workspace Admin | All module records | Assign/edit/review all tasks except self-review; manage hierarchy, HR capability and existing account-status controls |

Workspace roles remain exactly **Admin / Member**. HR is an Admin-assigned module capability, not
a new global role. Titles and email strings do not infer authority. Someone holding multiple
capabilities receives their combined allowed access, with deduplicated invalidations.

The hierarchy is **three explicit slots**, not recursively inherited authority through an organization
tree. Self-reporting and cycles across all three link types are rejected. Confirm that this matches
what “complete reporting hierarchy” should mean before release.

Assignments are fixed. One manual rating (1–5) and comment is final once submitted for a completed
task; it locks metadata, progress and further reviews. There is no transfer, cancellation, task deletion
or review-correction API. Confirm these workflow choices and the broad Admin task authority before release.

Changing a primary Manager changes who may manage historical tasks. Deactivation preserves historical
links/HR settings without permitting sign-in; a separately authorized later reactivation restores those
retained settings. Decide whether organizational policy instead requires fresh approval on reactivation.

## Data and deployment impact

Migration **007** creates only `task_hierarchy`, `work_tasks`, `task_evaluations` and
`task_access_history`, plus their indexes/identities/constraints. It does not rewrite existing users,
roles, account status, messages, file bytes or conversations. Missing hierarchy means revision 0,
all three slots unassigned and HR false; reads do not create hierarchy rows.

The application mounts the module and applies pending migrations on startup. **“Provisional” is a
visible disclosure, not a runtime deployment gate.** A future approved publication can therefore
expose the module and run migration 007; pushing to the auto-deploy branch is not a harmless backup.
No new dependency, paid plan, provider, secret, signing key or environment change is required or has
been made for this local implementation. No backup/restore exercise for this module is claimed.

Task descriptions, employee assignments, progress and manual review comments persist in PostgreSQL.
They are not placed in localStorage or the global chat cache. Existing shared-tab authentication is
unchanged: signing out in one tab signs out the others. Existing uploads remain PostgreSQL `bytea`;
unused-upload purge and mail/OTP remain off. No task attachment feature is added.

Foreign keys preserve task ownership and reporting references; ordinary out-of-band user deletion
can be restricted by these new relationships. Audit/history is append-only through the application,
not tamper-proof against a database owner. Existing external demo-reset `TRUNCATE … CASCADE` can
clear dependent tables. No reset, retention deletion, purge or destructive down migration was added.
After data exists, do not drop these tables to roll back an application release.

**The public shared-demo Admin credentials make it unsuitable for confidential employee or HR data.**
Use fictional data only. Admin task visibility is a separate provisional policy; it does not grant
access to private channels or other people's DMs. Free hosting limits, workplace-use eligibility,
private production accounts and a usable restore plan still need owner review before any employee rollout.

## Implementation safeguards and limitations

- Every route is authenticated. Service authorization is re-read under the existing account gate
  (`727408`), then organization lock (`727410`), then module rows. No role/hierarchy cache or lock upgrade.
- Strict bounded request schemas, safe whole-number IDs/cursors, revision conflicts and fixed assignees.
  Task lists, history and performance are paged (default 25, maximum 100). Context/directory are unpaged.
- Title 2–150, description ≤4,000 and review comment 1–2,000 normalized Unicode code points. UI/API
  share normalization; raw input budgets are deliberately larger than displayed character limits.
  These fields reject angle brackets and render as escaped text, not HTML.
- Supplied deadlines are timezone-qualified ISO instants, canonicalized to UTC milliseconds with extra
  fractional digits truncated. Omitted PATCH deadlines preserve stored values. Overdue aggregates use
  statement time after the organization-lock wait, not transaction start time.
- Only owners set progress: To do 0%, Done 100%, other states 0–99%. Unreviewed Done tasks may reopen.
- Hidden and unknown task IDs both return 404; unavailable privileged scopes return 403. UI task
  denial handling treats masked 404 as invalidating the parent snapshot, not proof that the task exists.
- Hierarchy/HR changes and access-history entries are atomic. Reviews/revision changes are atomic.
  Denied, no-op and rolled-back changes do not emit invalidations.
- WebSocket invalidation is payload-free (`tasks.changed`), targeted to authorized readers; access
  changes include affected former readers. Delivery is best-effort after commit, process-local, with
  no durable outbox or cross-instance delivery guarantee.
- Task reads clear old data on refresh/error/identity changes and reject late results. A dispatched
  mutation is not aborted merely because its own committed invalidation unmounted the form: abort
  cannot undo a commit. Late results remain owner-guarded. Writes are never automatically retried;
  conflicts/ambiguous results require a fresh read. HTTP deadlines include complete response bodies.
- Refresh preserves only navigation choices, not drafts or privileged records. Unsaved forms and
  filters are cleared and the UI says so. Already displayed data cannot be retroactively erased from
  memory or screenshots; missed invalidation/disconnection can leave it visible until revalidation.
- All module writes serialize; directory maps target a small workspace. No large-organization,
  distributed-delivery, load, cross-browser or physical-device certification is claimed.

## Verification — complete for this local source

**3 of 3 consecutive complete frozen-source pipelines passed: 42 of 42 stages.**

Exact record: [acceptance-20261208165906-0e3180f6.json](acceptance-20261208165906-0e3180f6.json).
Raw runner interval: **8 December 2026, 22:29:06–23:02:54 IST** (33 minutes 48 seconds).
No live verification or publication is included.

| Stage | Each of the three pipelines |
| --- | --- |
| Syntax | 20 scripts checked |
| Backend/frontend typecheck | Passed |
| Tools | 5/5 |
| Backend | 681/681, 21 suites |
| Frontend | 291/291, 10 suites |
| Production build | Passed, with warnings detailed below |
| Original browser | 256/256 |
| Employee-link browser | 54/54 production + 54/54 development StrictMode |
| OTP browser | 33/33 production + 33/33 development StrictMode |
| Collaboration | 43/43 |
| Roles/audit | 29/29; original 15 permission IDs retained, plus 4 task IDs |
| Task Management | 62/62; 0 failed, 0 not run |

The parent independently recomputed the **179-file application/test/config/tool manifest** and
verified all **42 stage-log hashes** and **24 browser-result hashes** against the completed record.
File-set equality and byte hashes matched; Git HEAD remained `20c456a`; staged paths: **0**.
Documentation/reports are outside that source manifest and were updated afterward.

- Frozen source SHA-256: `c3f611ceee545063c1c82a2b84c8b2fc28c568847ca8e4c5bd548816cd59bdbd`
- Acceptance JSON SHA-256: `b1ea0980304e26db28c8adb4a3ce42cdf97c6a0f6205396b770fbe663fac089d`
- Private stage logs: `.tmp/acceptance-20261208165906-0e3180f6/`
- Independent verification receipt: [tasks-acceptance-verification-20261208.json](tasks-acceptance-verification-20261208.json)

| Pipeline | Task browser evidence |
| --- | --- |
| 1 | [tasks-browser-2a7f0a8e769ceb3e4f3cd190.json](tasks-browser-2a7f0a8e769ceb3e4f3cd190.json) |
| 2 | [tasks-browser-a288d426cbc316b6f7d8513d.json](tasks-browser-a288d426cbc316b6f7d8513d.json) |
| 3 | [tasks-browser-ff1ced196c78beb560ce7e9c.json](tasks-browser-ff1ced196c78beb560ce7e9c.json) |

Every task run includes all 20 light/dark desktop/phone audits, both native keyboard-scroll cases,
both tab-strip keyboard journeys, Unicode editing, actual authority revocation, persistence/restart
and exact fault-injection cleanup. Task browser/root/network/media error counters were zero **apart
from the two deliberately injected and separately counted 404 resource diagnostics per run**.
The task harness waived no accessibility violations. Roles/audit recorded no warnings or issues.
All cleanup assertions passed, and the parent independently confirmed all **20 fixed fixture ports**
(19 browser-stack ports plus backend test PostgreSQL) could be rebound afterward.

Five final-pipeline task frames were visually inspected: desktop light task list, phone dark details,
phone light hierarchy, desktop dark administration and phone dark HR performance. They show the
expected sidebar/section navigation, three hierarchy cards, factual summaries and scroll-body focus
ring, with no observed horizontal clipping in those views. Forms are intentionally masked in saved
screenshots; that does not mean the interactive controls are absent. The raw images remain private
under `reports/screenshots/tasks/ff1ced196c78beb560ce7e9c/`, not staged or published.

### Warnings and timing limitations — not a warning-free certification

- Each frontend unit run retained one Node `ExperimentalWarning` about unavailable `localStorage`
  without `--localstorage-file`, plus its trace hint. No warning filter was added.
- Every production build retained the Vite chunk-size warning (threshold 900 kB) and an
  `INEFFECTIVE_DYNAMIC_IMPORT` notice for `config.ts`, which is also statically imported. The final
  build's main JavaScript chunk was **934.92 kB minified / 281.90 kB gzip**. Limits were not raised.
- Collaboration server-warning counts were **0 / 3 / 0** in `ed250e055711db08`,
  `968d865dd59ac32f`, and `aae38d54fbf1ded1`. The middle report has 3 warnings, no issues/errors,
  and successful cleanup. Source inspection confirms its unchanged logger increments warning counts
  but returns without recording an issue after `stopping=true`; thus these three were in that phase.
  The logger discards warning arguments, and the retained directory has no raw warning log. **Their
  specific cause is unknown**, not proven harmless and not an established `TEST-WARN-01` fix.
- The collaboration process durations measured by the driver were **54 / 367 / 372 seconds**,
  while its internal reports recorded **28 / 30 / 33 seconds**. The source/report inspection does
  not establish the cause or phase of that duration gap. All processes exited normally and fixture
  ports were released; no performance guarantee or explanation is inferred.

Historical roles/audit acceptance at `20c456a` is not reused for the changed working tree.
The driver retains every previous stage and now includes Task Management, updated unit floors,
production-build checks and exact source/result/private-log hashes. Any application/test/config/tool
change requires restarting the three-pipeline sequence.

### Retained development evidence

| Evidence | Result and scope |
| --- | --- |
| Initial root preflight | Typecheck; tools 5, backend 675, frontend 241 passed. Earlier source, before later UI/review fixes. |
| `tasks-browser-f85455f2460289a616f2e465.json` | **30 passed / 2 failed / 24 not run.** Phone read-only dialog scroll region failed axe; unexpected network counters were not diagnosed in that original report. Retained unchanged. |
| `tasks-browser-8eb41e99f8307d224f5107bc.json` | **47 passed / 2 failed / 7 not run.** All 20 visual/axe cases passed. Diagnostics identified aborted committed write responses and a cancelled GET preflight. HR assertion wrongly prohibited the legitimate own-performance list. Retained unchanged. |
| `tasks-browser-0a6c5869d71cc3c8a8726e41.json` | **56 passed / 0 failed.** Earlier focused green journey after dialog, mutation-lifecycle and own-scope assertion fixes; not final-source acceptance. |
| Unicode regressions before fix | **5 failed / 32 passed**; private `.tmp/tasks-unicode-before-1f40b1a843e8/tests.log`. |
| Reviewed-source typecheck attempt | Failed on a possibly undefined tab-index lookup; fixed with an explicit guard. Private `.tmp/tasks-review-preflight-ef35d546852f/typecheck.log` retained. Unit/browser stages did not run in that attempt. |
| Reviewed-source parent preflight | **Typecheck; tools 5/5; backend 681/681 (21 suites); frontend 291/291 (10 suites); expanded task browser 62/62.** Private `.tmp/tasks-review-preflight-6f72f90ca260/` retained. Browser report `tasks-browser-714657d55561fb430006e941.json`, raw runner 8 December 2026, 22:20:12–22:21:29 IST. This is one preflight, not three complete acceptance pipelines. |
| First complete-acceptance attempt | `acceptance-20261208165200-f815396b.json`, 8 December 2026, **22:22:00–22:26:42 IST**, stopped **0/3** at `BROWSER_RESULT_NOT_COMPLETE`. Syntax/typecheck/tools/backend/frontend/build passed. Original browser exited 0 with **255/255**, but the newly raised driver floor was 256. The only missing label versus the prior 256-check report was the conditional Today-at-14:00 shortcut, correctly absent at night. This was a driver/harness count mismatch, not a failed application assertion. Raw original result `original-browser-20261208-222258.json` and all diagnostics remain unchanged. |

The original browser harness now explicitly verifies that Today-at-14:00 is absent at/after its
13:00 cutoff, and on Sundays verifies that Tomorrow already covers Monday instead of silently
skipping that optional button. Existing present-button checks remain; the **256 minimum is not
lowered**. The task acceptance sequence restarted from 0 because this changed test source. Only
the actually executed time-of-day branch is browser evidence; no morning/Sunday execution is inferred.

Independent source review identified additional Unicode, masked-denial cleanup, response-body timeout,
NUL search, deadline precision and lock-wait overdue edge cases. Fixes and regression tests are local.
The backend worker reported a pre-fix focused run of 25 passed / 5 failed and three post-fix 30/30
runs. The HTTP worker reported original 18/18, expanded pre-fix 31 passed / 28 failed, then 59/59 and
typecheck. These worker results remain distinct from the completed parent full-pipeline evidence above.

The expanded task journey passed **62 check groups** in the parent preflight, retaining 20 axe/layout cases
(5 views × 1440/390 px × light/dark), keyboard scrolling and both tab strips. It uses a new retained,
private local PostgreSQL cluster, actual production Vite build/API/WS, nine synthetic accounts and
seven incognito contexts. It makes no live requests, sends no real email and denies media requests.
Fixtures finish with 27 tasks, one final review, five module-access events and three intentional
account-status events; these are assertions, not an authorization to create anything live.

Two narrowly scoped synthetic browser 404s and one delayed response probe are **fault injection, not
server-authority proof**. They test client invalidation/late-response handling with exact expected-error
budgets and bounded cleanup; existing genuine server denial/revocation checks remain. No accessibility
violation is waived. Screenshot inputs are masked; raw screenshots/runtime directories remain private
and ignored. Automated checks are not WCAG/security certification; lint is not configured.

The preflight recorded zero unexpected browser/root/network/media errors, with exactly two expected
injected 404 resource diagnostics kept separately; both holds and the delayed probe were disposed.
Ordered browser → API → physical pool → web → PostgreSQL shutdown passed; all three fixture ports
were released. Both phone themes passed native Tab/PageDown/Home scrolling. Both task tab strips
passed real Tab/Shift+Tab, wrapping arrows, Home/End, selected focus and reciprocal panel references.
Four saved preflight frames were visually inspected: phone dark reviewed details (visible focus ring),
phone light administration, desktop light hierarchy and desktop dark HR performance. The blank form
areas in captures are deliberate privacy masks, not missing controls. Full interactive forms are tested
before masks are applied. The unit log contains one Node `ExperimentalWarning` about unavailable
`localStorage` without `--localstorage-file`; it was not suppressed or counted as a browser error.

### Known coverage limits / prior unresolved evidence

- Task-specific suites keep employee enrollment off; prior employee-policy suites are separate evidence.
- Late-detail probe crosses a real update/refresh, not an actual session-identity replacement. Hook
  unit tests do not mount React; end-to-end flows and HTTP-client race tests cover different boundaries.
- No real Manager/HR records or confidential employee information were used. The old live read-only
  release check had no restricted private-channel rows available, so that boundary was not exercised live.
- `NR-01` prefix/first-letters search remains open/not reproduced. No application search fix is claimed.
- Earlier collaboration warning counts were 7/0/0; their detailed cause remains unverified. Do not
  conflate them with the diagnosed task-request aborts or claim an established `TEST-WARN-01` fix.
- Prior private-channel explanatory wording and possible scheduler-comment debt are not corrected by
  this task module. Path/pattern scans are not an exhaustive manual security/privacy audit.
- Report timestamps retain the runner's raw IST values. Supplied chat times and runner times are not
  silently reconciled or relabelled.

## Release gates

1. **Complete for the fingerprint above:** three full consecutive pipelines, independent hash/port checks,
   and selected saved visual review. Any application/test/config/tool change resets this acceptance.
2. Explicitly confirm supervisor/Admin/HR authority, three-slot hierarchy, fixed assignments and final reviews.
3. Obtain separate **Task Management deployment approval**, including data/privacy/backup/hosting impact.
   Earlier roles/audit rollout approval is not sufficient. Policy wording changes are source changes and
   must precede a new frozen-source acceptance run.
4. Before staging, review the exact new candidate set and exclude filled envs/secrets, databases, builds,
   dependencies, profiles, raw captures and unreviewed screenshots. No force-push or history rewrite.
5. Use an approved live verification scope; no live grants, status changes or task creation are implied
   by local synthetic testing or by a read-only rollout approval.
