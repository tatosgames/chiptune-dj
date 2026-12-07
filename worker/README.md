# Chiptune DJ online library

The Worker connects GitHub Pages to the public Chiptune.app search endpoint. Search results can include a 15-minute audio ticket for supported files hosted under `https://gifx.co/music/`. Records from other hosts or formats still include a link to their source page. Likes, imports, and playlists are stored by the app on the device.

## Local verification

From the repository root, run `node --test worker/index.test.mjs` with Node.js 24.
To try the integration, set a local `AUDIO_TICKET_SECRET` of at least 32 characters in `worker/.dev.vars`, then run:

```sh
npx wrangler@4 dev --config worker/wrangler.jsonc
```

Set `VITE_LIBRARY_WORKER_URL=http://localhost:8787` for the local Vite app. The origins in `ALLOWED_ORIGINS` cover GitHub Pages and the local Vite dev and preview defaults.

## Deployment

Check Cloudflare authentication with `npx wrangler@4 whoami`. Log in interactively or supply an authorized Cloudflare API token when needed. Deploy with `npx wrangler@4 deploy --config worker/wrangler.jsonc`. Add the production `AUDIO_TICKET_SECRET` with `npx wrangler@4 secret put AUDIO_TICKET_SECRET --config worker/wrangler.jsonc`. Use a securely generated secret and keep it out of Git and Vite environment variables.

Point `VITE_LIBRARY_WORKER_URL` at the deployed Worker URL in the GitHub Pages build. Enable online search after verifying a search and import from the Pages origin. The local library works independently of the Worker.
