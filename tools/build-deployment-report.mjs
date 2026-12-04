// Render the authored deployment report locally; no external site is fetched, including during
// a real Render idle test. Uses only the project's existing marked/puppeteer-core dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import puppeteer from 'puppeteer-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const reports = path.resolve(root, 'reports');
const input = path.resolve(root, process.argv[2] ?? 'reports/TeamTalk_Deployment_Report.md');
const output = path.resolve(root, process.argv[3] ?? 'reports/TeamTalk_Deployment_Report.pdf');
if (!input.startsWith(`${reports}${path.sep}`) || !input.endsWith('.md') || !output.startsWith(`${reports}${path.sep}`) || !output.endsWith('.pdf')) {
  throw new Error('Report input/output must be Markdown/PDF paths inside reports/.');
}
const source = fs.readFileSync(input, 'utf8').replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (whole, alt, reference) => {
  const image = path.resolve(path.dirname(input), reference);
  if (!image.startsWith(`${reports}${path.sep}`) || !/\.(png|jpe?g|webp)$/i.test(image)) throw new Error('Only local report images may be embedded.');
  const mime = image.endsWith('.png') ? 'image/png' : image.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
  return `![${alt}](data:${mime};base64,${fs.readFileSync(image).toString('base64')})`;
});
const body = await marked.parse(source, { gfm: true });
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>TeamTalk Deployment Report</title><style>
* { box-sizing: border-box; }
body { margin: 0; color: #172033; font: 10pt/1.4 Arial, sans-serif; }
th:first-child, td:first-child { width: 26%; min-width: 95px; }
p { orphans: 3; widows: 3; }
header { display: flex; align-items: center; gap: 11px; padding-bottom: 12px; border-bottom: 3px solid #5145cd; margin-bottom: 18px; }
header b { display: inline-block; padding: 9px; background: #5145cd; color: white; border-radius: 7px; font: bold 13pt Arial; }
header span { font-size: 10pt; color: #4b5563; }
h1 { font-size: 22pt; line-height: 1.15; margin: 0 0 12px; color: #25204f; }
h2 { font-size: 13pt; margin: 20px 0 8px; color: #373079; break-after: avoid; }
h3 { font-size: 11pt; margin: 14px 0 6px; break-after: avoid; }
p, ul, ol { margin: 7px 0; }
li { margin: 3px 0; }
a { color: #3730a3; text-decoration: none; overflow-wrap: anywhere; }
code { font: 9pt/1.35 Menlo, Consolas, monospace; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; background: #f4f4fa; padding: 10px; border: 1px solid #d9dbe7; }
table { width: 100%; border-collapse: collapse; margin: 9px 0; font-size: 9.2pt; table-layout: auto; }
th { background: #f0effa; color: #30285a; text-align: left; }
th, td { padding: 6px 8px; border: 1px solid #d8dbe5; vertical-align: top; overflow-wrap: anywhere; }
tr { break-inside: avoid; } thead { display: table-header-group; }
table:last-of-type { break-inside: avoid; }
h2 + p { break-after: avoid; }
blockquote { margin: 12px 0; padding: 9px 12px; background: #fff9e9; border-left: 4px solid #a56a00; }
blockquote p { margin: 0; }
img { display: block; max-width: 100%; max-height: 260px; object-fit: contain; margin: 9px auto; break-inside: avoid; }
hr { border: 0; border-top: 1px solid #d8dbe5; margin: 16px 0; }
</style></head><body><header><b>TT</b><span><strong>TEAMTALK</strong><br>Deployment and verification record</span></header>${body}</body></html>`;
const profile = path.join(root, '.tmp', `report-browser-${randomBytes(5).toString('hex')}`);
fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, userDataDir: profile,
  args: ['--disable-background-networking', '--disable-extensions', '--no-first-run', '--no-default-browser-check'] });
try {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (request) => { void (request.url().startsWith('data:') || request.url() === 'about:blank' ? request.continue() : request.abort()); });
  await page.setContent(html, { waitUntil: 'load', timeout: 15_000 });
  await page.emulateMediaType('print');
  await page.pdf({ path: output, format: 'A4', printBackground: true, margin: { top: '17mm', bottom: '18mm', left: '14mm', right: '14mm' }, displayHeaderFooter: true,
    headerTemplate: '<div></div>', footerTemplate: '<div style="font:9px Arial;color:#667085;width:100%;text-align:center;">TeamTalk deployment report · <span class="pageNumber"></span> / <span class="totalPages"></span></div>', timeout: 30_000 });
} finally { await browser.close(); }
console.log(`Saved ${path.relative(root, output)} (local rendering only; no external requests).`);
