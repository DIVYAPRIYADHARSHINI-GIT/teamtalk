// Pure company-email policy. Exact ASCII DNS domains only: no wildcard/subdomain matching.
export function parseCompanyDomains(value: string): string[] {
  const raw = value.split(',').map((s) => s.trim()).filter(Boolean);
  if (raw.some((domain) => !/^[\x21-\x7e]+$/.test(domain))) throw new Error('Company domains must be ASCII DNS names.');
  const domains = [...new Set(raw.map((s) => s.toLowerCase()))];
  const valid = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (domains.some((domain) => !valid.test(domain))) throw new Error('ALLOWED_EMAIL_DOMAINS must contain exact DNS domains, without @, wildcard, path or port.');
  return domains;
}

export function isCompanyEmail(email: string, domains: readonly string[]): boolean {
  const rawDomain = email.trim().split('@')[1] ?? '';
  if (!/^[\x21-\x7e]+$/.test(rawDomain)) return false;
  const normalized = email.trim().toLowerCase();
  const parts = normalized.split('@');
  return parts.length === 2 && Boolean(parts[0]) && !/[\s\x00-\x1f\x7f]/.test(normalized) && domains.includes(parts[1] ?? '');
}

export function employeeMayAuthenticate(user: { email: string; is_demo: boolean; email_verified_at: Date | null }, domains: readonly string[]): boolean {
  return !user.is_demo && user.email_verified_at !== null && isCompanyEmail(user.email, domains);
}
