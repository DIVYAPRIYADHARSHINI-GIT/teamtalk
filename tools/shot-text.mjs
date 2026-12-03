// Renders a text file (for example saved test output) as a terminal-style PNG.
// Used to keep visual evidence of a bug at the moment it is found when there is no page to photograph yet.
//
// Usage: node tools/shot-text.mjs <input.txt> <output.png> [title]
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: node tools/shot-text.mjs <input.txt> <output.png> [title]');
  process.exit(2);
}

const title = rest.join(' ') || path.basename(input);
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// The time the output was captured is the time the file was written.
const captured = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(fs.statSync(input).mtime);

const lines = fs
  .readFileSync(input, 'utf8')
  .replace(/\x1b\[[0-9;]*m/g, '')
  .replace(/\s+$/, '')
  .split('\n');
const body = lines
  .map((line) => {
    const cls = /×|FAIL|Error|failed|error TS/.test(line) ? 'bad' : /✓|passed/.test(line) ? 'ok' : '';
    return `<div class="${cls}">${escapeHtml(line) || '&nbsp;'}</div>`;
  })
  .join('');

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; background: #0f172a; color: #cbd5e1; font: 13px/1.5 ui-monospace, Menlo, Consolas, monospace; }
  header { background: #1e293b; color: #f8fafc; padding: 10px 16px; font: 600 14px/1.4 -apple-system, system-ui, sans-serif; border-bottom: 1px solid #334155; }
  header small { display: block; font-weight: 400; color: #94a3b8; font-size: 12px; }
  main { padding: 12px 16px 16px; white-space: pre-wrap; word-break: break-word; }
  .bad { color: #fca5a5; } .ok { color: #86efac; }
</style></head><body><header>${escapeHtml(title)}<small>Captured ${captured} IST \u00b7 ${escapeHtml(path.basename(input))}</small></header><main>${body}</main></body></html>`;

fs.mkdirSync(path.dirname(output), { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--hide-scrollbars'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1180, height: 600, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: output, fullPage: true });
} finally {
  await browser.close();
}
console.log(`Saved ${output} (${lines.length} lines of ${path.basename(input)})`);
