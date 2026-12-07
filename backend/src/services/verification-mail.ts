// Transactional verification mail. Fixed provider endpoint; no SDK/dependency or paid feature.
// This module never logs a recipient, code, proof, token, link, API key or provider response body.
import { cfg } from '../context.ts';

export type VerificationMail = { to: string; name: string; link: string; expiresMinutes: number; requestId: string } & (
  | { method?: 'link'; code?: never }
  | { method: 'otp'; code: string }
);
let testSender: ((message: VerificationMail) => Promise<void>) | null = null;

/** In-process test adapter only. There is no route or environment URL that exposes captured mail. */
export function setVerificationTestSender(sender: ((message: VerificationMail) => Promise<void>) | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('The test mail adapter is available only inside tests.');
  testSender = sender;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Pure rendering, also used by offline tests; no transport or credentials are involved. */
export function verificationMailContent(message: VerificationMail, workspaceName: string, publicAppUrl: string): { text: string; html: string } {
  if (message.method === 'otp') {
    const page = new URL('/verify-email', publicAppUrl).href; // Public URL only, no code/proof in it.
    return {
      text: `Verify your work email for ${workspaceName}\n\nYour six-digit verification code is:\n${message.code}\n\nEnter it with your company email at ${page}\n\nThis code expires in ${message.expiresMinutes} minutes and allows at most 5 attempts. It can be exchanged once. After the code is accepted, choose your own password within 10 minutes, then explicitly sign in. Opening the page or checking the code alone does not activate an account.\n\nIf you did not request a TeamTalk account, ignore this email. Do not forward this email or share the code with anybody. No password or code is requested in chat.`,
      html: `<h1>Verify your work email</h1><p>Your six-digit verification code for ${escape(workspaceName)}:</p><p><strong>${escape(message.code)}</strong></p><p>Enter it with your company email on the <a href="${escape(page)}">TeamTalk verification page</a>.</p><p>The code expires in ${message.expiresMinutes} minutes and allows at most 5 attempts. It can be exchanged once. Then choose your own password within 10 minutes and explicitly sign in. Opening the page or checking the code alone does not activate an account.</p><p>If you did not request this, ignore this email. Do not forward this email or share the code. No password or code is requested in chat.</p>`,
    };
  }
  return {
    text: `Verify your work email for ${workspaceName}\n\nOpen this link to verify your mailbox and choose your own password:\n${message.link}\n\nThis link expires in ${message.expiresMinutes} minutes and can be used once. Opening the page alone does not activate an account: choose a password and submit the verification form.\n\nIf you did not request a TeamTalk account, ignore this email. Do not forward this link or share it with anybody. No password or code is requested in chat.`,
    html: `<h1>Verify your work email</h1><p>Confirm your mailbox for ${escape(workspaceName)} and choose your own password.</p><p><a href="${escape(message.link)}">Verify email and set password</a></p><p>The link expires in ${message.expiresMinutes} minutes and can be used once. Opening the page alone does not activate an account.</p><p>If you did not request this, ignore this email. Do not forward or share the link.</p>`,
  };
}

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
  const content = verificationMailContent(message, config.workspaceName, mail.publicAppUrl);
  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mail.resendApiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `teamtalk-verification/${message.requestId}` },
      body: JSON.stringify({ from: `TeamTalk <${mail.emailFrom}>`, to: [message.to], subject: 'Verify your TeamTalk work email', ...content }),
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
  } catch { throw new Error('Verification email delivery could not be confirmed.'); }
  // Do not print the provider body (it can include submitted fields). No automatic retry of an
  // uncertain send; another request remains subject to durable resend/quota controls.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error('Verification email delivery was refused by the provider.');
}
