// Client-side hints only. The server remains authoritative for allowed company mailboxes.
export function companyEmailProblem(email: string, allowedDomains?: string[]): string | null {
  const address = email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return 'Enter a valid company email address.';
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (allowedDomains?.length && !allowedDomains.some((allowed) => allowed.toLowerCase() === domain)) {
    return `Use your company email at ${allowedDomains.join(', ')}. Subdomains are not accepted.`;
  }
  return null;
}

export function companyEmailHint(allowedDomains?: string[]): string {
  return allowedDomains?.length
    ? `Company email only: ${allowedDomains.map((domain) => `@${domain}`).join(', ')}. Subdomains are not accepted.`
    : 'Use the company email address you registered with.';
}
