// Transactional verification mail. Fixed provider endpoint; no SDK/dependency or paid feature.
// This module never logs a recipient, token, link, API key or provider response body.
import { cfg } from '../context.ts';

export type VerificationMail = { to: string; name: string; link: string; expiresMinutes: number; requestId: string };
let testSender: ((message: VerificationMail) => Promise<void>) | null = null;

/** In-process test adapter only. There is no route or environment URL that exposes captured mail. */
export function setVerificationTestSender(sender: ((message: VerificationMail) => Promise<void>) | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('The test mail adapter is available only inside tests.');
  testSender = sender;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

export async function sendVerificationMail(message: VerificationMail): Promise<void> {
  const config = cfg();
  const mail = config.employeeAuth;
  if (!mail.enabled) throw new Error('Employee verification mail is not enabled.');
  if (mail.emailProvider === 'test') {
    if (config.env !== 'test' || process.env.NODE_ENV !== 'test' || !testSender) throw new Error('Test mail transport is unavailable.');
    await testSender({ ...message });
    return;
  }
  if (mail.emailProvider !== 'resend' || !mail.resendApiKey || !mail.emailFrom) throw new Error('Email delivery is not configured.');
  const text = `Verify your work email for ${config.workspaceName}\n\nOpen this link to verify your mailbox and choose your own password:\n${message.link}\n\nThis link expires in ${message.expiresMinutes} minutes and can be used once. Opening the page alone does not activate an account: choose a password and submit the verification form.\n\nIf you did not request a TeamTalk account, ignore this email. Do not forward this link or share it with anybody. No password or code is requested in chat.`;
  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mail.resendApiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `teamtalk-verification/${message.requestId}` },
      body: JSON.stringify({ from: `TeamTalk <${mail.emailFrom}>`, to: [message.to], subject: 'Verify your TeamTalk work email', text,
        html: `<h1>Verify your work email</h1><p>Confirm your mailbox for ${escape(config.workspaceName)} and choose your own password.</p><p><a href="${escape(message.link)}">Verify email and set password</a></p><p>The link expires in ${message.expiresMinutes} minutes and can be used once. Opening the page alone does not activate an account.</p><p>If you did not request this, ignore this email. Do not forward or share the link.</p>` }),
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
  } catch { throw new Error('Verification email delivery could not be confirmed.'); }
  // Do not print the provider body (it can echo submitted fields). No automatic retry of an
  // uncertain send; the caller can request another link, subject to durable resend/quota controls.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error('Verification email delivery was refused by the provider.');
}
