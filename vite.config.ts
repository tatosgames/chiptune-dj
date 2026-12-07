/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { VitePWA } from 'vite-plugin-pwa';

// Build id shown in the console and in error reports: commit on GitHub Actions, "local" otherwise.
const BUILD_ID = (process.env.GITHUB_SHA ?? 'local').slice(0, 7);
const BUILD_TIME = new Date().toISOString();

function commitSubject(): string {
  try {
    return execSync('git log -1 --format=%s', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/** Writes dist/version.json, the update manifest the app polls (like Tauri's latest.json). */
function versionManifest(): Plugin {
  return {
    name: 'chiptune-dj-version-json',
    apply: 'build',
    generateBundle() {
      const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
      const info = { version: pkg.version, build: BUILD_ID, date: BUILD_TIME, notes: commitSubject() };
      this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify(info, null, 2)}\n` });
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
    __BUILD_TIME__: JSON.stringify(BUILD_TIME),
  },
  worker: { format: 'es' },
  build: { target: 'es2022' },
  plugins: [
    versionManifest(),
    VitePWA({
      // 'prompt': main.ts applies the update itself, only while nothing is playing.
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: ['xmp.wasm', 'set/*', 'soundfont/*'],
      workbox: {
        globPatterns: ['**/*.{js,css,html,wasm,json,mod,xm,s3m,it,mid,sf2}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        // The song collection (about 16 MB) is not precached: a new version would wait for it before activating.
        // Songs are cached the first time they are played instead.
        globIgnores: ['song/**', 'version.json'],
        runtimeCaching: [
          {
            urlPattern: ({ url }: { url: URL }) => url.pathname.includes('/song/') && !url.pathname.endsWith('catalog.json'),
            handler: 'CacheFirst',
            options: { cacheName: 'songs', expiration: { maxEntries: 300 } },
          },
          {
            urlPattern: ({ url }: { url: URL }) => url.pathname.endsWith('/song/catalog.json'),
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'song-catalog' },
          },
        ],
      },
      manifest: {
        name: 'Lucatronico Chiptune DJ',
        short_name: 'Chiptune DJ',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#101114',
        theme_color: '#101114',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
    }),
  ],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
