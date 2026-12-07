# Employee authentication UI evidence

These images are from the passing **local** employee-authentication browser run
`20261204-145500`, whose runner labels it 4 December 2026. Later session metadata/current work is 7 December;
the earlier provenance discrepancy is retained rather than silently relabelled. They are not pictures of an activated production
employee workspace. The tests used a real built frontend/API/Postgres and an in-process
mail adapter, with zero real emails sent.

These are **historical link-mode** screens, not the selected numeric OTP journey. The old harness
inherited `NODE_ENV=test` and bundled development React despite calling the build production. Current
production and development-StrictMode runs are explicit and separate; see the
[collaboration guide](../../../COLLABORATION.md) and the newer run JSONs. No new screenshots have
replaced this older evidence.

- `employee-sign-in.png`: company-email/password login with no shared demo buttons.
- `employee-verification-phone.png`: dark phone-width verification/password setup.

Both images were visually inspected. Inputs are empty; no password, verification token,
API key, signed file link or private employee record is visible. `company.test` and the
workspace name are reserved test fixtures. Production is configured separately for the
owner-approved domain. Original failure captures remain in the local ignored archive.
