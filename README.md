# content-type-gen

Turn an audio or video file into a bespoke, navigable mini-app. The media is the
prompt: `ffprobe` metadata seeds a title, description, seekable chapters, timed
transcript, and related links instead of leaving the user with a bare player.

There are three ways to run it, all from the same code:

- **Local server** (`npm run serve`): the full tool, including verified
  uploads and the browser extension. Needs Node.js and `ffprobe`.
- **Cloudflare Worker** (`npm run deploy`): a hosted, read-only surface for the
  media committed under `docs/media`. See [DEPLOY.md](DEPLOY.md).
- **Static pages** (`npm run pages`): self-contained HTML in `docs/`, published
  by GitHub Pages.

## Pipeline

| Piece         | Path                     | Responsibility                                                                                                              |
| ------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Probe         | `lib/probe.ts`           | Reads duration, dimensions, codec, container, title, comment, and description with `ffprobe`. Node only.                    |
| Generator     | `lib/generate.ts`        | Converts probe + prompt into `PageData`; accepts a provider-agnostic `PageEnricher`.                                        |
| Renderer      | `lib/page.ts`            | Produces the accessible player, chapters, timed transcript highlighting, and related navigation.                            |
| Handler       | `lib/handler.ts`         | Routes, CORS, upload policy, and the owner-only enrichment gate, written against Web-standard `Request`/`Response`.         |
| Local server  | `server.ts`              | Runs the handler on `node:http` over a media directory: Range-streamed media, generated routes, JSON API, uploads.          |
| Worker        | `src/worker.ts`          | Runs the same handler on Cloudflare Workers over Static Assets and a build-time probe manifest. Uploads are disabled.       |
| Pregeneration | `scripts/generate.ts`    | Writes deterministic static output to `dist/` or a self-contained Pages build to `docs/`, plus the Worker's probe manifest. |
| Extension     | `extension/`             | MV3 content action, toolbar action, and context menu that upload selected media to the local generator and open the result. |

The handler never touches a filesystem or a process directly. It reads media
through a small `MediaStore` interface with two implementations:
`lib/node-store.ts` (a directory plus `ffprobe`) and the Worker's store (Static
Assets plus `src/media-manifest.json`). Workers cannot run `ffprobe`, so
`npm run pages` records what `ffprobe` saw for each hosted file in that manifest
and the Worker generates its pages from the record.

The default generator is fully local and deterministic apart from the on-demand
`generatedAt` timestamp. It needs no account or paid AI. The sample fixture
`voice-memo.mp3` carries both title and description tags, so it always exercises
the metadata-as-prompt path. Public page/API reads, ordinary generation, uploads,
and pregeneration always use this offline path.

Gemini is available only through the fixed owner operation `POST /api/enrich`.
It is disabled unless `ENABLE_GEMINI_ENRICHMENT=1`, `GEMINI_API_KEY`, and a
separate `GEMINI_ENRICHMENT_TOKEN` are configured server-side; callers must send
the latter as a bearer token. The API key is sent in the `x-goog-api-key`
header, never a URL. Requests, prompts, provider metadata/output, response
bytes, and output fields are bounded, and provider calls have a timeout. The
endpoint and model are fixed in `lib/enrich-gemini.ts`, and the only media a
caller can name is media that is already hosted, so the operation cannot be
pointed at another URL. See [DEPLOY.md](DEPLOY.md) for the Worker settings.

## Run

You need Node.js 22.18 or newer (it runs the TypeScript sources directly) and
`ffprobe` from [FFmpeg](https://ffmpeg.org/) on your `PATH`.

```sh
npm install

# Recreate fixtures in ./media (requires ffmpeg)
npm run samples

# Start the uploader and dynamic routes at http://localhost:8080
npm run serve

# Deterministic static output in ./dist (generatedAt = Unix epoch)
npm run pregenerate

# Self-contained GitHub Pages output in ./docs, including copied media,
# plus src/media-manifest.json for the Worker
npm run pages

# Run the Worker locally
npm run dev
```

`npm run serve` reads `MEDIA_DIR` (default `./media`) and `PORT` (default
`8080`). The pregeneration commands read `MEDIA_DIR`, `OUT_DIR`, `MEDIA_BASE`,
`COPY_MEDIA`, `BUILD_DATE`, `SITE_BASE`, and `MANIFEST_PATH`. To rebuild `docs/`
from the media already committed there, run `MEDIA_DIR=docs/media npm run pages`.

Static output links back to its index with relative URLs, so it works under a
GitHub Pages project subpath. Set `SITE_BASE` (for example,
`SITE_BASE=/preview/content-type-gen/`) to generate links for an explicit base.
The dynamic server continues to use `/` as its index base.

Load `extension/` as an unpacked extension while the local server is running. On
a page containing audio or video, use its injected **Generate a page for this
media** action, the toolbar action, or the media context menu.

The local server binds to `127.0.0.1` and rejects non-loopback hosts and
non-loopback cross-origin API requests. The installed extension obtains a
process-local, unreadable-from-the-web capability before its privileged upload;
state-changing responses never use wildcard CORS. Uploads are capped at 27 MiB
per multipart request, 25 MiB per media file, and 16 KiB per prompt. `ffprobe`
(resolved from `PATH`, or set explicitly with `FFPROBE_PATH`) is required to
verify an upload before its collision-safe filename is persisted. Supported
formats are MP4/M4V, WebM, QuickTime, Ogg video (`.ogv`), MP3, M4A, WAV, Ogg and
Opus audio, and AAC.

Generated `/p/` routes use a URL-safe encoding of the complete stored filename,
including its extension and case. The route shown in the index and upload/API
responses is therefore the canonical link: files such as `clip.mp3`, `clip.wav`,
`Clip.mp3`, and `CLIP.MP3` always have distinct pages and media sources. Static
pregeneration uses the same identity for its HTML filenames.

## Validate

```sh
npm test             # Vitest: pipeline, server/upload, enrichment, manifest, and Worker tests
npm run typecheck    # wrangler types, then tsc for the Node and Worker programs
npm run check        # typecheck, test, and `wrangler deploy --dry-run`
npm run browser      # real Chromium upload/seek/highlight + unpacked MV3 flow
```

`npm test` runs two Vitest projects. The `node` project exercises the shared
library, the local server, and the CLI with real `ffprobe`. The `worker` project
runs `src/worker.ts` inside the Workers runtime with its real Static Assets
binding. Neither needs network access or credentials; Gemini is always mocked.

The browser command needs a Chromium that can load extensions: run
`npx playwright install chromium` once, or set `CHROMIUM_PATH` to an existing
build. It records evidence in `artifacts/upload-generated.png`,
`artifacts/extension-fixture.png`, and the two `artifacts/pages-related-*.png`
screenshots (the browser fixture pins its generated timestamp and media
position). The Pages evidence follows each real related-link navigation, waits
for the complete and visibly laid-out index, and rejects an unexpectedly small
PNG. The command allocates a free loopback port, verifies a per-process health
nonce to prove it is testing the server it spawned, and runs the extension's
injected control through the shared `runGeneration` path. Chromium is launched
with `--mute-audio`. Chromium's toolbar and native context-menu surfaces are
outside Playwright's page-automation boundary; their listeners are thin
delegates to that same function.
