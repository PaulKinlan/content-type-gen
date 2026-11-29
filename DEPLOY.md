# Cloudflare Workers — content-type-gen

`src/worker.ts` is a read-only surface on
[Cloudflare Workers](https://developers.cloudflare.com/workers/) with
[Static Assets](https://developers.cloudflare.com/workers/static-assets/). It
runs the same request handler as the local server (`lib/handler.ts`) with a
different store behind it.

## What the Worker serves

- `/` lists the hosted media and states that uploads are unavailable.
- `/p/<route>`, `GET /api/page`, and `POST /api/generate` build pages on
  request from the probe manifest. They are offline and deterministic.
- `/media/<file>` returns the hosted bytes, with `206` responses to Range
  requests so players can seek.
- `/<route>.html` and the other files in `docs/` are served as static assets.
- `POST /api/upload` always answers `501 Not Implemented`. Workers cannot run
  `ffprobe`, so uploaded bytes could not be verified; there is no filename/MIME
  fallback and no claim of durable media storage.

The hosted media is whatever is committed under `docs/media`. Workers have no
filesystem and no `ffprobe`, so the Worker reads each file's probe from
`src/media-manifest.json`. To change the hosted media:

```sh
# put the files in ./media, then
npm run pages      # rebuilds docs/ and src/media-manifest.json
npm test           # fails if the manifest and docs/ disagree
```

Two limits follow from Static Assets: a file can be at most 25 MiB, and the
Worker reads a whole media file into memory to serve it, because the asset
server answers a Range request with the full file. That suits clips of this
size. For larger media, put the bytes in R2 and give the Worker a store that
reads from it.

`public/extension-fixture.html` is a fixture for the extension and the local
server. The Worker does not serve it.

## Deploy

```sh
npx wrangler login     # once
npm run check          # typecheck, tests, and a dry run
npm run deploy         # wrangler deploy
```

This publishes the Worker `content-type-gen` to your account's `workers.dev`
subdomain. `npx wrangler deploy --dry-run` packages it without deploying.

To run it locally, use `npm run dev`. If Wrangler reports that the configured
compatibility date is newer than its bundled runtime supports, update Wrangler
(`npm install --save-dev wrangler@latest`) or pass an older date for that run,
for example `npx wrangler dev --compatibility-date 2026-11-11`.

## Optional owner-only enrichment

Gemini is disabled by default. Public `GET /p/*`, `GET /api/page`, ordinary
`POST /api/generate`, pregeneration, and uploads never call Gemini. To expose
the one fixed `POST /api/enrich` owner operation, set all three secrets:

```sh
npx wrangler secret put ENABLE_GEMINI_ENRICHMENT   # value: 1
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GEMINI_ENRICHMENT_TOKEN
```

Wrangler prompts for each value, so nothing is written to `wrangler.jsonc`, the
shell history, or the repository. Each `secret put` deploys a new version
immediately. For `npm run dev`, put the same three names in a `.dev.vars` file,
which is ignored by git.

| State                                               | `POST /api/enrich` answers |
| --------------------------------------------------- | -------------------------- |
| `ENABLE_GEMINI_ENRICHMENT` is not exactly `1`       | `404`                      |
| Enabled, but the API key or owner token is missing  | `503`                      |
| Missing or wrong bearer token                       | `401`                      |
| Request body over 32 KiB, or prompt over 16 KiB     | `413`                      |
| `file` is not hosted media                          | `404`                      |
| Any method other than `POST`                        | `405`                      |

The operation accepts only `{ "file": "stored-media.mp3", "prompt": "..." }` and
requires `Authorization: Bearer <GEMINI_ENRICHMENT_TOKEN>`, compared in constant
time. It has a fixed Gemini endpoint and model, sends the API key only in the
`x-goog-api-key` header, and cannot proxy caller-selected URLs, models, or
headers. The provider call times out after 8 seconds and its response is capped
at 64 KiB; on any failure the deterministic page is returned instead. Enriched
results are returned to the owner and never cached or shown on public routes.
