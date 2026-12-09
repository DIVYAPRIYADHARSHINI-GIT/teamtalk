# TeamTalk — Task Management and workspace sections release

## Current status

**Pre-publication receipt: authorized for rollout; 3/3 complete final-source pipelines passed.**
This committed receipt establishes source readiness, not a completed provider rollout. Post-deployment
checks will be recorded separately to avoid a documentation-only second automatic restart.
The prior live release is `20c456ab65d881df05bff102f92db13933215821`.
The completed 8 December task-only acceptance is retained as historical evidence; it does **not**
validate the subsequently added navigation/call-history changes or release wording.

## Final combined-source acceptance

[Exact acceptance record](acceptance-20261209064120-f5839b33.json): **9 December 2026,
12:11:20–12:49:32 IST**, **3/3 consecutive pipelines, 45/45 stages**, unchanged source throughout.

| Checks | Each pipeline |
| --- | --- |
| Syntax / typecheck / production build | 21 scripts; both typechecks and build passed |
| Tools | 5/5 |
| Backend | 874/874, 24 suites |
| Frontend | 423/423, 12 suites |
| Original browser | 256/256 |
| Employee link | 54/54 production + 54/54 StrictMode |
| OTP | 33/33 production + 33/33 StrictMode |
| Collaboration | 43/43 |
| Roles/audit | 29/29 |
| Task Management | 62/62 |
| Workspace sections | 83/83 |

The parent independently recomputed all **191 source-file hashes**, confirmed identical path-set
and manifest bytes, verified **45 private stage-log hashes** and **27 browser-result hashes**, and
confirmed all **23 fixed local fixture ports** released. Git HEAD was still the prior release at
verification. No staged/published source is substituted for these tested bytes.

- Source SHA-256: `760b593ed9476d7a38853da44d42825111d62b2248299739e7c4958902c0ca3f`
- Acceptance JSON SHA-256: `8474d5e0ef211c1c47f15cc20a9484bb1061101df64243a35adb3082a95c4673`
- Final task report: `tasks-browser-b4a60e516d96c5cb52a58c18.json`
- Final section report: `workspace-sections-browser-07f8a35c1ee55fb14606868e.json`

Each final task run passed 20 axe/layout cases and each section run passed all 34 strict cases,
with zero violations/waivers; section incomplete results were also zero. Task fault injection retains
exactly two deliberate 404 resource diagnostics separately from unexpected errors. All task/section
runtime, media, external-request and guard-error counters were zero. Roles/audit and collaboration
reported **zero warnings in all three final runs**; every recorded cleanup passed. Earlier warnings
and failures remain historical evidence, not erased or reclassified.

Four final-run frames were visually reviewed: desktop light Updates, phone dark Calls, phone light
More/Starred and desktop light Tasks. Captures are synthetic, masked, private and not publication
candidates. The app UI controls are exercised before screenshot masking.

Retained build/unit caveats: two Node localStorage ExperimentalWarnings per frontend unit run;
Vite's unchanged 900 kB chunk warning and ineffective dynamic import notice. The final main bundle
was **960.74 kB minified / 289.36 kB gzip**. Collaboration process times were **55/370/334 seconds**,
versus internal report times **29/28/29 seconds**; the process-lifetime gap remains unexplained.
These caveats are disclosed, not a claim of warning-free builds or performance certification.

### Pre-deployment live preservation baseline

`reports/live/task-navigation-a52104699887c306e5bfc488-before.json` passed **10/10** before checks.
Observed: **9 accounts, 9 Active, 196 messages, 7 attached files, 93,916 file bytes and 8 named channels**.
Account-field fingerprints were retained privately. The probe used **one own Admin login/logout**,
revoked that session and made no other writes, no browser/media requests and no new-module probes.
This is not a backup, an atomic DB snapshot or byte-level integrity proof. Normal authentication/
presence bookkeeping and concurrent-user/server activity are outside the preservation comparison.

## Owner decisions and boundaries — 9 December 2026 IST

- **08:10:** owner explicitly requested push and deployment. A subsequent policy/backup question
  was skipped; its selected-option field was not treated as a completed confirmation.
- **08:21:** owner explicitly stated that the database contains recreatable demo/sample data,
  accepted that risk and authorized publication. This is a sample-data risk acceptance, **not an
  independently inspected backup or a restore exercise**. No database reset/deletion was requested.
- Owner then **answered** the feature-scope clarification, selecting **Reuse TeamTalk features**:
  announcements/channels rather than new disappearing statuses or multi-group community systems.
- The reviewed task rules are retained for the authorized sample-data rollout. No automatic reporting
  links, HR grants, account activation or inferred authority is introduced. These remain explicit Admin actions.
- Existing free/no-card resources only. No paid plan, dependency installation, provider, TURN workaround,
  new account login, secret, signing-key, database URL or environment change is part of this release.
- Post-publication checks will be read-only application checks using existing public demo accounts.
  Own sign-in/sign-out sessions and normal presence/last-seen bookkeeping are disclosed exceptions.
  No live QA records, task/review creation, account-status writes, HR/reporting grants, calls or media capture.

## Screenshot mapping — functional reuse, not a WhatsApp clone

| Section | Implemented behavior |
| --- | --- |
| Chats | Opens the existing last/default TeamTalk conversation; existing channel and DM lists remain. |
| Updates | `/updates` lists actual readable announcement channels, with an archived toggle and links into existing conversations. These are lasting announcements, not disappearing statuses. |
| Communities | Opens the existing Browse channels dialog and existing join/create rules. No new community membership layer or Admin private-channel bypass. |
| Calls | `/calls` shows incoming/outgoing call metadata for the viewer's current eligible two-person DMs, with real pagination, status, timestamps and stored start/end duration only. Opening history never starts or accepts a call. |
| Media | Opens existing shared-file search in files mode. A word or filter is required; blank all-file browsing is not claimed. Existing authorized picture and source-message actions remain. |
| Meta AI ↗ | Internal disclosure page followed by an explicit external link to `https://www.meta.ai/`. No embedded assistant, model/API integration, prefetch or automatic transmission of TeamTalk content. |
| More → Starred | Alias of the existing private Saved messages list. The original Saved messages shortcut/heading remain. |

Search, Mentions and replies, Scheduled messages, Meetings, Task Management and Admin tools remain.
No screenshot badge counts (such as 45/22) are copied or fabricated. The drawer supports keyboard
focus containment; link/button targets in the new primary navigation are at least 44 px.

Official Meta destination was verified from [Meta AI](https://www.meta.ai/) and
[Meta's assistant information](https://ai.meta.com/meta-ai/assistant/). It is an external service with
its own terms, account requirements and regional availability. TeamTalk is not affiliated with Meta
or WhatsApp; external provider behavior is not tested by the local journey.

## Task policy and data impact

- Employee: own tasks, hierarchy and reviews; only the assignee updates progress.
- Explicit current primary Manager: read/assign/edit/review their directly assigned employees.
- Team Lead and Higher Manager: monitor only their explicitly assigned employees, no inherited tree authority.
- HR capability: read all task/performance/review records, no task write solely from HR.
- Admin: all module records and task management except self-review; hierarchy/HR and existing account-status tools.
- Global roles remain exactly Admin/Member. Three explicit reporting slots, no self-links/cycles, no
  title/email-inferred authority. Fixed task assignees; one final manual 1–5 rating/comment per completed task
  locks progress, metadata and further reviews. No automatic productivity score/ranking.
- Active/Inactive is account access, separate from presence. Deactivation preserves historical records
  and links; later explicitly authorized reactivation restores retained settings.

Migration **007** adds only the four task tables and their constraints/indexes. No existing user,
role, status, chat, file-byte or conversation rows are rewritten. No default hierarchy or access
backfill. Task text/reviews persist in PostgreSQL; no task content is placed in localStorage.
The existing startup migration runner applies 007 after deployment; no destructive down migration
or reset is added. Foreign keys may restrict out-of-band user deletion. Existing external demo
`TRUNCATE … CASCADE` behavior is not changed or invoked.

Call history uses existing call tables and **adds no migration**. `GET /api/calls/history` is SELECT-only
under the existing fresh actor/session/account gate. Current original participants must still form an
active, eligible, unarchived two-person DM. Admin has no override. Keyset pages preserve PostgreSQL
microseconds. Only display metadata is returned—no session/client IDs, SDP, ICE or relay credentials.
Expired live records are not transitioned by a history read; existing maintenance remains responsible.
Authentication middleware's ordinary session-use bookkeeping remains unchanged.

Task-access changes/reviews remain atomic and revision-checked. Payload-free invalidations are
best-effort/process-local, not a durable outbox or distributed event bus. Directory loading and serialized
task writes target a small workspace; no large-organization/load certification is claimed.

**Public shared-demo Admin access is unsuitable for confidential employee or HR information. Use
fictional data only.** Mail/OTP/enrollment and unused-upload purge remain off; no real mail/provider
readiness or TURN availability is established by this rollout.

## Review fixes and retained development evidence

- Added real participant-scoped call-history API tests: author reported **93/93** and backend typecheck.
- Added section UI/static/request-race tests: author reported **71/71** and frontend typecheck.
- Initial combined parent preflight: typechecks, tools **5/5**, backend **774/774**, frontend **362/362**.
  New browser stopped **12 passed / 1 failed / 70 not run** at `CONVERSATION_LINK_MISSING`:
  `workspace-sections-browser-26cb0b8cb85f9714d90882dd.json`. The fixture incorrectly expected the
  recipient's empty DM to be visible before its first message. Existing server behavior intentionally
  hides it. The harness now verifies the initial hidden state, sends the genuine first message, then
  opens the recipient's delivered conversation. No application rule was weakened.
- Independent source review found that an already-open private picture could remain visible after
  channel removal. The modal now hides during render as soon as known channel/account access is
  lost and clears its own modal state. The browser removal case also checks an actually loaded image.
- Call history's local guard used a stale *active-account* `memberCount` as structural membership.
  It now uses the two original member IDs plus current active states, so reactivation is not hidden
  until a complete bootstrap. This is not a new authority grant; the server still filters every page.
- These picture/reactivation regressions were observed before fixes: **4 failed / 72 passed** in
  `.tmp/sections-review-before-f30e1f04ef25/frontend.log`. Retained unchanged.
- Search/Media previously offered offsets beyond the existing **2,000** ceiling. A shared constant
  now keeps API continuation and UI aligned, preserving full totals and showing an honest “narrow
  your search” notice at the last legal page. The ceiling was not raised. New real-PG regressions:
  author reported **18 failed / 6 passed** before, **24/24** after, with >2,000 message/file fixtures
  and unchanged-data checks. Prefix/tokenizer/ranking behavior was not changed; NR-01 remains separate.
- Added focus trapping to the mobile drawer without stealing keys from portalled popovers; shared
  trapping also handles focus initially on the dialog container.
- Browser testing exposed an additional Calls display bug: a newly created, message-less recipient
  DM may not yet be in that tab's channel index. Freshly server-authorized history is now shown for
  that case, still checking viewer/peer eligibility and applying locally known denials. A separate
  payload-free access event invalidates history even when an unknown DM did not change local maps.
  The server's original-participant/current-membership rules remain authoritative.
- Popovers previously attempted focus while still `visibility:hidden` during initial measurement.
  Focus now moves once after the positioned visible DOM commits. More/Starred keyboard coverage
  demonstrates this. Visible announcement-link text now matches its accessible label; the redundant
  Communities subtitle is available via description/title rather than mismatching the visible label.
- Mobile More is an inline disclosure inside the existing modal drawer. This avoids a second
  portalled nonmodal menu over a modal drawer, which produced 23 unresolved contrast nodes. Desktop
  More remains a popover. No axe rule, severity or incomplete result was waived.

### Section-browser chronology — all reports retained

All filenames below have prefix `reports/workspace-sections-browser-` and suffix `.json`.

| Run ID | Passed / failed / not run | Finding |
| --- | --- | --- |
| `26cb0b8cb85f9714d90882dd` | 12 / 1 / 70 | Incorrect initial recipient-DM fixture expectation, described above. |
| `178f07ac65714c3447a8a30b` | 19 / 1 / 63 | Upload readiness timeout. Harness now waits for the actual destination composer label, not merely a changed URL and any h1; no upload bypass/retry added. |
| `ab49735daa41034dc3783440` | 31 / 1 / 51 | Search assertion incorrectly required the entire body in a headline result. |
| `1cb94f6876fdc8f75800b357` | 31 / 1 / 51 | Diagnostics confirmed one correct API message/body and one DOM result; the UI intentionally renders the server snippet. The replacement compares that exact snippet and opens/verifies the original message by ID. No search algorithm fix is claimed. |
| `59fd0fd093ee32f4f5040885` | 38 / 1 / 44 | Server-authorized call history hidden by an unindexed empty recipient DM; application fix above. |
| `c8c49f7ea072a38dc501bead` | 43 / 1 / 39 | Keyboard disclosure inspection ran before asynchronous navigation committed; same predicate now waits for render. |
| `9b62b735df122e0ed4279afc` | 43 / 1 / 39 | More failed to focus Starred; shared visible-popover focus fix above. |
| `a532c6c2ea30b09e2f1f2916` | 44 / 1 / 38 | Four serious label-content/name mismatches; visible/accessibility label fixes above. |
| `d7e442fb6b37791bb6841d6d` | 53 / 1 / 29 | Mobile action failed before its audit; no runtime/API errors recorded. |
| `e44cd2d4ac864991de3585eb` | 53 / 1 / 29 | Added safe classification confirmed a detached browser element. Harness now waits for responsive sidebar replacement and two rendered frames before taking handles. |
| `4f90536f855729b276e5e98c` | 59 / 1 / 23 | Mobile More: zero violations but 23 raw unresolved contrast nodes. Replaced the nested popup with an inline drawer disclosure, not a waiver. |
| `9f382022246a2238b04680f3` | **83 / 0 / 0** | **9 December 2026, 11:06:22–11:08:06 IST**, focused journey passed. All 34 strict audits had zero violations, unresolved results or overflow; keyboard and access-removal checks passed. |

The green focused run recorded zero browser/root/Node/PostgreSQL runtime warnings or errors,
external/Meta requests, media/RTC attempts, guard blocks and history writes. All ordered teardown
checks passed and its three ports were released. Three build warning lines were counted; that harness
does not retain their raw text, so no specific cause is inferred solely from that count. Parent viewed
Updates desktop light, Calls phone dark, More phone light, Media-results desktop dark and Meta-AI
phone light frames. These are synthetic local captures, not live screenshots; fields are deliberately masked.

Private combined diagnostics: `.tmp/sections-release-preflight-ef5917cf6159/` (initial failure) and
`.tmp/sections-release-preflight-ce086ad6d094/` (later preflight: typechecks/tools 5, backend 798 and frontend 368 passed, then the upload-readiness timeout). Failures are retained, not relabelled
as passing. Application/test/tool changes reset acceptance; these earlier failures required restarting
at **0/3**. The final completed sequence is recorded above.

### Combined acceptance and collaboration follow-up

- Focused final-section-era check: backend/frontend typecheck and **370/370 frontend** passed;
  Task Management **62/62** passed in `tasks-browser-b3f1bd029cd61680ba79f9f6.json`.
- First combined attempt `acceptance-20261209054124-7a61b155.json` stopped **0/3**. Syntax,
  typecheck, tools **5/5**, backend **798/798**, frontend **370/370**, production build, original
  browser **256/256**, link production **54/54** and OTP production **33/33** passed. Collaboration
  `8515bb9a6a2f9d01` stopped at phone-dark controls: **39 passed / 1 failed / 3 journey groups not run**,
  `PHONE_ACTION_UNAVAILABLE`. Its retained screenshot shows the mobile drawer over the controls;
  server/browser issues were not recorded and cleanup passed.
- Adding explicit sequential menu/drawer dismissal checks did **not** establish a harness-only fix:
  focused `collaboration-browser-e9de98a69fd933c3.json` failed `PHONE_DRAWER_DID_NOT_CLOSE` in
  phone light (**37/38 recorded checks**, later journey groups not run). Both its account-audit frame
  and failure frame show the drawer but no Account popup. It recorded five shutdown-phase server
  warnings and two expected transport events; specific warning text/cause is not retained. The process
  finally reported exit 1 after 6m11s; a stop request was issued near that exit, so no forced-stop
  attribution or detailed duration explanation is established.
- Source review identified that closing a focused popover on outside scroll could strand focus on
  the document body. Popovers now restore the anchor on unmount/dismissal unless the user already
  focused elsewhere, ignore a detached Escape handler, and trap Tab when hosted from a modal.
  Unrelated scrolling no longer dismisses a stationary fixed-anchor menu; moved anchors still close.
  The exact trigger in the retained failure is not inferred beyond the observed missing popup/drawer.
- Collaboration checks now require the real Account popup to be visible before and after its audit,
  test that scrolling the separate sidebar list keeps a stationary-anchor popup and its focus, and
  separately verify Escape restores drawer focus and closes the drawer. No call/media, accessibility
  or existing assertion was removed. **Typecheck and 370/370 frontend tests passed** after this fix.
  Focused `collaboration-browser-2cc9673cccffee4b.json` then passed **43/43**, with zero server
  warnings/errors, zero expected transport events and complete cleanup. The parent visually inspected
  its phone-dark Account frame and confirmed the actual popup is present. The subsequent full sequence
  passed pipeline 1, then encountered the independent membership/read-state race below.

### Read-marker / membership race exposed in pipeline 2

`acceptance-20261209060238-f2e41f65.json` completed **1/3** full pipelines before pipeline 2's
original browser failed **254/256**, in `original-browser-20261209-114325.json`. The two failed
assertions were an unexpected **500** on the synthetic user's automatic channel read marker and
the corresponding server error. The private server log locates it in `membershipDto`: membership
was removed after the route's separate authorization check but before its response DTO read.
This is a reproduced application race, not an assertion waiver or an `NR-01` search failure.

- `/channels/:id/read`, `/unread` and `/notify` now all use the existing **withContentActor →
  lockChannel → fresh requireMember → mutation/DTO/unread-count** transaction boundary. The same
  lock order is used by membership changes. Denied/rolled-back writes publish nothing; successful
  own-user events follow commit. Delivery failure uses a fixed warning, not a false rollback/500.
  Current permissions and response formats remain unchanged; denied access is never fake success.
- New backend regression suite `membership-state.test.ts` reproduced the original 500 before the
  fix (**1 failed / 2 skipped** for the selected reproduction). The worker then ran **76/76** real
  PostgreSQL/API tests covering actual lock ordering, both race orders, rollback, expiry, fresh
  account/session/role checks, event boundaries and response semantics; backend typecheck passed.
- The frontend now owns automatic-read timers/flights by the captured session and channel generation.
  It coalesces to one flight, stops queued/new reads while leaving, waits for already-dispatched reads
  without treating abort as rollback, then leaves under the same identity. Late replies cannot overwrite
  a rejoined/new-account membership. Duplicate leaves share the outcome; failures release the guard.
- The actual-store/HTTP-client regression suite `channel-reads.test.ts` observed **30 failed / 23
  passed** before the fix, then **53/53** passed. Full frontend **423/423 across 12 suites** and
  frontend typecheck passed by the worker. These focused results preceded the final three complete
  combined pipelines recorded at the top of this receipt.

All preceding reports are retained as evidence for their own source. The final full source snapshot
restarted at **0/3** and retained every old browser check; no expected-error rule was relaxed to ignore
the 500. Existing account/content bytes, schemas, credentials and production data were not changed
by these local regressions.

Repository destination/access and the existing Vercel login were checked. Remote `main` remained
`20c456a`; the existing local author was retained. No package/lockfile, `render.yaml` or `vercel.json`
change was present, and a 169-file TS/TSX/MJS/SQL source scan found no hidden control characters.
These are scoped checks, not an exhaustive security or publication-candidate review.

The final pre-staging candidate set contains **150 paths**, path-set SHA-256
`2be1a20793e2749bb11a899cfb8b7059b5e575b0145030f98f556362b6771216`.
All 94 candidate JSON files parsed. No forbidden private env, database, build/dependency, profile,
raw screenshot, trace/HAR or out-of-project path was included. Credential/private-key/token/signed-URL/
media-secret scans found one credential-shaped literal in `backend/tests/membership-state.test.ts:573`;
manual inspection confirms it is a deliberately thrown synthetic, nonconnecting error string testing
log redaction, not a credential or connection attempt. Earlier independent report review found no
concrete blocker; subsequent reports and the final manifest were rechecked. This is a scoped
publication review, not an exhaustive security/privacy certification. Nothing ignored was force-added.

## Verification plan and limits

The combined driver retains all prior stages and adds the workspace-section journey: **15 stages
per pipeline**, requiring **three consecutive complete pipelines on unchanged application/test/config/tool bytes**.
Current unit floors are tools 5, backend 874 and frontend 423; actual execution results control the report.
Task browser retains 62 groups; workspace-section browser plans 83 groups, including 34 strict
light/dark desktop/390px audits. Any failure stops the sequence; no assertion or warning policy is
weakened to obtain green.

The new section journey uses four synthetic accounts, real local production frontend/API/WS/PG,
three small uploaded files, 31 clearly labelled terminal call-metadata fixtures plus a real API
invite → UI Decline lifecycle. It does not claim that metadata fixtures prove native media; the
existing collaboration suite remains the separate synthetic-device/native-RTP evidence. Meta AI is
DOM-inspection-only and is never opened by tests. Real mail, external requests and native media are
prohibited in the new journey. Screenshots are masked and remain private/ignored pending specific review.

Known existing caveats remain: Vite bundle-size/ineffective-import warnings; Node's frontend-unit
localStorage warning; previously counted collaboration shutdown-phase warnings with unknown specific
cause and process-duration gaps. Lint is not configured. Automated axe/unit/browser checks are not
WCAG/security certification, cross-browser/physical-device coverage, or a production backup audit.

## Publication gates and evidence

1. Complete and independently verify the new frozen-source run, including results/log hashes and rendered frames.
2. Review the exact scoped publication path set and content; exclude private envs, credentials, databases,
   builds/dependencies, profiles, raw auth/media captures and unreviewed screenshots. Public repository
   access and existing Vercel login have been confirmed; no files are staged yet.
3. Commit/push normally to the authorized existing repository; use existing auto-deploy connections.
   No force-push/history rewrite, paid provisioning, database reset, or secret rotation.
4. Confirm the exact frontend deployment and backend feature readiness; execute only the approved read-only
   checks. Record ordinary own-session effects. Do not claim an exact Render SHA or migration-ledger
   inspection unless actually observed.
5. Keep the post-deployment receipt local if updating documentation would otherwise trigger a needless second restart.
