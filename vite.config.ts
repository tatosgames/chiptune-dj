/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022' },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['xmp.wasm', 'set/*', 'soundfont/*'],
      workbox: {
        globPatterns: ['**/*.{js,css,html,wasm,json,mod,xm,s3m,it,mid,sf2}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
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
