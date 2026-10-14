import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://jaycaz.com',
  trailingSlash: 'ignore',
  build: { format: 'directory' },
});
