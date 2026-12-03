// Photographs the first page of a PDF with the installed Chrome (its built-in PDF viewer).
// Used to keep visual evidence of what an exported PDF really looks like.
//
// Usage: node tools/shot-pdf.mjs <input.pdf> <output.png> [page]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [input, output, pageArg] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: node tools/shot-pdf.mjs <input.pdf> <output.png> [page]');
  process.exit(2);
}
const pageNumber = Number(pageArg ?? 1);

fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--hide-scrollbars'] });
try {
  const page = await browser.newPage();
  // A4 is 1 : 1.414, so this viewport shows exactly one page at fit-to-width.
  await page.setViewport({ width: 1000, height: 1414, deviceScaleFactor: 1 });
  await page.goto(`${pathToFileURL(path.resolve(input)).href}#toolbar=0&navpanes=0&view=FitH&page=${pageNumber}`, { waitUntil: 'load' });
  await new Promise((resolve) => setTimeout(resolve, 2500)); // the viewer draws the page after "load"
  await page.screenshot({ path: output });
} finally {
  await browser.close();
}
console.log(`Saved ${output} (page ${pageNumber} of ${path.basename(input)}, ${fs.statSync(output).size} bytes)`);
