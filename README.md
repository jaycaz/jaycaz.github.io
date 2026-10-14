# jaycaz.com — portfolio

Rebuild of [jaycaz.com](https://jaycaz.com) (currently on Framer) as a static [Astro](https://astro.build) site,
with password-protected case-study pages for each project.

## Quick start

```sh
npm install
npm run dev        # http://localhost:4321  — dev server, pages are NOT encrypted
npm run build      # astro build + encrypt dist/projects/** with StatiCrypt
npm run preview    # serve dist/ (encrypted) at http://localhost:4321
```

Dummy password: **`spatial-preview`** (used whenever `PORTFOLIO_PASSWORD` is unset).
To change it, copy `.env.example` to `.env` and set `PORTFOLIO_PASSWORD`, or set it as a secret in your host's build settings.

## Structure

```
src/
  content/projects/*.md      one file per project — card copy, media, metadata + case-study body
  content.config.ts          schema for the projects collection
  pages/index.astro          home page (hero, project grid, patents, about)
  pages/projects/[slug].astro  case-study template (one page per markdown file)
  components/                Header, Footer, ProjectCard, Media
  styles/global.css          tokens lifted from the live site (Barlow, #f3f3f3, 8px radius, soft shadow)
public/media/                project videos/images pulled from jaycaz.com
public/fonts/                Barlow (SIL OFL) — self-hosted
scripts/encrypt.mjs          post-build: encrypts every page under dist/projects/
scripts/password-template.html  branded password screen used by StatiCrypt
.staticrypt.json             shared salt (not secret) — keeps "remember me" valid across rebuilds
```

**Add/edit a project:** edit or add a markdown file in `src/content/projects/`. `order` controls the grid position;
`protected: false` hides the lock badge (the page is still encrypted while it lives under `/projects/` — move it out
of that path, or change the target in `scripts/encrypt.mjs`, if you want a public case study).

## How the password protection works

[StatiCrypt](https://github.com/robinmoisson/staticrypt) encrypts each built HTML page with AES-256 (WebCrypto, PBKDF2-hashed password).
The deployed file contains only a password form + ciphertext, so the case-study text is unreadable without the password —
even when viewing source. Decryption happens in the browser; no server is required, so it works on any static host.

- One password unlocks all case studies (shared salt). "Remember me" keeps them unlocked for 30 days on that device.
- Share link that auto-unlocks: `npx staticrypt --share https://jaycaz.com/projects/siri-ai/ -p <password>` (prints a URL with a hashed password fragment).

**Limits to know about**
- Media files in `public/media/` are *not* encrypted — anyone with the direct URL can fetch them. The cover media
  shown on the home page is public anyway; put confidential images/videos on a host with real access control, or
  inline them as base64 inside the case study so they get encrypted with the page.
- Strength depends on the password. A short shared password can be brute-forced offline; use a long passphrase for real use.
- There's no per-viewer access or analytics. If you need that, see the alternatives below.

## Research notes — approaches considered

| Approach | How it works | Trade-off |
|---|---|---|
| **StatiCrypt + any static host** *(chosen)* | Client-side AES encryption of built pages | Free, host-agnostic, truly hides text. Shared password only; media needs separate handling |
| Host-level basic auth (Netlify / Vercel password protection, Cloudflare Access) | Server/edge blocks the request | Protects media too, but Netlify/Vercel password features are paid tiers; Cloudflare Access is free for ≤50 users but asks visitors for an email code — heavier for recruiters |
| Cloudflare Pages Function / Netlify Edge middleware with a cookie | Small server function checks a password cookie for `/projects/*` | Protects everything incl. media, still cheap. Ties you to that host. Good upgrade path from this repo |
| Astro SSR with cookie check (`Astro.cookies`) | Server-rendered pages redirect to `/login` | Needs a Node/edge adapter and a server runtime |
| JS-only "password" overlay | Hides content with CSS/JS | Not real protection — content is in page source. Avoid |
| Framer / Webflow / Squarespace built-in page passwords | Platform feature | Easy, but locks you into the platform and plan |

Open-source portfolio starters worth borrowing from: Astro themes like RyanFitzgerald/devportfolio, astro-theme-cactus,
erlandv/case (case-study focused), and Astro Sphere. This repo is built from scratch instead so it matches the existing
jaycaz.com design exactly and stays small.

## Deploying

Any static host works (Cloudflare Pages, Netlify, Vercel, GitHub Pages). Build command `npm run build`, output `dist/`,
and set `PORTFOLIO_PASSWORD` as an environment variable.
