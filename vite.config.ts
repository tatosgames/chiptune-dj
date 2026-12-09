/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { VitePWA } from 'vite-plugin-pwa';

const BUILD_TIME = new Date().toISOString();

/** Same cross-origin isolation headers as public/_headers, for the dev server and preview. */
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

function commitSubject(): string {
  try {
    return execSync('git log -1 --format=%s', { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/** Writes dist/version.json, the update manifest the app polls (like Tauri's latest.json). */
function versionManifest(buildId: string): Plugin {
  return {
    name: 'chiptune-dj-version-json',
    apply: 'build',
    generateBundle() {
      const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
      const info = { version: pkg.version, build: buildId, date: BUILD_TIME, notes: commitSubject() };
      this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify(info, null, 2)}\n` });
    },
  };
}

export default defineConfig(({ mode }) => {
  const commit = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  const buildId = commit?.slice(0, 7) ?? (mode === 'cloudflare' ? Date.parse(BUILD_TIME).toString(36) : 'local');
  return {
    base: './',
    define: {
      __BUILD_ID__: JSON.stringify(buildId),
      __BUILD_TIME__: JSON.stringify(BUILD_TIME),
    },
    worker: { format: 'es' },
    server: { headers: ISOLATION_HEADERS },
    preview: { headers: ISOLATION_HEADERS },
    build: { target: 'es2022' },
    plugins: [
      versionManifest(buildId),
      VitePWA({
        // Keep the new worker waiting until the app confirms the update.
        registerType: 'prompt',
        injectRegister: false,
        workbox: {
          // Named after the isolation headers: files cached before them lack the headers (a worker script without
          // them is refused in an isolated page), so a new name downloads everything again once.
          cacheId: 'chiptune-dj-isolated',
          globPatterns: ['**/*.{js,css,html,wasm,json}', 'icons/*.png', 'icon.svg', 'set/**/*', 'soundfont/*.sf2'],
          maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
          // The song collection (about 16 MB) is not precached: a new version would wait for it before activating.
          // Songs are cached the first time they are played instead.
          globIgnores: ['song/**', 'catalog/**', 'version.json'],
          // Workbox treats an unescaped # or ? in a filename as part of the URL syntax.
          manifestTransforms: [
            (entries: Array<{ url: string; revision: string | null; size: number }>) => ({
              manifest: entries.map((entry) => ({
                ...entry,
                url: entry.url.split('/').map(encodeURIComponent).join('/'),
              })),
            }),
          ],
          runtimeCaching: [
            {
              urlPattern: ({ url }: { url: URL }) => url.href === new URL('song/catalog.json', self.location.href).href,
              handler: 'StaleWhileRevalidate',
              options: { cacheName: 'song-catalog' },
            },
            {
              urlPattern: ({ url }: { url: URL }) => url.href.startsWith(new URL('song/', self.location.href).href),
              handler: 'CacheFirst',
              options: { cacheName: 'songs', cacheableResponse: { statuses: [200] }, expiration: { maxEntries: 300 } },
            },
          ],
        },
        manifest: {
          name: 'Lucatronico Chiptune DJ',
          short_name: 'Chiptune DJ',
          id: './',
          lang: 'en',
          display: 'standalone',
          orientation: 'portrait',
          background_color: '#101114',
          theme_color: '#101114',
          icons: [
            { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
      }),
    ],
    test: {
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  };
});
