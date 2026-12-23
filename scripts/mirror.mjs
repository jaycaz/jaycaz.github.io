// Mirror the live Figma Sites build of https://jaycaz.com into site/.
// Loads the page in Chromium at several widths, scrolls through it, hovers
// every link, and saves every same-origin response verbatim (HTML, runtime JS,
// bundle JSON, fonts, videos, favicon) plus every image variant the runtime
// can request and every asset listed in the bundle JSON.
//
// Images: Figma's CDN negotiates on the Accept header (Chromium gets AVIF for
// resized `?w=` variants and WebP for originals; `*/*` gets PNG) and resizes
// per query string. GitHub Pages can do neither, so each variant is saved
// under its own name with the extension of the format a browser receives:
//   /_assets/v11/<h>.png?w=1024  ->  site/_assets/v11/<h>.w1024.avif
//   /_assets/v11/<h>.png         ->  site/_assets/v11/<h>.webp
// and the original PNG is kept at its own path as a fallback. site/_mirror.json
// records URL -> file so scripts/build.mjs can point the HTML and runtime at
// the right files.
// Usage: npm run mirror [-- --origin=https://jaycaz.com]
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const ORIGIN = (process.argv.find(a => a.startsWith('--origin=')) || '--origin=https://jaycaz.com').slice(9);
const OUT = path.resolve('site');
const WIDTHS = [1440, 1024, 768, 390, 1920, 1280, 600];
const DPRS = [1, 2, 3];
const host = new URL(ORIGIN).host;
// Chromium's <img> Accept header (what the live CDN negotiates on)
const IMG_ACCEPT = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
const EXT = { 'image/avif': '.avif', 'image/webp': '.webp', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/svg+xml': '.svg' };

const saved = new Map();      // local file -> bytes
const manifest = {};          // "/_assets/..png?w=512" -> { file: "/_assets/...w512.avif", type }
const notMirrored = new Set();
const wanted = new Set();     // same-origin path+search to fetch directly

// `/a/b.png?w=1024&h=5` + ext -> /a/b.w1024h5<ext> ; `/` -> /index.html
function localRel(pathname, search, ext) {
  let p = decodeURIComponent(pathname);
  if (p.endsWith('/')) p += 'index.html';
  const q = [...new URLSearchParams(search)];
  const infix = q.length ? '.' + q.map(([k, v]) => k + v).join('') : '';
  return p.replace(/(\.[^./]*)?$/, m => infix + (ext ?? m));
}

async function fetchTo(rel, { accept, ext } = {}) {
  const u = new URL(rel, ORIGIN);
  const r = await fetch(u, accept ? { headers: { accept } } : {});
  if (!r.ok) { notMirrored.add(`${r.status} ${rel}`); return null; }
  const type = (r.headers.get('content-type') || '').split(';')[0];
  const buf = Buffer.from(await r.arrayBuffer());
  const file = localRel(u.pathname, u.search, ext === 'negotiated' ? (EXT[type] || null) : undefined);
  const f = path.join(OUT, file);
  if (!saved.has(f)) {
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, buf);
    saved.set(f, buf.length);
  }
  return { file, type, buf };
}

const browser = await chromium.launch();
for (const dpr of DPRS) for (const w of WIDTHS) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: dpr, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  page.on('request', req => {
    const u = new URL(req.url());
    if (u.host !== host || req.method() !== 'GET') { notMirrored.add(`${req.method()} ${u.origin}${u.pathname}`); return; }
    wanted.add(u.pathname + u.search);
  });
  await page.goto(ORIGIN + '/', { waitUntil: 'networkidle' });
  if (dpr === 1) {
    const h = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < h; y += 400) { await page.mouse.wheel(0, 400); await page.waitForTimeout(120); }
    for (const a of await page.locator('a:visible').all()) await a.hover({ timeout: 2000 }).catch(() => {});
    await page.waitForLoadState('networkidle');
  }
  const urls = await page.evaluate(() => [...document.querySelectorAll('img[srcset],source[srcset]')]
    .flatMap(e => e.srcset.split(',').map(s => s.trim().split(/\s+/)[0])));
  for (const s of urls) { const u = new URL(s, ORIGIN); if (u.host === host) wanted.add(u.pathname + u.search); }
  await ctx.close();
}
await browser.close();

// Everything the bundle references, even if no breakpoint requested it.
const idx = [...wanted].find(p => /^\/_json\/[^/]+\/_index\.json$/.test(p));
const html = (await fetchTo('/')).buf.toString();
const bundle = JSON.parse((await fetchTo(idx)).buf.toString());
const assetsVer = html.match(/assetsVersion: '([^']+)'/)[1];
const videosVer = html.match(/videosVersion: '([^']+)'/)[1];
for (const a of Object.values(bundle.assets)) {
  if (a.type === 'VIDEO_ASSET') wanted.add(`/_videos/${videosVer}/${a.url}`);
  else wanted.add(`/_assets/${assetsVer}/${a.url}`);
}
// srcset URLs baked into the server-rendered HTML
for (const m of html.matchAll(/\/_assets\/[^"'\s,]+/g)) wanted.add(m[0].replace(/&amp;/g, '&'));
wanted.add('/favicon.ico');

for (const rel of [...wanted].sort()) {
  if (rel === '/' || rel === idx) continue;
  if (rel.startsWith('/_assets/')) {
    const neg = await fetchTo(rel, { accept: IMG_ACCEPT, ext: 'negotiated' });
    if (neg) manifest[rel] = { file: neg.file, type: neg.type };
    const u = new URL(rel, ORIGIN);
    if (!u.search) await fetchTo(rel, { accept: '*/*' });   // original file as fallback at its own URL
  } else {
    await fetchTo(rel);
  }
}
await fs.writeFile(path.join(OUT, '_mirror.json'), JSON.stringify({ origin: ORIGIN, mirroredAt: new Date().toISOString(), imageAccept: IMG_ACCEPT, assets: manifest }, null, 2) + '\n');

console.log('saved', saved.size, 'files');
for (const [p, n] of [...saved].sort()) console.log(String(n).padStart(9), path.relative(OUT, p));
console.log('\nnot mirrored:');
for (const t of [...notMirrored].sort()) console.log('  ', t);
