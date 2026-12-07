# Employee-only TeamTalk access

## Current rollout status

The employee-mode implementation is present and local regression checks pass; the update report records exact runs. **The live site has not been switched into employee mode.** Real email delivery and initial-administrator verification must be completed before claiming the change is live. The earlier deployment report describes the public demo at its verification date; it is not evidence of employee-mode activation.

**Local validation completed 7 December 2026 at 13:55 IST: 3 of 3 consecutive complete pipelines passed.**
The [acceptance record](reports/acceptance-20261207080424-e3a421f2.json) preserves the frozen-source hash
and every stage. Real mail delivery, eligible free hosting and controlled rollout approval remain gates.

The owner selected:

- Exact allowed company domain: **`softage.ai`**. Subdomains, suffix lookalikes, other domains and Unicode lookalikes are not accepted.
- A specific first-administrator work mailbox, confirmed privately in the task. Enter it directly in Render's `INITIAL_ADMIN_EMAIL`; it is not hard-coded in application source or published configuration.
- Each employee registers and verifies their own mailbox. The administrator does not assign a shared demo password.
- The latest selected verification method is a **six-digit numeric email OTP**, not a link. Link mode remains an explicitly selectable compatibility path, not the requested rollout.

## Employee journey — after approved activation, not on the current public demo

1. Open <https://teamtalk-iota.vercel.app> and choose **Create an account**.
2. Enter your name and company email. **No password is chosen at this point.** No chat account or session is issued merely because an address looks like a company email.
3. Enter the **six-digit code** from your company inbox. It expires after **10 minutes** and allows at most **five failed attempts**. Preserve any leading zero. A code is not a login token.
4. After the code is accepted, choose and confirm your password within the following **10 minutes**. The server consumes the single-use completion proof, verifies the mailbox, invalidates outstanding challenges and revokes pre-verification sessions. No account/session is activated just by requesting or checking a code.
5. Choose **Sign in**, then use your verified work email/password. Only then can you read/send messages or use file sharing and WebSockets.

Resend responses are deliberately generic. An unknown, already verified or disabled account is not exposed by the response. Wrong-password/company/demo logins do not reveal a usable account. A valid but unverified legacy account is told it needs verification.

A mailbox owner chooses the password **after** proving the emailed code. This prevents someone from registering another person's email with an attacker-chosen password and waiting for the real owner to verify it.

## Server-enforced boundary

- `EMPLOYEE_AUTH=true` overrides `DEMO_MODE` and `SEED_DEMO` to false. Shared demo login buttons/credentials are not offered, and their old sessions cannot authenticate.
- REST routes, WebSocket authentication and signed file downloads all enforce the same verified-company-account rule. Hiding a button is not the security boundary.
- Scheduled-message delivery applies the same employee rule at send time, including messages queued before the mode was enabled. An unverified account's item is retained as failed rather than sent.
- On activation, demo accounts and accounts outside the allowed domain are deactivated, and invalid/unverified sessions are revoked. **Messages, files, user rows and memberships are preserved**, not wiped.
- Existing allowed-domain accounts are not silently considered verified. Their real mailbox owner must verify and choose a password; old unverified roles are not trusted.
- New verified people are members. Only the confirmed `INITIAL_ADMIN_EMAIL` can claim the initial admin role, once, after actual mailbox verification. It does not depend on being the first signup.
- Admins can manage verified employees, roles, deactivation and password resets. Direct admin-created temporary-password accounts are disabled in employee mode; they cannot bypass mailbox proof. A disabled account is not reactivated by a signup or old verification link.
- The `employee_auth_policy` database marker prevents a later omitted/false deployment flag from silently reopening the same employee database as a public demo. **Do not disable employee mode as a troubleshooting shortcut.**
- A password reset is not email verification. Email verification establishes ownership at enrollment; it is not MFA, periodic employment checking or SSO. Deactivate departed employees promptly.
- Verification-send/completion requests are not automatically replayed after a provider/server error. A failed mail send is shown as a failure, never converted into a misleading "check email" state by a retry/cooldown response.
- Account mutations recheck the current actor/session under a shared lock, and only eligible active administrators count toward the last-admin safeguard. Password changes/resets and session creation/revocation serialize on the same user row. Existing stale authorization or an old hash cannot win a race against a completed reset.

## Configure free transactional email — owner actions

An email provider is necessary to prove mailbox ownership. The implementation uses Resend's HTTPS API directly, with no SDK or new npm dependency. The agent does not need your API key, verification code, mailbox password or database connection string in chat.

1. Open <https://resend.com/> and use an existing account, or create a **Free** account only after confirming that choice. Stop if it requires payment details or a paid plan.
2. Open **Domains → Add domain**. Use a sender domain/subdomain you own and are authorized to manage. Ask company IT for help if you do not control DNS. Do not modify unrelated corporate DNS records without authorization.
3. Add **only the DNS records Resend gives you** at that domain's DNS provider, then return to Resend and choose **Verify DNS records**. Wait until the sender is shown as verified. Do not invent SPF/DKIM values or replace existing mail-routing records.
4. A verified sender may use a separate domain you own; employee recipients still must be in the exact allowed company domain. The sender address is not proof that the recipient owns a mailbox—the emailed code provides that proof.
5. Open **API Keys → Create API Key**. Use a sending-only key limited to the verified sender domain if offered. Copy it directly into **Render → TeamTalk API → Environment → Edit → `RESEND_API_KEY`**. Do not paste it into chat, source, a command, a screenshot or a report.
6. Set `EMAIL_FROM` to an actual address under that verified sender domain. Do not use a sandbox/demo sender for general employee delivery.
7. **While live employee mode is still off**, the owner/authorized IT operator must use the provider's test-send workflow to an approved work mailbox and confirm actual receipt and sender health. Provider acceptance alone is not inbox proof. This is a sender-delivery precheck, not TeamTalk OTP end-to-end acceptance; no agent test sends an unsolicited real email.
8. Keep the live flag off until that precheck, the code acceptance series and free-hosting eligibility are resolved. Actual TeamTalk OTP acceptance follows controlled activation when the administrator requests registration themselves.

Resend's published Free allowance is **100/day and 3,000/month**. The app reserves at most **75 messages per rolling 24 hours** by default, with **60 seconds** between requests and **5 per recipient/hour**. These durable database limits survive a restart and help leave headroom, but do not track every other app using the same provider account. Normal API IP rate limits remain in place. Provider rejection, missing configuration or quota exhaustion never activates an account.

Official sources: <https://resend.com/pricing>, <https://resend.com/docs/knowledge-base/account-quotas-and-limits>, <https://resend.com/docs/knowledge-base/does-resend-require-production-approval>. Check current dashboard entitlements before activation; do not upgrade to bypass a free limit.

## Render rollout — do this in order

**Stop before step 1 while the gates are unresolved.** Vercel Hobby permits personal/non-commercial use,
so the current public-demo hosting cannot simply be treated as eligible workplace production. An
authorized free arrangement is required; no card, paid upgrade or alternative host is approved by
these instructions. See [COLLABORATION.md](COLLABORATION.md). The table below retains the existing demo
origin; any frontend-origin/CORS migration needs separate approval and matching configuration.

1. Publish the tested code, including additive migrations 002–005, without enabling the live flag prematurely. Existing accounts are not silently marked verified and data is not wiped.
2. In Render's **Environment → Edit**, set:

   | Setting | Value |
   | --- | --- |
   | `ALLOWED_EMAIL_DOMAINS` | `softage.ai` |
   | `INITIAL_ADMIN_EMAIL` | The actual work mailbox explicitly confirmed by the owner, entered privately |
   | `PUBLIC_APP_URL` | `https://teamtalk-iota.vercel.app` |
   | `EMAIL_PROVIDER` | `resend` |
   | `EMAIL_VERIFICATION_METHOD` | `otp` |
   | `EMAIL_FROM` | Address under your provider-verified sender domain |
   | `RESEND_API_KEY` | Private restricted sending key; never shared with the agent |
   | `VERIFICATION_EMAILS_PER_DAY` | `75` |
   | `ALLOW_SIGNUP` | `true` |
   | `WORKSPACE_NAME` | `TeamTalk` (or your approved company workspace name) |
   | `EMPLOYEE_AUTH` | **`true` only after confirmed delivery, tested code, eligible free hosting and rollout approval** |

3. Leave `DATABASE_URL` and `JWT_SECRET` unchanged. Keep HTTPS/WSS/CORS settings unchanged unless an explicitly approved frontend-origin migration requires matching updates. Do not create a replacement database or run a demo reset.
4. Choose **Save, rebuild, and deploy**, not Save only. Wait for Live and a healthy `/health` result.
5. Confirm the sign-in page says company email, public demo buttons are gone, and registration asks for name/email rather than a password before verification. The public config may show the allowed domains, but never the initial-admin address or mail-provider key.
6. The confirmed administrator registers, enters the delivered code **themselves**, chooses their password, and signs in. Do not send the code, completion proof, password or API key to the agent.
7. Verify Admin panel access for that mailbox. Register a second genuine employee the same way; verify the employee has member permissions, not admin permissions, and test two-browser messaging/upload/reconnect.
8. Retest that old demo accounts/tokens and unverified/non-company users cannot read channels, send messages, open WebSockets or download files. Keep test data clearly labelled. Do not remove historical data without separate approval.

Missing required sender/domain/admin settings fail startup rather than silently disable employee protection. Once the database marker is set, a mistaken `EMPLOYEE_AUTH=false` also fails startup. Correct the environment; do not delete the marker or switch back to public demo mode. Backups and any destructive recovery require an explicit approved procedure.

## Local testing and evidence

```sh
npm run typecheck
npm test
npm run build
node e2e/run.mjs --quiet
node e2e/employee.mjs
node e2e/otp.mjs
node e2e/collaboration.mjs
# Complete three frozen-source pipelines, including production and development-StrictMode auth:
node tools/acceptance.mjs
```

The original browser suite continues to test the existing demo/local mode. The additional employee browser suite uses a separate real Postgres database and the actual built frontend/API, with verification messages captured **in process**, not sent externally. Production refuses `EMAIL_PROVIDER=test`; there is no HTTP endpoint to fetch test mail or verification tokens.

OTP codes use cryptographic randomness and a challenge-bound HMAC, not an easily brute-forced plain SHA hash of six digits. Attempts, cooldowns and delivery reservations are durable. The latest successfully sent code is authoritative; a failed resend does not invalidate the prior delivered code. Successful code exchange produces a 256-bit completion proof, with only its hash stored. Code/proof/password stay in memory, not URL or browser storage, and are not echoed in errors. Legacy `link` mode uses the previously tested fragment flow and remains separately covered. Private profiles, raw test mail and failure screenshots are excluded from publication.

Local passing tests do not prove corporate email deliverability. **Live sender setup, delivery to the actual first administrator and verified two-employee acceptance remain required before this feature is called deployed.** NR-01 remains not reproduced; lint remains unconfigured. Neither was reclassified as fixed by this authentication work.
