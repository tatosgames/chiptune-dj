# Chiptune DJ online library

The production Cloudflare Worker serves the PWA and connects its **Online** tab to the public Chiptune.app search endpoint at `/api` on the same origin. Search results can include a 15-minute audio ticket for supported files hosted under `https://gifx.co/music/`. An exact lookup by catalog path and track ID can refresh it. Records from other hosts or formats still include a link to their source page. Likes, imports, and playlists are stored by the app on the device. [Production app](https://chiptune-dj.risingpixel.workers.dev/)

The Worker issues tickets for individually downloadable tracks and checks their format signatures before returning them. MiniUSF and MiniGSF depend on companion files, so they play from the bundled catalog or a local import with the corresponding libraries.

## Local verification

From the repository root, run `node --test worker/index.test.mjs` with Node.js 24.
To try the integration, set a local `AUDIO_TICKET_SECRET` of at least 32 characters in `worker/.dev.vars`, then run:

```sh
npx wrangler@4 dev --config worker/wrangler.jsonc
```

Set `VITE_LIBRARY_WORKER_URL=http://localhost:8787` for the local Vite app. The standalone config allows the local Vite dev and preview origins. For a production-shaped local run, use `npm run build:cloudflare`, configure the secret in the root `.dev.vars`, then run `npx wrangler@4 dev` from the repository root. Use `npm run build:release` when testing with a verified full Chiptune.app snapshot.

## Deployment

Run `npm run deploy` from the repository root after authenticating with Wrangler. Set the production secret with `npx wrangler@4 secret put AUDIO_TICKET_SECRET` against the root config. Use a securely generated secret and keep it out of Git and Vite environment variables. [Deployment overview](../README.md#cloudflare-deployment)

The production build sets `VITE_LIBRARY_WORKER_URL=/api`. The owner-authorized audio and bundled catalog are deployed as static assets from `dist/song/` and `dist/set/`. They work independently of the upstream API and its signing secret. Neither the app build nor the Worker deploy downloads or filters the bundled catalog by licence.

The full Chiptune.app metadata archive ships as static JSON under `dist/catalog/chiptune-app/`. Folder browsing reads these files directly, and audio import continues to use the Worker API. `npm run deploy` packages the verified snapshot before Wrangler uploads the release. [Catalog import](../doc/SONG-COLLECTION.md#full-chiptuneapp-metadata-snapshot)
