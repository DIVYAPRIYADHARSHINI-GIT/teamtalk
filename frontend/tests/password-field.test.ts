// Static markup checks only; interactive toggling is left to the parent browser test.
// Keep every password value empty so failures cannot print credentials.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PasswordField, type PasswordFieldProps } from '../src/components/PasswordField.tsx';

function renderField(props: Partial<PasswordFieldProps> = {}): string {
  return renderToStaticMarkup(createElement(PasswordField, { label: 'Password', value: '', onChange: () => {}, ...props }));
}

function openingTag(markup: string, name: string): string {
  const tag = markup.match(new RegExp(`<${name}\\b[^>]*>`))?.[0];
  if (!tag) throw new Error(`Missing ${name} tag`);
  return tag;
}

function attribute(tag: string, name: string): string | undefined {
  return tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'i'))?.[1];
}

describe('PasswordField static markup', () => {
  it('starts masked with a non-submitting, keyboard-focusable Show button', () => {
    const onChange = vi.fn();
    const markup = renderField({ onChange });
    const input = openingTag(markup, 'input');
    const button = openingTag(markup, 'button');
    const icon = openingTag(markup, 'svg');

    expect(attribute(input, 'type')).toBe('password');
    expect(attribute(input, 'value') === '').toBe(true);
    expect(attribute(input, 'aria-invalid')).toBe('false');
    expect(attribute(input, 'aria-describedby')).toBeUndefined();
    expect(attribute(button, 'type')).toBe('button');
    expect(attribute(button, 'aria-label')).toBe('Show Password');
    expect(attribute(button, 'aria-pressed')).toBe('false');
    expect(attribute(button, 'disabled')).toBeUndefined();
    expect(attribute(button, 'tabindex')).toBeUndefined();
    expect(attribute(icon, 'aria-hidden')).toBe('true');
    expect(attribute(icon, 'focusable')).toBe('false');
    expect(attribute(icon, 'class')).toContain('lucide-eye');
    expect(attribute(icon, 'class')).not.toContain('lucide-eye-off');
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(['Password', 'Current password', 'New password', 'Confirm password'])('keeps the %s label separate from the input and toggle', (label) => {
    const markup = renderField({ id: 'account-password', label });
    const labelMarkup = markup.match(/<label\b[^>]*>[\s\S]*?<\/label>/)?.[0] ?? '';
    const input = openingTag(markup, 'input');
    const button = openingTag(markup, 'button');

    expect(attribute(input, 'id')).toBe('account-password');
    expect(attribute(labelMarkup, 'for')).toBe('account-password');
    expect(labelMarkup).toContain(`>${label}</label>`);
    expect(labelMarkup).not.toMatch(/<(input|button)\b/);
    expect(markup).toMatch(/<\/label><div\b[^>]*><input\b[^>]*><button\b/);
    expect(attribute(button, 'aria-controls')).toBe('account-password');
    expect(attribute(button, 'aria-label')).toBe(`Show ${label}`);
    expect(attribute(button, 'title')).toBe(`Show ${label}`);
  });

  it('generates distinct input, label, toggle and hint associations for multiple fields', () => {
    const markup = renderToStaticMarkup(createElement('form', null,
      createElement(PasswordField, { label: 'New password', value: '', onChange: () => {}, hint: 'Choose a unique password.' }),
      createElement(PasswordField, { label: 'Confirm password', value: '', onChange: () => {}, hint: 'Enter it again.' }),
    ));
    const inputs = [...markup.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
    const labels = [...markup.matchAll(/<label\b[^>]*>/g)].map((match) => match[0]);
    const buttons = [...markup.matchAll(/<button\b[^>]*>/g)].map((match) => match[0]);
    const ids = inputs.map((input) => attribute(input, 'id'));

    expect(inputs).toHaveLength(2);
    expect(labels).toHaveLength(2);
    expect(buttons).toHaveLength(2);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    inputs.forEach((input, index) => {
      const id = ids[index];
      expect(attribute(labels[index] ?? '', 'for')).toBe(id);
      expect(attribute(buttons[index] ?? '', 'aria-controls')).toBe(id);
      expect(attribute(buttons[index] ?? '', 'aria-pressed')).toBe('false');
      expect(attribute(input, 'type')).toBe('password');
      expect(attribute(input, 'aria-describedby')).toBe(`${id}-hint`);
      expect(markup).toContain(`id="${id}-hint"`);
    });
  });

  it.each(['current-password', 'new-password'])('retains %s autocomplete and native input constraints', (autoComplete) => {
    const markup = renderField({ autoComplete, name: 'account-password', maxLength: 128, required: true });
    const input = openingTag(markup, 'input');
    const button = openingTag(markup, 'button');

    expect(attribute(input, 'autocomplete')).toBe(autoComplete);
    expect(attribute(input, 'name')).toBe('account-password');
    expect(attribute(input, 'maxlength')).toBe('128');
    expect(attribute(input, 'required')).toBe('');
    expect(attribute(input, 'disabled')).toBeUndefined();
    expect(attribute(button, 'name')).toBeUndefined();
    expect(attribute(button, 'formaction')).toBeUndefined();
  });

  it('disables both the input and the visibility button', () => {
    const markup = renderField({ disabled: true, autoComplete: 'new-password' });
    expect(attribute(openingTag(markup, 'input'), 'disabled')).toBe('');
    expect(attribute(openingTag(markup, 'button'), 'disabled')).toBe('');
  });

  it('associates the visible hint while retaining caller-provided descriptions', () => {
    const markup = renderField({ id: 'new-password', hint: 'Use a unique password.', 'aria-describedby': 'policy-note' });
    expect(attribute(openingTag(markup, 'input'), 'aria-describedby')).toBe('policy-note new-password-hint');
    expect(markup).toMatch(/<span id="new-password-hint"[^>]*>Use a unique password\.<\/span>/);
    expect(markup).not.toContain('role="alert"');
  });

  it('associates and announces errors instead of the hint, matching Field behavior', () => {
    const markup = renderField({
      id: 'confirm-password',
      label: 'Confirm password',
      hint: 'Enter it again.',
      error: 'Enter the same password again.',
      'aria-describedby': 'policy-note',
    });
    const input = openingTag(markup, 'input');
    expect(attribute(input, 'aria-invalid')).toBe('true');
    expect(attribute(input, 'aria-describedby')).toBe('policy-note confirm-password-error');
    expect(markup).toMatch(/<span id="confirm-password-error" role="alert"[^>]*>Enter the same password again\.<\/span>/);
    expect(markup).not.toContain('confirm-password-hint');
    expect(markup).not.toContain('Enter it again.');
  });

  it('retains an explicit invalid state without inventing an error description', () => {
    const markup = renderField({ 'aria-invalid': true, 'aria-describedby': 'external-error' });
    const input = openingTag(markup, 'input');
    expect(attribute(input, 'aria-invalid')).toBe('true');
    expect(attribute(input, 'aria-describedby')).toBe('external-error');
    expect(markup).not.toContain('role="alert"');
  });

  it('uses theme classes, reserves icon space and declares a 44px toggle target', () => {
    const markup = renderField({ className: 'extra-input-class' });
    const inputClasses = attribute(openingTag(markup, 'input'), 'class')?.split(' ');
    const buttonClasses = attribute(openingTag(markup, 'button'), 'class')?.split(' ');
    expect(inputClasses).toEqual(expect.arrayContaining(['field', 'min-h-12', 'min-w-0', 'pr-14', 'extra-input-class']));
    expect(buttonClasses).toEqual(expect.arrayContaining(['h-11', 'w-11', 'text-fg-soft', 'hover:bg-mute', 'hover:text-fg']));
  });
});
