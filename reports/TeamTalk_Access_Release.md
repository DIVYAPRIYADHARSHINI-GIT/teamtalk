# TeamTalk — roles and database-security release

**Published 8 December 2026 · live read-only check completed 13:43:43 IST (Asia/Calcutta).**

## Result

The Admin/Member permissions overview, administrative account audit history and database/security
hardening are published. **21 of 21 read-only live checks passed.** The owner explicitly chose
read-only deployment verification rather than the proposed QA account/channel/message write plan.
No QA records, live role/status/password changes, message/file writes, resets or live security probes
were performed. OTP/email verification and automatic upload purging remain OFF.

- Frontend: <https://teamtalk-iota.vercel.app>
- API: <https://teamtalk-api-xe2q.onrender.com>
- WebSocket: `wss://teamtalk-api-xe2q.onrender.com/ws`
- Published commit: [`20c456ab65d881df05bff102f92db13933215821`](https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk/commit/20c456ab65d881df05bff102f92db13933215821)
- Previous deployed baseline: `c32954fc3866cf3d05e2d8cb5e8b0dd09c914c15`.
- Vercel production inspected **Ready**: `dpl_99tkBGFdQNC3X9p23UqThK9uJhS9`, created13:41:11 IST,
  aliasing `https://teamtalk-ey22w30jq-divya-6411.vercel.app`. GitHub's Vercel status matched the exact
  published commit.
- Render's live permissions/audit endpoints returned200 and the real browser UI/API interaction
  succeeded. Exact Render deployed SHA was **not independently inspected**; no private dashboard
  access or raw environment/connection-string inspection is claimed.

The implementation is TeamTalk's React/TypeScript/Vite frontend, Express/`ws` backend and PostgreSQL,
worked on in Designer. The exact underlying AI model ID is unavailable. LeaveDesk and PayrollLite
were not touched. No dependency, paid resource, credit-card setup or host migration was added.

## Where to find the features

**Admin panel → Permissions** compares the15 named rules for the two existing roles.
**Admin panel → Audit history** shows newly completed administrative account changes.

These views are Admin-only. Existing Member accounts remain Members; this deployment does not
promote the owner or anyone else, and there is no sign-in role selector. The current public demo's
shared Admin is still a shared account—not proof of a particular human's identity or confidential
employee-production security.

History covers admin account creation, role/status changes, name/title changes and admin password
resets. It excludes dedicated email/credential/content fields and has no fabricated backfill. It is
not a tamper-proof external log: direct DB access can alter it, and the existing explicit demo reset
would clear it. No reset was performed here.

## Approval and data safety

Before publication the owner approved **“Deploy, but keep live checks read-only”**, then confirmed
**“Confirmed — proceed with read-only rollout”** for:

- Existing approved free/no-card services.
- A current database backup or usable restore point.
- A standard PostgreSQL TCP URL without destination query overrides, compatible with the stricter
  verified-TLS configuration.

Those private prerequisites are **owner-attested**, not an independently inspected or exercised
restore procedure. The database connection/signing key were not rotated. Migration006 is additive
(audit table, constraints and indexes); it does not rewrite/delete accounts, messages, memberships or
file bytes. No audit backfill or retention deletion is introduced.

The161-file application/test/config source fingerprint remains exactly the accepted value:
`271e3a485b491b88f6ca06f7199c102f8885a2895fbf975c559b1207c433c0a2`.
Seventy-five reviewed TeamTalk paths were committed using the configured author identity. No private
profile, filled environment file, database, raw auth screenshot or actual credential was staged.
Three credential-shaped strings were reviewed as non-connecting synthetic TLS parser fixtures.

## Live read-only verification

[Before:3 of3](live/access-20261208-133546-810cef75-before.json) ·
[After:21 of21](live/access-20261208-134318-75bfa237-after.json)

| Check | Observed live result |
| --- | --- |
| Normal sign-in | Existing public-demo Admin and Member both signed in through the password form |
| Chat transport | Both authenticated WebSockets reached ready; existing Member message history loaded |
| Roles | Exactly Admin/Member; Member UI did not expose Admin tools; existing role/status fingerprints matched |
| Permission overview | All15 live API rule IDs rendered in the Admin view; live cropped screenshot inspected |
| Audit history | API and view loaded;0 records returned and the honest empty state rendered; live screenshot inspected |
| Audit controls | No event edit/delete controls were present |
| Private management projection | No unreadable private-channel rows were available to this Admin in the live inventory, so this specific boundary was **not exercised live**; local regressions cover it |
| Browser errors |0 page errors,0 console errors and0 third-party requests in both browsers |
| OTP | Still disabled; normal demo/password access retained |

The original JSON includes a conditional private-projection assertion; with zero applicable rows it
passes vacuously. `restrictedProjectionObserved:false` explicitly records that limit—it is not counted
as empirical proof of that privacy boundary on real data.

### Before/after aggregate comparison

| Data | Before | After |
| --- | ---: | ---: |
| Accounts / active accounts |9 /9 |9 /9 |
| Messages |196 |196 |
| Attached files |7 |7 |
| Original-file bytes |93,916 |93,916 |
| Channels |8 |8 |

Account identity/profile/role/active fingerprints also matched. Fingerprints remain private; raw
account or message contents are not included. These comparisons are not a complete byte-level
production data audit or a substitute for the owner's recovery point.

The after-check created/revoked three own sessions; baseline and endpoint-readiness checks each used
one additional own session. Ordinary online/last-seen metadata may update. One automatic read marker
was intercepted rather than written. Other attempted non-read-only operations:0; media requests:0.
Both browser processes closed and all these test sessions were revoked, with no cleanup failures.

## What was verified locally, not live

[Three-pipeline acceptance](acceptance-20261208053937-f81df33d.json) passed **3 of3** complete pipelines,
11:09:37–11:28:05 IST, before publication. All39 process stages exited0 and retained hashes match.
Each pipeline passed:

- Backend **648 of648**, frontend **209 of209**, tools **5 of5**.
- Original browser **256 of256**.
- Link **54 of54** and OTP **33 of33**, each in production and development-StrictMode.
- Native synthetic-media collaboration **43 of43**; new roles/audit browser **29 of29**.
-19 script syntax checks, typecheck and production build.

These exercised actual isolated PostgreSQL account/role/status writes, audit atomicity and rollback,
permissions and membership ordering, scheduled delivery, upload quotas, and reload/API-restart
persistence. TLS cases checked configuration and driver behavior without a real remote TLS handshake.

**Not tested live:** role/status/password/account writes, creation of audit entries, message/file
writes, concurrency/rollback, negative security cases, or actual call/media/TURN connectivity. The
owner declined the QA write plan, so no live test accounts or content were created to demonstrate them.

## Continuing limits

- This is focused engineering verification, not independent security/WCAG certification.
- Shared public-demo Admin access remains unsuitable for confidential employee use. Vercel Hobby's
  personal/non-commercial restriction still applies; no eligible private-workplace rollout is implied.
- Render Free can sleep/restart and has shared quotas. No always-on/zero-downtime guarantee or idle
  keepalive workaround. No TURN relay is provisioned; restrictive-network calls may fail.
- **NR-01 remains OPEN/not reproduced. Lint is not configured.**
- **TEST-WARN-01:** the first accepted collaboration run counted7 nonfatal teardown warnings; the next
  two counted0. Runtime/cleanup checks and process exits passed, but no original warning text was
  retained. The cause remains unverified; all new roles/audit runs recorded0 warnings.
- Earlier4/7 December evidence retains its original runner/session provenance; this release's live
  verification is8 December2026 IST.

This post-deployment receipt and its after-check JSON are retained locally rather than immediately
pushed again, avoiding an unnecessary second auto-deployment/restart. The application and README
are already published in `20c456a`.
