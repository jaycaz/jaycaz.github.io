# jaycaz.github.io

A static copy of [jaycaz.com](https://jaycaz.com) (built with Figma Sites), hosted on
GitHub Pages at **https://jaycaz.github.io/**.

It is not a re-implementation: `site/` holds the live site's own published files
(HTML, Figma Sites runtime, page bundle JSON, fonts, images, videos, favicon), so
layout, typography, breakpoints, hover/click behaviour and video settings come from
the same code that renders jaycaz.com. `scripts/build.mjs` copies it to `dist/` with
three small patches that static hosting needs (below).

The old Astro rebuild with StatiCrypt case-study pages lives on branch
`astro-casestudies`.

## Commands

```sh
npm install                 # Playwright 1.65.1 (Chromium build 1255), pixelmatch, pngjs
npm run build               # site/ -> dist/ (Node built-ins only)
npm run serve               # dist/ at http://127.0.0.1:4321 (Pages-like: ignores ?query, supports Range)
npm run compare             # build, then compare local dist/ with https://jaycaz.com
npm run compare:deployed    # compare https://jaycaz.github.io with https://jaycaz.com
npm run mirror              # re-download site/ from the live site (after Jordan republishes in Figma)
```

`compare` options: `--clone=URL --orig=URL --out=DIR --widths=1440,1024 --skip=hover,scroll`.

## Updating after a Figma republish

1. `npm run mirror` (rewrites `site/`; old hashed files can be deleted first with `rm -rf site`).
2. `npm run compare` and open `compare/out/index.html`.
3. Commit and push `main`; the Pages workflow deploys it.

If Figma ships a new runtime and a build patch no longer matches, `npm run build`
fails with `patch "<name>": expected 1 match` instead of deploying something broken.

## What the build patches (scripts/build.mjs)

| Patch | Why |
|---|---|
| Image URLs `x.png?w=1024` → `x.w1024.avif`, `x.png` → `x.webp` | Figma's CDN resizes per `?w=` and picks the format from the `Accept` header (Chromium gets AVIF for resized variants, WebP for originals and very large variants). Pages ignores query strings and can't negotiate, so `mirror` saves each variant as the file a browser receives and records the mapping in `site/_mirror.json`. The server-rendered `src`/`srcSet` in `index.html` and the runtime's asset URL builder both use it, so a visitor downloads the same bytes as on jaycaz.com. |
| Videos get a `.mp4` extension | Figma serves extensionless `/_videos/v1/<hash>` as `video/mp4`; Pages would send `application/octet-stream`, which Safari may refuse. |
| `og:url` / `twitter:url` host pinned to `jaycaz.com` | The runtime rewrites these from `window.location.host` after load; pinning keeps meta tags identical to the live site. |

`.nojekyll` is also written (harmless; the Actions deploy does not run Jekyll).

## Deploy

`.github/workflows/pages.yml`: on push to `main` → `npm run build` → `upload-pages-artifact`
(`dist/`) → `deploy-pages`. Pages is set to `build_type=workflow`; the `github-pages`
environment allows deployments from `main` only. No `CNAME` file: jaycaz.com DNS is
unchanged and still points at Figma.

Pushing workflow files needs either SSH (the remote is `git@github.com:…`) or a token
with the `workflow` scope; the gh token on Jordan's Mac lacks that scope.

## Compare harness (compare/)

`compare/run.mjs` loads both sites in Chromium at 1440, 1024, 768 and 390 px wide
(900 px tall, DPR 1) and writes to `compare/out/` (`compare/out-deployed/` for the
deployed run):

- Static pass: animations and transitions frozen, videos paused on frame t=0, every
  image decoded. Full-page screenshots, pixelmatch diff (threshold 0.1), mismatch %
  with and without video regions, side-by-side PNG (original left, clone right).
- Hover pass: every link and every `cursor: pointer` element is hovered on both sites;
  clipped screenshot, cursor, and computed-style changes are compared. Non-link click
  targets (the Figma "scroll to" nav buttons) are clicked and `scrollY` is sampled at
  100/300/600/1500 ms.
- Keyboard pass: fresh load, Tab up to 30 times; focus order, `:focus-visible` and
  outline style per stop must match.
- Scroll pass: fresh load, jump to 0/20/40/60/80/100 % of the page, viewport frames at
  50/400/1200 ms after each jump.
- DOM checks: every visible link (text, href, target, rel), video attributes
  (src, autoplay, loop, muted, playsinline, controls, controlslist, poster, preload),
  typography of every text node (family, weight, size, line-height, letter-spacing,
  colour, position), fixed/sticky elements, body background, `<title>`, all meta tags,
  favicon bytes.
- Network check: every same-origin request and its byte size on both sites
  (`x.png?w=512` on jaycaz.com is matched to `x.w512.avif` on the clone), so an
  invisible regression like downloading full-size images is caught.
- `summary.json` holds every number; `index.html` is the gallery.

Pass bar: static mismatch < 1 % excluding video frames, hover/scroll frames < 1 %,
everything else exact (the patched runtime JS is compared by presence only).

## Known differences

- Image format is fixed, not negotiated: browsers without AVIF/WebP support
  (roughly pre-2020 Safari) get broken images here, where jaycaz.com would send
  them PNG. The original PNGs are still deployed at their original URLs.
- Hosting headers differ (Cloudflare vs GitHub's CDN): cache lifetimes, the
  `set-cookie` Figma's edge adds, and fonts served as `application/octet-stream`
  instead of `font/woff` (browsers accept fonts with any type).
- `window.__cf_country` is frozen at `"US"` (Cloudflare injects the visitor's country
  on the live site). The runtime only uses it to pick a cookie-consent mode for
  analytics tags, and this site has none, so no visitor sees a difference.
- `/_json/<bundle>/_cms/_index.json` returns 404 on both sites; the runtime expects that.
- The runtime still sends error reports to figma.com if it crashes, as on the live site.
- Pixel mismatch excluding video frames is 0 % at all four widths; including video
  frames it is a few hundredths of a percent (video t=0 frame decode noise).
- Harness noise, not site differences: on a cold CDN cache a video can lack its
  first frame at capture time (the harness reloads once when `readyState < 2`), and
  Chromium sometimes fetches one extra srcset candidate on one side
  (`sizes="auto"` + lazy loading); those show under "requested by one side only"
  and don't fail the network check. Re-run if a single width looks off.
