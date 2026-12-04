# Live deployment evidence — 4 December 2026

These copies were visually reviewed before publication. They come from real headless Chrome sessions
against the deployed Vercel frontend and Render backend, not a local build or a mocked response.

**Privacy-redacted evidence, not layout screenshots:** the harness temporarily hides every unrelated
text/image and its container styling for the capture. Blank areas are intentional. Only known UI status
text, generated deployment-QA messages and the test image are visible. No names, passwords, tokens,
signed file URLs, private messages or workstation paths are published. Redaction does not change the
app's store, network responses, clocks, authentication or message-delivery behavior.

| File | Source run | Captured (IST) | Evidence |
| --- | --- | --- | --- |
| `live-messages-upload.png` | `20261204-110603-267fdfb0` | 11:06:51 | Generated two-way messages and uploaded image visible to browser B |
| `render-waking-message.png` | `20261204-113443-3444fecf` | 11:56:23 | Actual waking status observed after the full real 21-minute idle window |
| `post-wake-persistence.png` | `20261204-113443-3444fecf` | 11:57:04 | The original QA messages/image plus both post-wake messages |

The complete safe measurements are in `reports/live/<run>-warm.json` and `reports/live/<run>-sleep.json`.
The warm test passed 12/12; the final sleep test passed 16/16. The final idle interval ran from
11:35:17 to 11:56:17 IST with both browser processes closed, zero online identities at its start, and
zero own HTTP/WSS traffic. Browser sessions resumed without reauthentication; post-wake process uptime
was 11 seconds, versus 2,272 seconds before the idle interval. The file's original byte count and SHA-256
matched before and after wake. Screenshots illustrate those assertions; they do not replace them.

Original images and failed-run evidence remain in the local ignored screenshot archive. They were not
deleted or relabelled as successes. The earlier interrupted idle attempts are not claimed as passes.
