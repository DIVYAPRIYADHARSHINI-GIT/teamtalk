# Reviewed local Admin/Member UI evidence

These images were visually inspected in Designer and copied unchanged from the third accepted
**local** roles/audit browser run, `20261208-112736-30038b45`, on **8 December 2026 (IST)**.
They are not pictures of a newly deployed feature or real employee activity.

- `permissions-phone-dark.png`: fixed Admin/Member permission comparison and native scope disclosure.
- `audit-desktop-light.png`: real events created in the isolated fixture PostgreSQL database.
- `audit-phone-dark.png`: the same account-history view at phone width in dark mode.

All identities are synthetic fixture accounts. Input, code, message and editable areas were hidden
by the screenshot harness; no password, token, email code, message/file contents or real employee
record appears. The displayed role transitions are test actions, not changes to live accounts.

| Copy | SHA-256 |
| --- | --- |
| permissions-phone-dark.png | `30f940511d695a00c46fadba90d882941ca33b4a5dd0e12f5a86997d53e5a05a` |
| audit-desktop-light.png | `224b2f2bdc5b68584230bdf72cc8a754652817bd8ca5bd28f525c5c346b1f175` |
| audit-phone-dark.png | `7a8ca708311108982e43475889f5e46e6c8cf31f96fc83e9cb852f246c7b03ad` |

[Upgrade and limits](../../TeamTalk_Roles_Database_Security_Update.md) ·
[Three-pipeline acceptance](../../acceptance-20261208053937-f81df33d.json)

Original failure captures, profiles and test databases remain in ignored private fixture directories.
No screenshot or passing UI audit is a security/WCAG certification or permission to deploy.
