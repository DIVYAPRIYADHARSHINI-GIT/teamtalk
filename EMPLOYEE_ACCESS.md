# Employee-only TeamTalk access

## Current rollout status

The employee-mode implementation is present and local regression checks pass; the update report records exact runs. **The live site has not been switched into employee mode.** Real email delivery and initial-administrator verification must be completed before claiming the change is live. The earlier deployment report describes the public demo at its verification date; it is not evidence of employee-mode activation.

The owner selected:

- Exact allowed company domain: **`softage.ai`**. Subdomains, suffix lookalikes, other domains and Unicode lookalikes are not accepted.
- A specific first-administrator work mailbox, confirmed privately in the task. Enter it directly in Render's `INITIAL_ADMIN_EMAIL`; it is not hard-coded in application source or published configuration.
- Each employee registers and verifies their own mailbox. The administrator does not assign a shared demo password.

## Employee journey

1. Open <https://teamtalk-iota.vercel.app> and choose **Create an account**.
2. Enter your name and company email. **No password is chosen at this point.** No chat account or session is issued merely because an address looks like a company email.
3. Open the verification link in your own inbox. It expires after **30 minutes**. Opening the page alone does not consume it or create a login.
4. Choose and confirm your own password on that page. The server verifies the single-use link, marks mailbox ownership verified, consumes outstanding links and revokes pre-verification sessions.
5. Choose **Sign in**, then use your verified work email/password. Only then can you read/send messages or use file sharing and WebSockets.

Resend responses are deliberately generic. An unknown, already verified or disabled account is not exposed by the response. Wrong-password/company/demo logins do not reveal a usable account. A valid but unverified legacy account is told it needs verification.

A mailbox owner chooses the password **after** receiving the link. This prevents someone from registering another person's email with an attacker-chosen password and waiting for the real owner to click a link.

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

## Configure free transactional email — owner actions

An email provider is necessary to prove mailbox ownership. The implementation uses Resend's HTTPS API directly, with no SDK or new npm dependency. The agent does not need your API key, verification code, mailbox password or database connection string in chat.

1. Open <https://resend.com/> and use an existing account, or create a **Free** account only after confirming that choice. Stop if it requires payment details or a paid plan.
2. Open **Domains → Add domain**. Use a sender domain/subdomain you own and are authorized to manage. Ask company IT for help if you do not control DNS. Do not modify unrelated corporate DNS records without authorization.
3. Add **only the DNS records Resend gives you** at that domain's DNS provider, then return to Resend and choose **Verify DNS records**. Wait until the sender is shown as verified. Do not invent SPF/DKIM values or replace existing mail-routing records.
4. A verified sender may use a separate domain you own; employee recipients still must be in the exact allowed company domain. The sender address is not proof that the recipient owns a mailbox—the verification link provides that proof.
5. Open **API Keys → Create API Key**. Use a sending-only key limited to the verified sender domain if offered. Copy it directly into **Render → TeamTalk API → Environment → Edit → `RESEND_API_KEY`**. Do not paste it into chat, source, a command, a screenshot or a report.
6. Set `EMAIL_FROM` to an actual address under that verified sender domain. Do not use a sandbox/demo sender for general employee delivery.
7. Leave employee mode off until the sender is verified and the new code is deployed. No application startup or agent test sends unsolicited real emails; real delivery begins when somebody requests registration/resend.

Resend's published Free allowance is **100/day and 3,000/month**. The app reserves at most **75 messages per rolling 24 hours** by default, with **60 seconds** between requests and **5 per recipient/hour**. These durable database limits survive a restart and help leave headroom, but do not track every other app using the same provider account. Normal API IP rate limits remain in place. Provider rejection, missing configuration or quota exhaustion never activates an account.

Official sources: <https://resend.com/pricing>, <https://resend.com/docs/knowledge-base/account-quotas-and-limits>, <https://resend.com/docs/knowledge-base/does-resend-require-production-approval>. Check current dashboard entitlements before activation; do not upgrade to bypass a free limit.

## Render rollout — do this in order

1. Publish the tested code, including migration `002_employee_email_verification.sql`, without enabling the live flag prematurely. The migration is additive and does not mark existing accounts verified.
2. In Render's **Environment → Edit**, set:

   | Setting | Value |
   | --- | --- |
   | `ALLOWED_EMAIL_DOMAINS` | `softage.ai` |
   | `INITIAL_ADMIN_EMAIL` | The actual work mailbox explicitly confirmed by the owner, entered privately |
   | `PUBLIC_APP_URL` | `https://teamtalk-iota.vercel.app` |
   | `EMAIL_PROVIDER` | `resend` |
   | `EMAIL_FROM` | Address under your provider-verified sender domain |
   | `RESEND_API_KEY` | Private restricted sending key; never shared with the agent |
   | `VERIFICATION_EMAILS_PER_DAY` | `75` |
   | `ALLOW_SIGNUP` | `true` |
   | `WORKSPACE_NAME` | `TeamTalk` (or your approved company workspace name) |
   | `EMPLOYEE_AUTH` | **`true` only once the provider and deployed code are ready** |

3. Leave `DATABASE_URL`, `JWT_SECRET`, the HTTPS/WSS frontend addresses and CORS origin settings unchanged. Do not create a replacement database or run a demo reset.
4. Choose **Save, rebuild, and deploy**, not Save only. Wait for Live and a healthy `/health` result.
5. Confirm the sign-in page says company email, public demo buttons are gone, and registration asks for name/email rather than a password before verification. The public config may show the allowed domains, but never the initial-admin address or mail-provider key.
6. The confirmed administrator registers through the site, opens the delivered link **themselves**, chooses their password, and signs in. Do not send the link, password or code to the agent.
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
```

The original browser suite continues to test the existing demo/local mode. The additional employee browser suite uses a separate real Postgres database and the actual built frontend/API, with verification messages captured **in process**, not sent externally. Production refuses `EMAIL_PROVIDER=test`; there is no HTTP endpoint to fetch test mail or verification tokens.

Verification tokens are generated with 256 bits of randomness, stored only as SHA-256 digests, and delivered as a URL fragment. The UI scrubs fragments, including same-tab repeated links; it does not persist them in local/session storage or echo them in errors. Only a successful POST with the chosen password consumes a link. Private test profiles, raw mail captures and failure screenshots are excluded from publication.

Local passing tests do not prove corporate email deliverability. **Live sender setup, delivery to the actual first administrator and verified two-employee acceptance remain required before this feature is called deployed.** NR-01 remains not reproduced; lint remains unconfigured. Neither was reclassified as fixed by this authentication work.
