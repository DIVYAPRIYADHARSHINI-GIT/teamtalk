# Reviewed local collaboration evidence

These four images were visually inspected in Designer, then copied without alteration from the
**third accepted local pipeline on 7 December 2026 (IST)**. They are not screenshots of the live site.

- `availability-menu.png`: the four saved availability choices, with their text labels.
- `offline-red.png`: an actual fixture disconnect produces a red Offline status, separate from availability.
- `synthetic-video-call.png`: two browsers connected using native WebRTC and synthetic Chrome devices.
  The green moving patterns are test video, not real cameras/people. The visible TURN warning remains.
- `otp-empty-code-mobile.png`: production OTP enrollment before a code is entered. The address is the
  reserved fixture `browser@company.test`; the code field is empty and there is no password/proof.

No credential, OTP, completion proof, verification fragment, signed file URL, SDP/ICE payload,
real employee record or physical camera/microphone content is visible. Collaboration form fields were
hidden by the capture harness; these images are not proof of filled-in form styling. Raw auth/failure
captures, browser profiles and test databases remain in ignored directories, not this evidence set.

## Sources

- Collaboration run: `8ebdfae317358114`, 43 of 43 checks.
- OTP production run: `20261207-135343`, 33 of 33 checks.
- [Full three-pipeline acceptance record](../../acceptance-20261207080424-e3a421f2.json).
- [Feature and rollout guide](../../../COLLABORATION.md).

| Copy | SHA-256 |
| --- | --- |
| availability-menu.png | `f7234784e4f1eda3ddb442756956acc28cea6479c2cc1f2259f90f3d8096261f` |
| offline-red.png | `35b3abec274c5a8a8c34b84e82d248276656def677947cdf5af4413829bcb0ff` |
| synthetic-video-call.png | `c8655f62015b6236be2fd42466a01f8d3daccced54a001b680075d463900b5f4` |
| otp-empty-code-mobile.png | `cc9f4df2fe0fec2e3663c129a656988804efd6d11d754342f4b55972c9ba1758` |

Local synthetic media and test mail do not establish internet/TURN connectivity, physical-device
compatibility, corporate email delivery or a production employee rollout.
