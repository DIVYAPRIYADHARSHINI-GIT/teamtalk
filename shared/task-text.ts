// Task-form and API text contract. Limits count normalized Unicode code points, not UTF-16 units.
// Rendering is still ordinary escaped text; this normalizer does not authorize access or parse HTML.
export function normalizeTaskText(value: string, multiline = false): string {
  let text = value.normalize('NFC').replace(/\r\n?/g, '\n');
  // Keep newlines/tabs only in multiline text; remove layout-hiding controls and direction overrides.
  // eslint-disable-next-line no-control-regex
  text = multiline ? text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') : text.replace(/[\u0000-\u001F\u007F]/g, ' ');
  text = text.replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  return (multiline ? text : text.replace(/\s+/g, ' ')).trim();
}

export const taskTextLength = (value: string, multiline = false): number => [...normalizeTaskText(value, multiline)].length;
