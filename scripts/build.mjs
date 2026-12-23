// Build dist/ from the verbatim Figma Sites mirror in site/.
// GitHub Pages is a dumb static host, so a few things Figma's CDN does
// server-side are reproduced here. Every patch is an exact string swap that
// fails the build if the runtime changes shape (re-run `npm run mirror`).
//
//  1. Images: Figma's CDN resizes `/_assets/v11/<h>.png?w=1024` on the fly and
//     negotiates the format (AVIF/WebP for browsers). Pages ignores query
//     strings and can't negotiate, so the mirror saves each variant as the file
//     a browser receives (`<h>.w1024.avif`, `<h>.webp`) and records the mapping
//     in site/_mirror.json. The server-rendered srcSet/src in index.html and the
//     runtime's asset URL builder are both pointed at those files.
//  2. Videos: Figma serves extensionless `/_videos/v1/<h>` as video/mp4. Pages
//     would send application/octet-stream (Safari may refuse it), so files get
//     a `.mp4` extension and the runtime's video URL builder appends it.
//  3. Meta tags: the runtime rewrites og:url / twitter:url from
//     window.location.host after hydration. Pinned to jaycaz.com so the tags
//     stay identical to the live site wherever the clone is hosted.
import fs from 'node:fs/promises';
import path from 'node:path';

const SRC = path.resolve('site');
const OUT = path.resolve('dist');
const CANONICAL_HOST = 'jaycaz.com';

await fs.rm(OUT, { recursive: true, force: true });
await fs.cp(SRC, OUT, { recursive: true });
const mirror = JSON.parse(await fs.readFile(path.join(OUT, '_mirror.json'), 'utf8'));
await fs.rm(path.join(OUT, '_mirror.json'));
const assetMap = Object.fromEntries(Object.entries(mirror.assets).map(([url, a]) => [url, a.file]));
for (const f of Object.values(assetMap)) await fs.access(path.join(OUT, f));

function swap(text, from, to, label) {
  const n = text.split(from).length - 1;
  if (n !== 1) throw new Error(`patch "${label}": expected 1 match, found ${n}`);
  return text.replace(from, () => to);
}

// --- runtime patches
const rtDir = path.join(OUT, '_runtimes');
for (const f of await fs.readdir(rtDir)) {
  if (!f.endsWith('.js')) continue;
  const p = path.join(rtDir, f);
  let js = await fs.readFile(p, 'utf8');
  js = swap(js,
    'let i=o.size>0?`?${o.toString()}`:"";return`/_assets/${e}/${t}${i}`',
    'let i=o.size>0?`?${o.toString()}`:"",u=`/_assets/${e}/${t}${i}`;return __jcAssets[u]||u',
    'asset variants');
  js = `var __jcAssets=${JSON.stringify(assetMap)};\n` + js;
  js = swap(js,
    'e==="preview"?n:`/_videos/${t||"v1"}/${r}`',
    'e==="preview"?n:`/_videos/${t||"v1"}/${r}.mp4`',
    'video extension');
  js = swap(js,
    'let o=typeof window<"u"?window.location.host:"{{HOSTNAME}}"',
    `let o=${JSON.stringify(CANONICAL_HOST)}`,
    'canonical host');
  await fs.writeFile(p, js);
}

// --- static HTML: the server-rendered <img src/srcSet> is used by the browser
// before the runtime hydrates (React keeps server attributes), so map it too.
for (const f of ['index.html']) {
  const p = path.join(OUT, f);
  let html = await fs.readFile(p, 'utf8');
  let n = 0;
  html = html.replace(/\/_assets\/[^"'\s,]+/g, m => {
    const url = m.replace(/&amp;/g, '&');
    if (!assetMap[url]) throw new Error(`static assets: ${f} references ${url}, not in site/_mirror.json (re-run npm run mirror)`);
    n++;
    return assetMap[url];
  });
  if (!n) throw new Error(`patch "static assets": no /_assets/ URLs found in ${f}`);
  await fs.writeFile(p, html);
}

// --- videos: add .mp4 extension
const vidRoot = path.join(OUT, '_videos');
for (const ver of await fs.readdir(vidRoot)) {
  for (const f of await fs.readdir(path.join(vidRoot, ver))) {
    if (!path.extname(f)) await fs.rename(path.join(vidRoot, ver, f), path.join(vidRoot, ver, f + '.mp4'));
  }
}

// --- Pages niceties: no Jekyll processing (paths start with "_"), real 404.
await fs.writeFile(path.join(OUT, '.nojekyll'), '');

let count = 0, bytes = 0;
async function walk(d) { for (const e of await fs.readdir(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else { count++; bytes += (await fs.stat(p)).size; } } }
await walk(OUT);
console.log(`dist/: ${count} files, ${(bytes / 1e6).toFixed(1)} MB`);
