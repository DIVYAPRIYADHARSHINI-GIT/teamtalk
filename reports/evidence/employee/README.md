# Employee authentication UI evidence

These images are from the passing **local** employee-authentication browser run
`20261204-145500` on 4 December 2026. They are not pictures of an activated production
employee workspace. The tests used a real built frontend/API/Postgres and an in-process
mail adapter, with zero real emails sent.

- `employee-sign-in.png`: company-email/password login with no shared demo buttons.
- `employee-verification-phone.png`: dark phone-width verification/password setup.

Both images were visually inspected. Inputs are empty; no password, verification token,
API key, signed file link or private employee record is visible. `company.test` and the
workspace name are reserved test fixtures. Production is configured separately for the
owner-approved domain. Original failure captures remain in the local ignored archive.
