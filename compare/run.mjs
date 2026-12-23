// Fidelity harness: compares the clone (local dist/ or a deployed URL) against
// the live https://jaycaz.com at several viewport widths.
//
//   npm run compare                       # builds, serves dist/ locally
//   npm run compare -- --clone=https://jaycaz.github.io --out=compare/out-deployed
//   options: --orig=URL --widths=1440,1024 --skip=hover,scroll
//
// Output: <out>/<width>/{orig,clone,diff,side-by-side}.png, hover/ and scroll/
// frame pairs, <out>/summary.json and <out>/index.html (gallery).
import { chromium } from 'playwright';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { serve } from './serve.mjs';

const arg = (k, d) => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const ORIG = arg('orig', 'https://jaycaz.com').replace(/\/$/, '');
let CLONE = arg('clone', '');
const OUT = path.resolve(arg('out', 'compare/out'));
const WIDTHS = arg('widths', '1440,1024,768,390').split(',').map(Number);
const SKIP = new Set(arg('skip', '').split(',').filter(Boolean));
const HEIGHT = 900;
const STATIC_TARGET = 1.0;      // % mismatch allowed (excluding video frames)
const FRAME_TARGET = 1.0;       // % mismatch allowed per hover / scroll frame
const PM = { threshold: 0.1, includeAA: false };

let server;
if (!CLONE) { const s = await serve({ root: 'dist' }); server = s.server; CLONE = s.url; }
const SITES = { orig: ORIG, clone: CLONE };
console.log(`orig=${ORIG} clone=${CLONE} out=${OUT}`);
await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });

const browser = await chromium.launch();
const summary = { generatedAt: new Date().toISOString(), orig: ORIG, clone: CLONE, targets: { staticPct: STATIC_TARGET, framePct: FRAME_TARGET }, widths: {}, meta: null };

// ---------- helpers
const FREEZE_CSS = `*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important}`;

async function open(site, width, { freeze }) {
  const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1, reducedMotion: 'no-preference', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('requestfailed', r => { if (!/_cms\//.test(r.url())) errors.push(`requestfailed ${r.url()} ${r.failure()?.errorText}`); });
  // network weight: same-origin GETs keyed so both URL schemes line up
  // (`x.png?w=512` on Figma == `x.w512.avif` on the clone; `v` == `v.mp4`)
  const net = new Map(), bodies = [];
  const origin = new URL(SITES[site]).origin;
  page.on('response', r => {
    const u = new URL(r.url());
    if (u.origin !== origin || r.request().method() !== 'GET') return;
    const q = [...u.searchParams].map(([k, v]) => k + v).join('');
    const media = /^\/_(assets|videos)\//.test(u.pathname);
    const key = (media ? u.pathname.replace(/\.[^./]*$/, '') : u.pathname) + (q ? '.' + q : '');
    if (r.status() === 206 || /^\/_videos\//.test(u.pathname)) { if (!net.has(key)) net.set(key, 'video'); return; }
    bodies.push(r.body().then(b => net.set(key, net.has(key) && net.get(key) !== b.length ? `${net.get(key)}|${b.length}` : b.length), () => {}));
  });
  await page.goto(SITES[site] + '/', { waitUntil: 'networkidle', timeout: 90000 });
  await page.evaluate(() => document.fonts.ready);
  if (freeze) await page.addStyleTag({ content: FREEZE_CSS });
  // scroll through so lazy images load and in-view effects fire
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y <= h; y += HEIGHT / 2) { await page.evaluate(y => window.scrollTo(0, y), y); await page.waitForTimeout(80); }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForLoadState('networkidle').catch(() => {});
  // every image must be decoded (cold CDN caches can be slow): poll up to 45 s
  await page.evaluate(async () => {
    const pending = () => [...document.images].filter(i => i.getBoundingClientRect().width > 0 && !(i.complete && i.naturalWidth > 0));
    for (let t = 0; t < 450 && pending().length; t++) await new Promise(r => setTimeout(r, 100));
    await Promise.all([...document.images].map(i => i.decode?.().catch(() => {})));
  });
  await freezeVideos(page);
  await page.waitForTimeout(freeze ? 800 : 300);
  await Promise.all(bodies);
  return { ctx, page, errors, net };
}

// Pause every video on its t=0 frame and wait until that frame is decoded and painted.
async function freezeVideos(page) {
  await page.evaluate(() => Promise.all([...document.querySelectorAll('video')].map(async v => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    v.autoplay = false; v.pause();
    if (v.readyState === 0 && v.networkState !== 2) { v.preload = 'auto'; v.load(); }
    for (let i = 0; i < 300 && v.readyState < 2; i++) await sleep(100);   // up to 30 s
    v.pause();
    v.currentTime = 0;
    await Promise.race([new Promise(r => v.addEventListener('seeked', r, { once: true })), sleep(5000)]);
    if (v.requestVideoFrameCallback) await Promise.race([new Promise(r => v.requestVideoFrameCallback(r)), sleep(500)]);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  })));
}

function readPng(buf) { return PNG.sync.read(buf); }
function pad(png, w, h) {
  const out = new PNG({ width: w, height: h }); // always a copy: callers mask it in place
  out.data.fill(0); // transparent black padding -> counts as mismatch vs real pixels
  PNG.bitblt(png, out, 0, 0, png.width, png.height, 0, 0);
  return out;
}
function maskRects(png, rects) {
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(png.width, Math.ceil(r.x + r.w)), y1 = Math.min(png.height, Math.ceil(r.y + r.h));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * png.width + x) * 4; png.data[i] = 255; png.data[i + 1] = 0; png.data[i + 2] = 255; png.data[i + 3] = 255; }
  }
  return png;
}
function diffPngs(a, b, mask = []) {
  const w = Math.max(a.width, b.width), h = Math.max(a.height, b.height);
  const A = maskRects(pad(a, w, h), mask), B = maskRects(pad(b, w, h), mask);
  const diff = new PNG({ width: w, height: h });
  const n = pixelmatch(A.data, B.data, diff.data, w, h, PM);
  return { pct: +(100 * n / (w * h)).toFixed(4), pixels: n, w, h, diff };
}
function sideBySide(a, b, gap = 16) {
  const w = a.width + b.width + gap, h = Math.max(a.height, b.height);
  const out = new PNG({ width: w, height: h });
  for (let i = 0; i < out.data.length; i += 4) { out.data[i] = 220; out.data[i + 1] = 40; out.data[i + 2] = 40; out.data[i + 3] = 255; }
  PNG.bitblt(a, out, 0, 0, a.width, a.height, 0, 0);
  PNG.bitblt(b, out, 0, 0, b.width, b.height, a.width + gap, 0);
  return out;
}
const write = (f, png) => fs.writeFile(f, PNG.sync.write(png));
const rel = f => path.relative(OUT, f);

// DOM facts gathered from a page (same code runs on both sites)
const collect = () => {
  const vis = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && !el.closest('[style*="display: none"]'); };
  const sy = window.scrollY;
  const links = [...document.querySelectorAll('a')].filter(vis).map(a => ({ text: a.innerText.trim().replace(/\s+/g, ' '), href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') }));
  const videos = [...document.querySelectorAll('video')].map(v => {
    const r = v.getBoundingClientRect();
    return { src: (v.currentSrc || v.querySelector('source')?.src || v.src || '').replace(location.origin, ''), visible: vis(v), autoplayAttr: v.hasAttribute('autoplay'), autoplay: v.autoplay, loop: v.loop, muted: v.muted, defaultMuted: v.defaultMuted, playsInline: v.playsInline, controls: v.controls, controlsList: v.getAttribute('controlslist'), poster: v.getAttribute('poster'), preload: v.getAttribute('preload'), objectFit: getComputedStyle(v).objectFit, readyState: v.readyState, rect: { x: Math.round(r.x), y: Math.round(r.y + sy), w: Math.round(r.width), h: Math.round(r.height) } };
  });
  const typo = [];
  for (const el of document.querySelectorAll('#container *')) {
    if (!vis(el)) continue;
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
    if (!own) continue;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    typo.push({ text: own.slice(0, 40), fontFamily: cs.fontFamily, fontWeight: cs.fontWeight, fontSize: cs.fontSize, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, color: cs.color, textDecoration: cs.textDecorationLine, cursor: cs.cursor, rect: [Math.round(r.x), Math.round(r.y + sy), Math.round(r.width), Math.round(r.height)] });
  }
  const sticky = [...document.querySelectorAll('#container *')].filter(e => ['fixed', 'sticky'].includes(getComputedStyle(e).position) && vis(e)).map(e => ({ position: getComputedStyle(e).position, text: e.innerText?.slice(0, 40) }));
  const meta = { title: document.title, lang: document.documentElement.lang, metas: [...document.querySelectorAll('meta')].map(m => [m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv') || (m.hasAttribute('charset') ? 'charset' : ''), m.getAttribute('content') ?? m.getAttribute('charset')]).sort(), icons: [...document.querySelectorAll('link[rel*=icon]')].map(l => l.getAttribute('href')) };
  return { links, videos, typo, sticky, meta, scrollHeight: document.documentElement.scrollHeight, bodyBg: getComputedStyle(document.body).backgroundColor };
};

// hover targets: links + topmost cursor:pointer elements
const hoverTargets = () => {
  const vis = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const all = [...document.querySelectorAll('#container *')].filter(vis);
  const ptr = all.filter(e => e.tagName === 'A' || (getComputedStyle(e).cursor === 'pointer' && !(e.parentElement && getComputedStyle(e.parentElement).cursor === 'pointer')));
  const out = ptr.filter(e => !ptr.some(o => o !== e && o.contains(e)));
  out.forEach((e, i) => e.setAttribute('data-cmp-hover', i));
  return out.map(e => ({ tag: e.tagName, text: e.innerText.trim().slice(0, 40), href: e.getAttribute('href') }));
};
const styleSnap = sel => {
  const root = document.querySelector(sel);
  return [root, ...root.querySelectorAll('*')].map(e => { const cs = getComputedStyle(e); return [cs.color, cs.backgroundColor, cs.opacity, cs.transform, cs.textDecorationLine, cs.boxShadow, cs.cursor, cs.filter, cs.borderColor].join('|'); });
};

function cmpList(a, b, key) {
  const diffs = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = JSON.stringify(a[i]), y = JSON.stringify(b[i]);
    if (x !== y) diffs.push({ index: i, orig: a[i] ?? null, clone: b[i] ?? null });
  }
  return { count: { orig: a.length, clone: b.length }, match: diffs.length === 0, diffs: diffs.slice(0, 25), diffCount: diffs.length, key };
}

// ---------- per width
for (const width of WIDTHS) {
  const dir = path.join(OUT, String(width));
  await fs.mkdir(path.join(dir, 'hover'), { recursive: true });
  await fs.mkdir(path.join(dir, 'scroll'), { recursive: true });
  const W = summary.widths[width] = {};
  console.log(`\n== ${width}px`);

  // 1. static pass
  const shots = {}, facts = {}, errs = {}, nets = {};
  for (const site of ['orig', 'clone']) {
    let { ctx, page, errors, net } = await open(site, width, { freeze: true });
    facts[site] = await page.evaluate(collect);
    if (facts[site].videos.some(v => v.visible && v.readyState < 2)) {   // cold CDN: retry once
      console.log(`  ${site}: a video had no frame yet, reloading`);
      await ctx.close();
      ({ ctx, page, errors, net } = await open(site, width, { freeze: true }));
      facts[site] = await page.evaluate(collect);
    }
    nets[site] = net;
    const buf = await page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide' });
    await fs.writeFile(path.join(dir, `${site}.png`), buf);
    shots[site] = readPng(buf);
    errs[site] = errors;
    await ctx.close();
  }
  const vidRects = [...facts.orig.videos, ...facts.clone.videos].filter(v => v.visible).map(v => v.rect);
  const full = diffPngs(shots.orig, shots.clone);
  const exVideo = diffPngs(shots.orig, shots.clone, vidRects);
  await write(path.join(dir, 'diff.png'), full.diff);
  await write(path.join(dir, 'diff-excl-video.png'), exVideo.diff);
  await write(path.join(dir, 'side-by-side.png'), sideBySide(shots.orig, shots.clone));
  W.static = {
    mismatchPct: full.pct, mismatchPctExclVideo: exVideo.pct, pixels: full.pixels, pixelsExclVideo: exVideo.pixels,
    size: { orig: [shots.orig.width, shots.orig.height], clone: [shots.clone.width, shots.clone.height] },
    pass: exVideo.pct < STATIC_TARGET,
    images: { orig: `${width}/orig.png`, clone: `${width}/clone.png`, diff: `${width}/diff.png`, diffExclVideo: `${width}/diff-excl-video.png`, sideBySide: `${width}/side-by-side.png` },
  };
  W.links = cmpList(facts.orig.links, facts.clone.links, 'links');
  const normVid = ({ readyState, ...v }) => ({ ...v, src: v.src.replace(/\.mp4$/, '') });
  W.videos = cmpList(facts.orig.videos.map(normVid), facts.clone.videos.map(normVid), 'videos');
  W.videos.raw = { orig: facts.orig.videos, clone: facts.clone.videos };
  W.typography = cmpList(facts.orig.typo, facts.clone.typo, 'typography');
  W.sticky = cmpList(facts.orig.sticky, facts.clone.sticky, 'sticky');
  W.bodyBg = { orig: facts.orig.bodyBg, clone: facts.clone.bodyBg, match: facts.orig.bodyBg === facts.clone.bodyBg };
  W.pageErrors = errs;
  {
    const keys = [...new Set([...nets.orig.keys(), ...nets.clone.keys()])].filter(k => k !== '/').sort();
    // the runtime JS is patched by scripts/build.mjs, so only its presence must match
    const rows = keys.map(k => ({ path: k, orig: nets.orig.get(k) ?? null, clone: nets.clone.get(k) ?? null }))
      .map(r => /^\/_runtimes\//.test(r.path) && r.orig != null && r.clone != null ? { ...r, note: 'patched by build; size not compared', orig: 'present', clone: 'present' } : r);
    const sum = (site, re) => [...nets[site]].filter(([k, v]) => re.test(k) && typeof v === 'number').reduce((a, [, v]) => a + v, 0);
    // bytes must match for every file both sites fetched; a srcset candidate fetched by only one
    // side is Chromium timing (sizes=auto + lazy loading), reported but not a failure
    const both = rows.filter(r => r.orig != null && r.clone != null);
    W.network = {
      match: both.every(r => r.orig === r.clone), diffs: both.filter(r => r.orig !== r.clone),
      onlyOneSide: rows.filter(r => r.orig == null || r.clone == null), requests: rows,
      imageBytes: { orig: sum('orig', /^\/_assets\//), clone: sum('clone', /^\/_assets\//) },
      totalBytesExclVideo: { orig: sum('orig', /./), clone: sum('clone', /./) },
    };
  }
  if (!summary.meta) summary.meta = cmpList(facts.orig.meta.metas, facts.clone.meta.metas, 'meta'), summary.meta.title = { orig: facts.orig.meta.title, clone: facts.clone.meta.title, match: facts.orig.meta.title === facts.clone.meta.title }, summary.meta.icons = { orig: facts.orig.meta.icons, clone: facts.clone.meta.icons }, summary.meta.lang = { orig: facts.orig.meta.lang, clone: facts.clone.meta.lang };
  console.log(`static: ${full.pct}% (excl video ${exVideo.pct}%) links=${W.links.match} videos=${W.videos.match} network=${W.network.match} (img bytes ${W.network.imageBytes.orig}/${W.network.imageBytes.clone}) typo=${W.typography.match}`);

  // 2. hover pass (animations live, videos frozen)
  if (!SKIP.has('hover')) {
    const pages = {}, targets = {};
    for (const site of ['orig', 'clone']) { pages[site] = await open(site, width, { freeze: false }); targets[site] = await pages[site].page.evaluate(hoverTargets); }
    const n = Math.max(targets.orig.length, targets.clone.length);
    W.hover = { count: { orig: targets.orig.length, clone: targets.clone.length }, items: [] };
    for (let i = 0; i < n; i++) {
      const item = { index: i, orig: targets.orig[i] ?? null, clone: targets.clone[i] ?? null };
      const imgs = {}, snaps = {};
      for (const site of ['orig', 'clone']) {
        const { page } = pages[site];
        const sel = `[data-cmp-hover="${i}"]`;
        if (!(await page.$(sel))) continue;
        await page.mouse.move(0, 0);
        await page.evaluate(s => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
        await page.waitForTimeout(300);
        const before = await page.evaluate(styleSnap, sel);
        const box = await page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sel);
        await page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
        await page.waitForTimeout(600);
        const after = await page.evaluate(styleSnap, sel);
        const cursor = await page.evaluate(s => getComputedStyle(document.querySelector(s)).cursor, sel);
        const clip = { x: Math.max(0, box.x - 12), y: Math.max(0, box.y - 12), width: Math.min(width - Math.max(0, box.x - 12), box.w + 24), height: Math.min(HEIGHT - Math.max(0, box.y - 12), box.h + 24) };
        const buf = await page.screenshot({ clip });
        await fs.writeFile(path.join(dir, 'hover', `${i}-${site}.png`), buf);
        imgs[site] = readPng(buf);
        snaps[site] = { changed: before.join() !== after.join(), after, cursor };
        await page.mouse.move(0, 0);
        // non-link click targets (Figma "scroll to" nav items): click from the top, sample scrollY
        if (!(await page.evaluate(s => document.querySelector(s).closest('a'), sel))) {
          await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
          await page.waitForTimeout(300);
          const b = await page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, sel);
          await page.mouse.click(b.x, b.y);
          const samples = []; let t = 0;
          for (const at of [100, 300, 600, 1500]) { await page.waitForTimeout(at - t); t = at; samples.push(await page.evaluate(() => Math.round(window.scrollY))); }
          snaps[site].click = samples;
          await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        }
      }
      if (imgs.orig && imgs.clone) {
        const d = diffPngs(imgs.orig, imgs.clone);
        await write(path.join(dir, 'hover', `${i}-diff.png`), d.diff);
        item.pct = d.pct;
        item.hoverChanges = { orig: snaps.orig.changed, clone: snaps.clone.changed };
        item.cursor = { orig: snaps.orig.cursor, clone: snaps.clone.cursor };
        item.stylesMatch = snaps.orig.after.join() === snaps.clone.after.join();
        item.pass = d.pct < FRAME_TARGET && item.stylesMatch && item.cursor.orig === item.cursor.clone;
        if (snaps.orig.click || snaps.clone.click) {
          // scrollY at 100/300/600/1500 ms after click; final position must match, path within 40px
          const a = snaps.orig.click || [], b = snaps.clone.click || [];
          item.clickScrollY = { orig: a, clone: b, atMs: [100, 300, 600, 1500] };
          item.clickPass = a.length === b.length && Math.abs(a.at(-1) - b.at(-1)) <= 2 && a.every((y, k) => Math.abs(y - b[k]) <= 40);
          item.pass &&= item.clickPass;
        }
        item.images = { orig: `${width}/hover/${i}-orig.png`, clone: `${width}/hover/${i}-clone.png`, diff: `${width}/hover/${i}-diff.png` };
      } else item.pass = false;
      W.hover.items.push(item);
    }
    W.hover.pass = W.hover.items.every(x => x.pass) && targets.orig.length === targets.clone.length;
    for (const s of Object.values(pages)) await s.ctx.close();
    console.log(`hover: ${W.hover.items.filter(x => x.pass).length}/${n} pass`);
  }

  // 3. keyboard pass: fresh load, Tab through the page, compare focus order + focus ring
  if (!SKIP.has('keyboard')) {
    const tabs = {};
    for (const site of ['orig', 'clone']) {
      const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await page.goto(SITES[site] + '/', { waitUntil: 'networkidle', timeout: 90000 });
      tabs[site] = [];
      for (let k = 0; k < 30; k++) {
        await page.keyboard.press('Tab');
        await page.waitForTimeout(80);
        const f = await page.evaluate(() => { const e = document.activeElement; if (!e || e === document.body) return null; const cs = getComputedStyle(e); return { tag: e.tagName, text: (e.innerText || '').trim().slice(0, 30), href: e.getAttribute('href'), outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`, focusVisible: e.matches(':focus-visible') }; });
        tabs[site].push(f);
        if (!f) break;
      }
      await ctx.close();
    }
    W.keyboard = cmpList(tabs.orig, tabs.clone, 'keyboard tab order');
    W.keyboard.order = tabs.orig;
    console.log(`keyboard: ${tabs.orig.length} tab stops, match=${W.keyboard.match}`);
  }

  // 4. scroll pass: fresh load, jump to fixed positions, capture frames over time
  if (!SKIP.has('scroll')) {
    const positions = [0, 0.2, 0.4, 0.6, 0.8, 1];
    const delays = [50, 400, 1200];
    const frames = {};
    for (const site of ['orig', 'clone']) {
      const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await page.goto(SITES[site] + '/', { waitUntil: 'networkidle', timeout: 90000 });
      await page.evaluate(() => document.fonts.ready);
      await freezeVideos(page);
      const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      frames[site] = [];
      for (const p of positions) {
        await page.evaluate(y => window.scrollTo({ top: y, behavior: 'instant' }), Math.round(max * p));
        let t0 = 0;
        for (const d of delays) {
          await page.waitForTimeout(d - t0); t0 = d;
          // lazy images that just scrolled in: wait for them so timing noise isn't counted
          if (d === delays[delays.length - 1]) await page.evaluate(() => Promise.all([...document.images].filter(i => !i.complete).map(i => new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 5000); }))));
          const buf = await page.screenshot();
          const f = path.join(dir, 'scroll', `${Math.round(p * 100)}-${d}-${site}.png`);
          await fs.writeFile(f, buf);
          frames[site].push({ p, d, png: readPng(buf), vids: await page.evaluate(() => [...document.querySelectorAll('video')].map(v => { const r = v.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })) });
        }
      }
      await ctx.close();
    }
    W.scroll = { positions, delaysMs: delays, frames: [] };
    for (let i = 0; i < frames.orig.length; i++) {
      const a = frames.orig[i], b = frames.clone[i];
      const d = diffPngs(a.png, b.png, [...a.vids, ...b.vids]);
      const name = `${Math.round(a.p * 100)}-${a.d}`;
      await write(path.join(dir, 'scroll', `${name}-diff.png`), d.diff);
      W.scroll.frames.push({ position: a.p, delayMs: a.d, pctExclVideo: d.pct, pass: d.pct < FRAME_TARGET, images: { orig: `${width}/scroll/${name}-orig.png`, clone: `${width}/scroll/${name}-clone.png`, diff: `${width}/scroll/${name}-diff.png` } });
    }
    W.scroll.pass = W.scroll.frames.every(f => f.pass);
    console.log(`scroll: ${W.scroll.frames.filter(f => f.pass).length}/${W.scroll.frames.length} frames pass, worst ${Math.max(...W.scroll.frames.map(f => f.pctExclVideo))}%`);
  }
}

// favicon bytes
const hash = async u => { try { const r = await fetch(u); return r.ok ? crypto.createHash('sha1').update(Buffer.from(await r.arrayBuffer())).digest('hex') : `HTTP ${r.status}`; } catch (e) { return String(e); } };
summary.favicon = { orig: await hash(ORIG + '/favicon.ico'), clone: await hash(CLONE + '/favicon.ico') };
summary.favicon.match = summary.favicon.orig === summary.favicon.clone;

summary.overall = {
  static: Object.fromEntries(Object.entries(summary.widths).map(([w, v]) => [w, v.static.mismatchPctExclVideo])),
  staticPass: Object.values(summary.widths).every(v => v.static.pass),
  linksMatch: Object.values(summary.widths).every(v => v.links.match),
  videosMatch: Object.values(summary.widths).every(v => v.videos.match),
  networkMatch: Object.values(summary.widths).every(v => v.network.match),
  typographyMatch: Object.values(summary.widths).every(v => v.typography.match),
  hoverPass: Object.values(summary.widths).every(v => !v.hover || v.hover.pass),
  keyboardMatch: Object.values(summary.widths).every(v => !v.keyboard || v.keyboard.match),
  scrollPass: Object.values(summary.widths).every(v => !v.scroll || v.scroll.pass),
  metaMatch: summary.meta.match && summary.meta.title.match,
  faviconMatch: summary.favicon.match,
};
await fs.writeFile(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));

// ---------- gallery
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ok = b => b ? '<b class=ok>PASS</b>' : '<b class=bad>FAIL</b>';
let html = `<!doctype html><meta charset=utf-8><title>jaycaz.com clone — compare</title><style>
body{font:14px system-ui;margin:24px;background:#fafafa;color:#222}h2{margin-top:48px;border-top:1px solid #ccc;padding-top:16px}
.ok{color:#0a7d29}.bad{color:#c62828}table{border-collapse:collapse;margin:8px 0}td,th{border:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}
.pair{display:flex;gap:8px;align-items:flex-start}.pair figure{margin:0;flex:1;min-width:0}.pair img{width:100%;border:1px solid #ccc;background:#fff}
figcaption{font-size:12px;color:#666}details{margin:8px 0}pre{white-space:pre-wrap;font-size:12px;background:#fff;border:1px solid #ddd;padding:8px;max-height:300px;overflow:auto}
.full .pair{max-height:none}.thumb img{max-width:420px}</style>
<h1>jaycaz.com clone fidelity</h1><p>Original (left): <a href="${esc(ORIG)}">${esc(ORIG)}</a> · Clone (right): ${esc(CLONE)} · ${esc(summary.generatedAt)}</p>
<table><tr><th>check</th><th>result</th></tr>${Object.entries(summary.overall).map(([k, v]) => `<tr><td>${k}</td><td>${typeof v === 'boolean' ? ok(v) : esc(JSON.stringify(v))}</td></tr>`).join('')}</table>
<p>Title: ${esc(summary.meta.title.orig)} / ${esc(summary.meta.title.clone)} ${ok(summary.meta.title.match)} · Meta tags ${ok(summary.meta.match)} · Favicon ${ok(summary.favicon.match)}</p>
${summary.meta.match ? '' : `<pre>${esc(JSON.stringify(summary.meta.diffs, null, 1))}</pre>`}
<p>Jump: ${WIDTHS.map(w => `<a href="#w${w}">${w}px</a>`).join(' · ')}</p>`;
for (const [w, v] of Object.entries(summary.widths)) {
  html += `<h2 id=w${w}>${w}px</h2><p>Static mismatch: <b>${v.static.mismatchPct}%</b> (excluding video frames: <b>${v.static.mismatchPctExclVideo}%</b>) ${ok(v.static.pass)} · page size orig ${v.static.size.orig.join('×')} / clone ${v.static.size.clone.join('×')}</p>
<p>Links ${ok(v.links.match)} (${v.links.count.orig}/${v.links.count.clone}) · Videos ${ok(v.videos.match)} (${v.videos.count.orig}/${v.videos.count.clone}) · Typography ${ok(v.typography.match)} (${v.typography.count.orig} text nodes) · Sticky/fixed ${ok(v.sticky.match)} · Body bg ${ok(v.bodyBg.match)}${v.hover ? ` · Hover ${ok(v.hover.pass)}` : ''}${v.keyboard ? ` · Tab order ${ok(v.keyboard.match)} (${v.keyboard.count.orig} stops)` : ''}${v.scroll ? ` · Scroll ${ok(v.scroll.pass)}` : ''}</p>
<p>Network (same-origin requests, bytes per file) ${ok(v.network.match)} · image bytes orig ${v.network.imageBytes.orig} / clone ${v.network.imageBytes.clone} · total excl. video ${v.network.totalBytesExclVideo.orig} / ${v.network.totalBytesExclVideo.clone}</p>
${v.network.onlyOneSide.length ? `<details><summary>requested by one side only (${v.network.onlyOneSide.length}, timing — not a failure)</summary><pre>${esc(JSON.stringify(v.network.onlyOneSide, null, 1))}</pre></details>` : ''}
${v.network.match ? '' : `<details open><summary>network diffs (${v.network.diffs.length})</summary><pre>${esc(JSON.stringify(v.network.diffs, null, 1))}</pre></details>`}
${[v.links, v.videos, v.typography, v.sticky, ...(v.keyboard ? [v.keyboard] : [])].filter(x => !x.match).map(x => `<details open><summary>${x.key} diffs (${x.diffCount})</summary><pre>${esc(JSON.stringify(x.diffs, null, 1))}</pre></details>`).join('')}
<details><summary>Video attributes</summary><pre>${esc(JSON.stringify(v.videos.raw, null, 1))}</pre></details>
<details${v.static.pass ? '' : ' open'}><summary>Full page: original | clone | diff</summary><div class=pair><figure><img loading=lazy src="${v.static.images.orig}"><figcaption>original</figcaption></figure><figure><img loading=lazy src="${v.static.images.clone}"><figcaption>clone</figcaption></figure><figure><img loading=lazy src="${v.static.images.diff}"><figcaption>diff (red = mismatch)</figcaption></figure><figure><img loading=lazy src="${v.static.images.diffExclVideo}"><figcaption>diff, video frames masked (magenta)</figcaption></figure></div></details>`;
  if (v.hover) html += `<details><summary>Hover states (${v.hover.items.filter(x => x.pass).length}/${v.hover.items.length} pass)</summary><table><tr><th>#</th><th>target</th><th>cursor</th><th>hover changes style</th><th>click → scrollY @100/300/600/1500ms (orig / clone)</th><th>diff %</th><th>original</th><th>clone</th><th>diff</th></tr>${v.hover.items.map(x => `<tr><td>${x.index} ${ok(x.pass)}</td><td>${esc(x.orig?.tag)} “${esc(x.orig?.text)}”<br><small>${esc(x.orig?.href)}</small></td><td>${esc(x.cursor?.orig)} / ${esc(x.cursor?.clone)}</td><td>${esc(x.hoverChanges?.orig)} / ${esc(x.hoverChanges?.clone)}</td><td>${x.clickScrollY ? esc(x.clickScrollY.orig.join(',')) + '<br>' + esc(x.clickScrollY.clone.join(',')) : '–'}</td><td>${x.pct ?? '–'}</td>${x.images ? `<td class=thumb><img loading=lazy src="${x.images.orig}"></td><td class=thumb><img loading=lazy src="${x.images.clone}"></td><td class=thumb><img loading=lazy src="${x.images.diff}"></td>` : '<td colspan=3>missing</td>'}</tr>`).join('')}</table></details>`;
  if (v.scroll) html += `<details><summary>Scroll frames (${v.scroll.frames.filter(x => x.pass).length}/${v.scroll.frames.length} pass)</summary><table><tr><th>scroll</th><th>t after scroll</th><th>diff % (excl video)</th><th>original</th><th>clone</th><th>diff</th></tr>${v.scroll.frames.map(f => `<tr><td>${f.position * 100}% ${ok(f.pass)}</td><td>${f.delayMs} ms</td><td>${f.pctExclVideo}</td><td class=thumb><img loading=lazy src="${f.images.orig}"></td><td class=thumb><img loading=lazy src="${f.images.clone}"></td><td class=thumb><img loading=lazy src="${f.images.diff}"></td></tr>`).join('')}</table></details>`;
  if (Object.values(v.pageErrors).some(e => e.length)) html += `<details><summary>Page errors</summary><pre>${esc(JSON.stringify(v.pageErrors, null, 1))}</pre></details>`;
}
await fs.writeFile(path.join(OUT, 'index.html'), html);
await browser.close();
server?.close();
console.log('\n' + JSON.stringify(summary.overall, null, 1));
console.log(`gallery: ${path.join(OUT, 'index.html')}`);
