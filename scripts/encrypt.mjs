// Post-build step: encrypt every page under dist/projects/ with StatiCrypt (AES-256, WebCrypto).
// The HTML of each case study is replaced by a password prompt + ciphertext, so the text is
// genuinely unreadable without the password — no server needed, works on any static host.
//
// Password comes from PORTFOLIO_PASSWORD (.env or CI secret). Falls back to a dummy for local dev.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const DUMMY = 'spatial-preview';
const password = process.env.PORTFOLIO_PASSWORD || DUMMY;
const target = 'dist/projects';

if (!existsSync(target)) {
  console.log('[encrypt] no dist/projects — nothing to protect');
  process.exit(0);
}
if (password === DUMMY) {
  console.warn(`[encrypt] ⚠ using the dummy password "${DUMMY}". Set PORTFOLIO_PASSWORD before deploying.`);
}

const args = [
  'staticrypt', target, '-r', '-d', 'dist', // output paths keep the 'projects/' prefix => in-place
  '--template', 'scripts/password-template.html',
  '--config', '.staticrypt.json',      // shared salt => one unlock works for every project page
  '--remember', '30',                  // "remember me" lasts 30 days
  '--short',
  '--template-title', 'Protected case study',
  '--template-instructions', 'This project includes confidential detail. Enter the password you were given to continue.',
  '--template-placeholder', 'Password',
  '--template-button', 'View project',
  '--template-remember', 'Remember me on this device',
  '--template-error', 'That password didn’t work. Try again.',
];

const res = spawnSync('npx', args, {
  stdio: 'inherit',
  env: { ...process.env, STATICRYPT_PASSWORD: password },
});
if (res.status !== 0) process.exit(res.status ?? 1);
console.log('[encrypt] protected pages written to', target);
