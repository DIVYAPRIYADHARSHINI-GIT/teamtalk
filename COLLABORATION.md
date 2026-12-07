# TeamTalk — passwords, OTP, availability, calls and meetings

**Partial demo release guide · updated 7 December 2026 · Asia/Calcutta (IST). OTP remains OFF.**

TeamTalk is the React/TypeScript/Vite frontend with an Express/`ws` API and PostgreSQL. Work was performed in Designer by its AI agent; the exact underlying model identifier is not exposed. The owner approved a partial demo upgrade, not employee-mode activation. Actual deployment and live-check evidence are recorded in [BUILD_LOG](reports/BUILD_LOG.md); local test results alone are not proof of live publication.

## What changed

- **Password visibility:** labelled eye/show and crossed-eye/hide buttons on sign-in, account creation, verification and profile password fields. Fields start masked; toggling neither submits nor changes the value.
- **Numeric email verification (OFF in this partial release):** the optional future employee journey is name + exact company email → six-digit code → password and confirmation → explicit sign-in → chat. Requesting/checking a code creates no session. The approved future employee allowlist is exactly `softage.ai`; current demo access is not switched to that policy.
- **Availability:** Available, Away, Do not disturb and In a meeting are saved on the server and broadcast live. Connectivity is separate: a disconnected person is shown **Offline in red with text**, and a disconnected observer sees status unavailable rather than fabricated peer presence. DND suppresses notifications/ringing, not messages.
- **Native 1:1 browser calls:** voice/video in a direct conversation, ring, explicit accept/decline, microphone mute, camera toggle and hang-up. Audio-only acceptance of a video invitation is supported. No microphone/camera opens merely because an invitation arrives.
- **Two-person meetings:** schedule/edit/cancel, live invitation updates, authenticated `.ics` calendar download, and explicit join. Invitations appear in TeamTalk; no meeting email is sent. Join is available from 15 minutes before start through the scheduled end.

These are **browser audio/video calls, not telephone-number/PSTN calls**. Public channels and group DMs have no media-call/scheduling controls. There is no group media, recording, automatic scheduled capture, built-in live captioning or external meeting redirect.

## Using the controls after an approved rollout

1. Use your account menu to choose availability. Offline is derived from connection state, not a manually selected availability.
2. Open a 1:1 direct conversation. Use **Start voice call**, **Start video call**, or **Schedule a meeting** in its header. At phone width these are in **Calls and meetings**.
3. Allow browser microphone/camera permission only when you intend to start or accept. A recipient must accept explicitly; accepting audio-only does not capture their camera.
4. Use **Mute microphone**, **Turn camera off** and **Hang up**. Closing an incoming call declines it; closing an owned active call ends it. Local tracks stop immediately on cancellation, logout or teardown, including late permission/HTTP completions.
5. Open **Meetings** in the sidebar for invitations. Only the organizer edits/cancels. Cancelled history is retained. Calendar downloads use UTC instants; the editor displays the device's IANA time zone.

Authentication remains intentionally shared between same-origin browser tabs through `teamtalk.token`: signing out in one tab signs the others out. A separate in-memory document UUID controls media ownership; it does **not** create a second authentication model.

## OTP and account boundaries

See [EMPLOYEE_ACCESS.md](EMPLOYEE_ACCESS.md) for the controlled activation process.

- OTP: six ASCII digits, cryptographic randomness, 10-minute expiry, at most five failed attempts, challenge/email-bound HMAC at rest. Codes are not placed in URLs or browser storage.
- Code exchange issues a one-use 256-bit password-completion proof, hashed at rest, valid for another 10 minutes. It is not a chat session.
- The newest confirmed-sent OTP is authoritative. A pending/failed resend does not invalidate an earlier delivered code. Provider acceptance still does **not** prove inbox delivery.
- Durable send reservations: 60-second cooldown, five/address/hour, default 75/rolling 24 hours. Failed or uncertain delivery consumes reservation budget. One-use verification requests are not automatically replayed.
- Existing accounts/messages/files/memberships are preserved. Only the confirmed initial-admin mailbox can claim the initial role after proof. Historical unverified admin rows are not counted as eligible administrators.
- Role/status mutations recheck the actor under serialization; password resets and session insertion/revocation are atomic. A login using an obsolete hash cannot finish after a reset and create a valid new session.
- Committed revocations invalidate both cached and in-flight reads; cache hits enforce expiry. This remains a single-process cache: out-of-band/cross-instance changes can remain stale until its 15-second TTL, and already-authorized requests are not retroactively cancelled.
- Exact ASCII domain checks reject subdomains, suffix tricks and Unicode lookalikes. Email enrollment is not MFA, SSO or periodic employment verification.

## Calling configuration and limits

The credential-free template is [backend/.env.example](backend/.env.example).

| Setting | Meaning |
| --- | --- |
| `CALLS_ENABLED=true` | Enable 1:1 calls; not a promise that every network can connect |
| `CALL_STUN_URLS=stun:stun.cloudflare.com:3478` | Public STUN discovery; **not** a TURN relay |
| `CALL_MAX_SECONDS=3600` | Default one-hour call cap; supported configuration is bounded to four hours |
| `CALL_TURN_URLS` | Optional approved relay using coturn-style REST authentication; currently unconfigured |
| `CALL_TURN_SHARED_SECRET` | Private server-only secret; never source, chat, screenshots or public frontend configuration |

Configuration is refreshed before each peer connection. Derived TURN credentials last at least one hour or the maximum call duration plus ring/setup and five minutes of skew/refresh margin, whichever is longer (bounded to about 4h7m). This is a credential-generation policy, not tested relay allocation renewal or a provider entitlement.

The API/WS service carries signaling and durable call/meeting metadata. It does not persist/log SDP, ICE candidates or media. WebRTC media travels directly between browsers, or through a configured relay when necessary; participants/network services can observe networking information. Closing the API/restarting the free host ends outstanding calls honestly. Ring, connection and independent participant leases bound abandoned calls.

**No TURN service has been provisioned.** Same-machine tests with no STUN/TURN do not prove operation through restrictive office/mobile networks. Physical devices, other browsers, real phones, cross-machine/corporate networks and long-duration relay operation remain unverified. Do not obtain a paid relay, trial or card-required resource as a workaround.

## Validation and evidence

The original browser journey is retained. The employee compatibility check now actually reloads before asserting each message remains exactly once. New tests cover the requested UI, real local synthetic RTP/video playback, permission denial, capture cleanup, races, OTP recovery and a populated **pre-002** database migration.

Run the complete local acceptance series with:

```sh
node tools/acceptance.mjs
```

This runs three sequential full pipelines: syntax, typecheck, tools/backend/frontend tests, production build, original browser suite, link/OTP production journeys, collaboration media journey, and separate link/OTP development-StrictMode journeys. It hashes application/test/config sources before and throughout the series; a source change or failed stage stops it. Individual result JSONs and contemporaneous original-server logs are retained. Raw logs/profiles/mail-related captures remain in ignored private test directories. Existing test fixtures clean up their own scratch resources; this is not a production reset.

**Partial-release validation: 3 of 3 complete pipelines passed on 7 December 2026, 15:30:40–15:54:10 IST.**
This includes the additional default-off upload-purge safeguard. Each run passed backend363 of363,
frontend183 of183, tools5 of5, original browser255 of255, link54 of54 and OTP33 of33 in both React modes,
collaboration43 of43, syntax/type/build. [Exact refreshed record](reports/acceptance-20261207100040-8ab85ee8.json).
The146-file source fingerprint is `097d978962cb1691085047e26ae29d7361c1400eb48b318731cab8f53985d259`.
All three newer collaboration runs had zero server-warning counters; prior caveats remain historical.

**Earlier local checkpoint: 3 of 3 pipelines passed on 7 December 2026, 13:34:25–13:55:03 IST.**
All 36 process stages exited successfully. The source and saved-result hashes were verified again
after completion. See the [acceptance record](reports/acceptance-20261207080424-e3a421f2.json).

| Check, in every pipeline | Result |
| --- | --- |
| Tool tests | 5 of 5 |
| Backend tests | 355 of 355 |
| Frontend tests | 183 of 183 |
| Original browser journey | 255 of 255 |
| Employee-link journey, production / StrictMode | 54 of 54 / 54 of 54 |
| Numeric OTP journey, production / StrictMode | 33 of 33 / 33 of 33 |
| Native synthetic-media collaboration journey | 43 of 43 |
| Syntax / typecheck / production build | 18 scripts checked / passed / passed |

The 145-file application/test/config fingerprint is
`91e3826f586ab99d268dc8dbb99d6a0c7f8c4592a397284e782621b411df883b`.
This earlier snapshot was based on local commit `3bd9c1a`, not a newly published commit. The subsequent
upload safeguard changed the source, so the refreshed record above supersedes it for release. The deliberately
interrupted earlier series remains **0 of 3**, not a pass. Pre-freeze failures and contemporaneous
original-server logs remain retained. [Reviewed screenshots](reports/evidence/collaboration/README.md)
show the final local UI without credentials or physical-camera content.

**Non-fatal teardown warning caveat:** collaboration runs 1 and 3 each counted six server warnings
after fixture teardown began; run 2 counted zero. All runtime/cleanup assertions and process exits
passed, but the original messages were not retained. An unchanged-source diagnostic follow-up passed
43 of 43 with zero warnings, so it did not establish the older warnings' precise cause. These are
recorded as TEST-WARN-01, not hidden by a claim that all server output was warning-free.

Historical evidence files carry 4 December 2026 runner timestamps, while the later session metadata/current runs are 7 December 2026 IST. Those earlier dates are retained verbatim, not silently relabelled; their provenance discrepancy was not independently resolved. Older OTP/link builds inherited development React despite being described as production; current harnesses explicitly select and report the mode.

- [Bug history](reports/BUG_LOG.md) retains failures and classifications.
- **NR-01 remains OPEN / not reproduced.** Later search passes do not establish a fix.
- **Lint is not configured.** Type/syntax checks are not lint.
- The prerecorded-video caption rule is manually adjudicated only for verified live two-party MediaStreams; all actual violations remain fatal. Built-in live captions are absent. No full WCAG/security certification is claimed.

## Live URLs and release gates

| Purpose | Existing URL |
| --- | --- |
| Public demo frontend | <https://teamtalk-iota.vercel.app> |
| API | <https://teamtalk-api-xe2q.onrender.com> |
| WebSocket | `wss://teamtalk-api-xe2q.onrender.com/ws` |
| Source repository | <https://github.com/DIVYAPRIYADHARSHINI-GIT/teamtalk> |

At the earlier 13:55 local acceptance checkpoint, no update had been pushed/deployed and no real email
was sent. The owner subsequently approved the partial demo release with OTP/email off, and confirmed
Render Free/no-card, unchanged database/signing key, and a current free database recovery point. These
private-dashboard prerequisites are **owner-attested**, not independently inspected: Computer Use
was unavailable. Existing GitHub/Vercel sessions and public endpoint health were checked read-only.

The partial release adds `PURGE_UNUSED_UPLOADS=false` (default off) and disables reseeding in the
deployment template. Existing file bytes, including old unattached uploads, are kept by automatic
cleanup. Explicit user-initiated deletion is unchanged; retained unused uploads can consume quota.
The old acceptance fingerprint predates this safeguard, so the refreshed full series is recorded
separately. A main-branch push triggers both hosting deployments and includes the earlier auth
checkpoint's inactive schema/support code; it is not merely an icon/CSS update.

Live verification is limited to ordinary login/session cleanup, messages loading, WebSocket readiness,
status/meeting form views and configuration reads. No status is saved, meeting created, or call placed.
Actual call connection and meeting/status save operations must be reported **not tested live**.

The future **employee-only rollout**, not the approved partial demo, remains gated on:

1. An authorized free sender/provider and DNS setup are confirmed, and actual delivery works **before** employee-mode activation. The owner enters keys/code/password privately in provider/Render/app fields, never chat.
2. The workplace deployment has an eligible free hosting arrangement. **Vercel Hobby explicitly restricts use to personal/non-commercial projects**; it cannot simply be assumed suitable for employee production. No alternative hosting workflow has been silently substituted.
3. The owner approves exact publication candidates, the controlled rollout and real two-employee acceptance. TURN and physical/network validation limits must remain visible.

Official free-plan documentation checked on 7 December 2026 (private dashboards/entitlements were not inspected):

- [Vercel Hobby](https://vercel.com/docs/plans/hobby): personal/non-commercial restriction.
- [Render Free](https://render.com/docs/free): web-service idle spin-down after 15 minutes; 750 free instance-hours/workspace/month; no wake-latency guarantee. Sleeping services delay scheduled delivery; no idle keepalive workaround is used.
- [Neon plans](https://neon.com/docs/introduction/plans) and [Free-plan FAQ](https://neon.com/faqs/free-plan-limits-and-quotas): published 1 GB Postgres storage/project (20 GB total), 100 CU-hours/project/month, 100 projects, five-minute scale-to-zero. Check actual account limits before activation.
- [Resend quotas](https://resend.com/docs/knowledge-base/account-quotas-and-limits): published 100/day and 3,000/month for Free. General employee delivery needs an authorized verified sender domain; sandbox recipients are not a rollout solution. No-card eligibility must be confirmed at the account gate—do not add payment details.

The app's 5 MB/file and 250 MB original-file budget does not include every database/index/thumbnail overhead. Free quotas can change. The current public demo is unsuitable for confidential employee data.
