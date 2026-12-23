// Mirror the live Figma Sites build of https://jaycaz.com into site/.
// Loads the page in Chromium at several widths, scrolls through it, hovers
// every link, and saves every same-origin response verbatim (HTML, runtime JS,
// bundle JSON, fonts, videos, favicon). Images are also fetched for every
// srcset variant the runtime can request (`?w=1024` -> `<hash>.w1024.png`,
// see scripts/build.mjs) plus every asset listed in the bundle JSON.
// Usage: npm run mirror [-- --origin=https://jaycaz.com]
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const ORIGIN = (process.argv.find(a => a.startsWith('--origin=')) || '--origin=https://jaycaz.com').slice(9);
const OUT = path.resolve('site');
const WIDTHS = [1440, 1024, 768, 390, 1920, 1280, 600];
const host = new URL(ORIGIN).host;

const saved = new Map();      // local path -> bytes
const notMirrored = new Set();
const wanted = new Set();     // same-origin path+search to fetch directly

// `/a/b.png?w=1024&h=5` -> site/a/b.w1024h5.png ; `/` -> site/index.html
export function localPath(pathname, search) {
  let p = decodeURIComponent(pathname);
  if (p.endsWith('/')) p += 'index.html';
  const q = new URLSearchParams(search);
  if ([...q].length) {
    const infix = '.' + [...q].map(([k, v]) => k + v).join('');
    p = p.replace(/(\.[^./]*)?$/, m => infix + m);
  }
  return path.join(OUT, p);
}

async function writeOnce(pathname, search, getBuf) {
  const f = localPath(pathname, search);
  if (saved.has(f)) return;
  saved.set(f, -1);
  const buf = await getBuf();
  if (!buf) { saved.delete(f); return; }
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, buf);
  saved.set(f, buf.length);
}

async function fetchBuf(rel) {
  const r = await fetch(ORIGIN + rel);
  if (!r.ok) { notMirrored.add(`${r.status} ${rel}`); return null; }
  return Buffer.from(await r.arrayBuffer());
}

const browser = await chromium.launch();
for (const w of WIDTHS) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  page.on('request', req => {
    const u = new URL(req.url());
    if (u.host !== host || req.method() !== 'GET') { notMirrored.add(`${req.method()} ${u.origin}${u.pathname}`); return; }
    wanted.add(u.pathname + u.search);
  });
  await page.goto(ORIGIN + '/', { waitUntil: 'networkidle' });
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y < h; y += 400) { await page.mouse.wheel(0, 400); await page.waitForTimeout(120); }
  for (const a of await page.locator('a:visible').all()) await a.hover({ timeout: 2000 }).catch(() => {});
  await page.waitForLoadState('networkidle');
  const urls = await page.evaluate(() => [...document.querySelectorAll('img[srcset],source[srcset]')]
    .flatMap(e => e.srcset.split(',').map(s => s.trim().split(/\s+/)[0])));
  for (const s of urls) { const u = new URL(s, ORIGIN); if (u.host === host) wanted.add(u.pathname + u.search); }
  await ctx.close();
}
await browser.close();

// Everything the bundle references, even if no breakpoint requested it.
const idx = [...wanted].find(p => /^\/_json\/[^/]+\/_index\.json$/.test(p));
const bundle = JSON.parse((await fetchBuf(idx)).toString());
const html = (await fetchBuf('/')).toString();
const assetsVer = html.match(/assetsVersion: '([^']+)'/)[1];
const videosVer = html.match(/videosVersion: '([^']+)'/)[1];
for (const a of Object.values(bundle.assets)) {
  if (a.type === 'VIDEO_ASSET') wanted.add(`/_videos/${videosVer}/${a.url}`);
  else wanted.add(`/_assets/${assetsVer}/${a.url}`);
}
wanted.add('/favicon.ico');

for (const rel of [...wanted].sort()) {
  const u = new URL(rel, ORIGIN);
  await writeOnce(u.pathname, u.search, () => fetchBuf(rel));
}
console.log('saved', saved.size, 'files');
for (const [p, n] of [...saved].sort()) console.log(String(n).padStart(9), path.relative(OUT, p));
console.log('\nnot mirrored:');
for (const t of [...notMirrored].sort()) console.log('  ', t);
