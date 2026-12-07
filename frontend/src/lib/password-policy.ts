// Match the server's existing password policy; Unicode characters may be used in addition
// to the required ASCII letter/digit. Length is measured the same way on both sides.
export const PASSWORD_RULE = 'Use 8–128 characters, with an English letter (A–Z) and a number (0–9).';
export function acceptablePassword(value: string): boolean {
  return value.length >= 8 && value.length <= 128 && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}
