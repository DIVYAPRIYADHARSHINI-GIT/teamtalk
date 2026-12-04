# TeamTalk — employee email authentication update

**4 December 2026 · IST · implementation tested locally; live activation pending email setup**

## Requested behavior

The owner selected company-domain registration for **`softage.ai`** and confirmed the first administrator's work mailbox. Employees must verify their own email, choose a password, and sign in before using TeamTalk. The initial admin address is supplied privately in the host environment, not hard-coded or exposed in public API configuration.

## Implemented

- Exact-domain employee enrollment with uppercase normalization, and rejection of non-company, suffix/subdomain and Unicode-lookalike domains.
- Two-stage registration: request the work-email link first, then choose/confirm the password on the verification page. No signup-supplied password can pre-hijack another person's mailbox.
- 256-bit random verification links; SHA-256 digest only in the database; 30-minute expiry; single-use transactional completion; all outstanding links consumed on successful proof.
- Link token in a URL fragment rather than a server query; immediate fragment scrubbing, including repeated same-tab links; no token in browser storage or error text. Opening/prefetching a page alone does not activate an account.
- Explicit email/password sign-in after verification, with no automatic authenticated session from the link.
- Server-side verification/domain/demo checks shared by REST authentication, WebSockets and signed file downloads. Shared demo credentials are suppressed in employee mode; old demo/unverified sessions are rejected/revoked.
- Scheduled delivery rechecks verified-employee eligibility, so a queued legacy message cannot bypass the new access rule. Eligible verified employees still schedule/send normally.
- Initial-admin assignment only to the configured mailbox after verified ownership, once. The first arbitrary signup is not an admin. Admin-created temporary-password accounts cannot bypass verification in this mode.
- Existing data preserved by an additive migration. Activation deactivates demo/non-company accounts and revokes invalid sessions, but does not delete user rows, conversations, files or memberships.
- Durable database marker: after employee protection is enabled, an omitted/false deployment flag cannot reopen that database as a public demo.
- Free-tier-aware mail limits: one reservation/minute, five per recipient/hour, default75 per rolling24h. Unconfirmed delivery or quota exhaustion activates no account. Resend HTTPS transport uses no added SDK/package and logs no mail token/key/provider body.
- Legacy/local demo mode retained for compatibility and the existing regression suite. Real live activation is deliberately gated until email delivery is ready.

## Verification

The final full pipeline started at **14:51 IST** and passed:

| Check | Result |
| --- | --- |
| Backend/frontend typecheck | Passed |
| Backend tests | **186/186**, including 95 new employee-authentication checks |
| Frontend existing tests | **50/50** |
| Credential-tool tests | **5/5** |
| Production build | Passed |
| Existing full browser suite | **255/255**, run `20261204-145124`, finished 14:55:00 IST |
| Existing accessibility audit | 184 views, zero axe violations, zero unresolved measured review findings |
| Employee-mode real browser suite | **53/53**, run `20261204-145500`, real built frontend/API/Postgres with in-process test mail |
| Real emails sent by tests | **0** |

The evening/afternoon suite has 255 checks; the earlier 256 count included the existing before-13:00 same-day scheduling shortcut. No original assertion or browser test was removed to obtain these results.

The new API tests cover domain bypass attempts, pending-token/session denial, old JWT/file/WebSocket lockout with an unchanged signing key, mailbox-proof password selection, token hashing/expiry/replay, parallel requests/completions, initial-admin claims, provider failures, restart-safe quotas, deactivation, policy changes and row/content preservation.

The new browser checks cover company-only forms, no pre-verification chat/session, actual email-link UI, fragment scrubbing, confirmation mismatch, explicit sign-in, role separation, live messages, uploads, sign-out gating and 7 axe audits across the new views/themes/widths. An explicit assertion confirms the dark theme is really active. Provider failure is shown as an error and is not automatically replayed into a misleading cooldown success. They do not claim actual corporate inbox deliverability.

## Findings fixed before live rollout

### AUTH-BUG-01 — repeated same-tab link left the verification fragment visible

The first employee browser run that reached the repeat-link check passed 30 of 31 checks at 14:26. The page had scrubbed its initial fragment, but reopening the same verification link was a same-document navigation and did not remount the component. The mount-only scrub effect did not run again.

The correction handles new router locations and native hash changes, keeps the token only in memory, scrubs the URL again before paint, and ignores stale completion responses from a prior link revision. The same test then passed, including repeated links and continued verification. No live account was affected: the defect was found locally before employee mode was deployed.

Evidence is preserved in the ignored local archive `reports/screenshots/employee/20261204-142555/FAIL-31-owner.png` and its test-result JSON. Page screenshots do not show the browser address bar; the failing automated check is the evidence that the fragment remained. It is not presented as a screenshot of a visible token.

### AUTH-BUG-02 — a queued legacy message missed the new verification rule

At 14:48:46 a new worker regression test failed: a message queued before activation by an allowed-domain but unverified account was sent afterwards. The scheduled worker checked activation/channel permission but not the new verified-company-email policy.

The worker now applies `employeeMayAuthenticate` before delivery. The queued item remains as failed rather than producing a message or deleting data. A positive test confirms a verified employee's queued message still sends exactly once. Both pass in the final 186-test backend run. The failure text and its rendered evidence image are retained under `reports/screenshots/bugs/employee-auth/`; this was local test data, not a production message.

### Test-authoring corrections and preventive checks

- The initial new test file used a Vitest `.sequential` API not present in this installed version. Ordinary ordered tests were used instead; no assertion was removed.
- The first employee browser probe looked for the legacy `Create account` button instead of the employee-mode `Send verification email` label. Corrected the selector and used the actual `Company email` field label. Its failure screenshot is retained under `20261204-142315`.
- The domain-policy review caught that Unicode case folding could normalize a Kelvin-sign domain before exact comparison. Domain ASCII validation now runs before case folding; regression cases verify rejection.
- A theme wait was initially not asserted. The final browser run explicitly verifies dark first paint before its dark accessibility audit.

## Live rollout blocker

**No real verification-email provider/sender has been confirmed. Employee mode has not been activated on the live site, and real admin/second-employee email verification has not been tested.** An unanswered setup prompt is not treated as confirmation that a Resend account or DNS permission exists.

See `EMPLOYEE_ACCESS.md` for the exact free sender/DNS setup and Render variables. The owner enters any restricted API key directly in Render. The agent must not ask for tokens, verification links, email passwords or connection strings in chat. The confirmed administrator opens the delivered link and chooses their password themselves.

Do not enable the live flag before the provider is ready, and do not silently bypass verification to make a demo login work. Keep `DATABASE_URL` and `JWT_SECRET` unchanged, and do not reset the database. Sender delivery to the actual administrator, the admin role, a second employee login and live messaging must be verified after the controlled rollout.

## Remaining limitations

- **NR-01 remains not reproduced**; no search-logic fix was invented.
- **Lint remains not configured.**
- This is email-ownership verification at enrollment, not MFA, SSO, employment-status synchronization or a security certification. Administrators must deactivate leavers and follow an approved account-recovery process.
- Provider free quotas and Render sleep apply. Mail delivery can be delayed/rejected; local tests are not a promise of inbox placement.
- Exact AI model identifier is not exposed in this session; work was performed by the Designer AI agent.
