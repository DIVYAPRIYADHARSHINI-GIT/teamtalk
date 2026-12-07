import { describe, expect, it } from 'vitest';
import { acceptablePassword, PASSWORD_RULE } from '../src/lib/password-policy.ts';
import { passwordProblem } from '../../backend/src/auth/password.ts';

describe('all password-creation forms use the server policy', () => {
  // Public test strings only; no account is created and no password is hashed/logged here.
  const samples = ['', 'short1', 'abcdefgh', '12345678', 'Example123', 'தமிழ்மொழி1', 'தமிழ்மொழிA1', 'ééééééé1', 'ＡＡＡＡＡＡＡ1', 'Example１２３', 'a1' + 'x'.repeat(126), 'a1' + 'x'.repeat(127)];
  it.each(samples.map((value, index) => ({ value, index })))('matches backend acceptance for public policy fixture $index', ({ value }) => {
    expect(acceptablePassword(value)).toBe(passwordProblem(value) === null);
  });
  it('states which letter and digit characters are required', () => {
    expect(PASSWORD_RULE.includes('A–Z') && PASSWORD_RULE.includes('0–9')).toBe(true);
  });
});
