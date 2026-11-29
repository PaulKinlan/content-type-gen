// Cloudflare Worker entry: the hosted, read-only content-type-gen surface.
//
// Workers have no filesystem and cannot run ffprobe, so this deployment hosts
// only the media committed under docs/media (served by Static Assets) and
// reads each file's probe from src/media-manifest.json, which
// scripts/generate.ts writes at build time. Uploads are disabled here: the
// bytes could not be verified, and there is no filename/MIME fallback.
import {
  createHandler,
  type MediaStore,
  rangeResponse,
} from "../lib/handler.ts";
import { parseManifest } from "../lib/manifest.ts";
import {
  contentType,
  MediaNotFoundError,
  type MediaProbe,
} from "../lib/media.ts";
import manifestJson from "./media-manifest.json";

/**
 * Optional secrets, set with `wrangler secret put` and never stored in
 * wrangler.jsonc. `wrangler types` only describes bindings it can see in the
 * config, so their (optional) presence is declared here.
 */
interface EnrichmentSecrets {
  ENABLE_GEMINI_ENRICHMENT?: string;
  GEMINI_API_KEY?: string;
  GEMINI_ENRICHMENT_TOKEN?: string;
}

type WorkerEnv = Env & EnrichmentSecrets;

// Parsed once per isolate. This is immutable build-time data, not request
// state, and a malformed manifest fails the Worker at startup, not mid-request.
const manifest = parseManifest(manifestJson);
const probes = new Map<string, MediaProbe>(
  manifest.media.map(({ file, ...probe }) => [
    file,
    { ...probe, path: `/media/${file}` },
  ]),
);
const files = [...probes.keys()].sort();

function assetStore(assets: Fetcher): MediaStore {
  return {
    list: () => Promise.resolve(files),

    probe(file: string) {
      const probe = probes.get(file);
      return probe
        ? Promise.resolve(probe)
        : Promise.reject(new MediaNotFoundError());
    },

    // /media/* is routed here first (see run_worker_first in wrangler.jsonc)
    // because the asset server answers a Range request with the whole file.
    // The bytes are read once and sliced with the same code the local server
    // uses, so seeking behaves identically on both. Static Assets caps a file
    // at 25 MiB, which bounds what is buffered here.
    async media(file: string, request: Request) {
      if (!probes.has(file)) return new Response("not found", { status: 404 });
      const asset = await assets.fetch(
        new URL(`/media/${encodeURIComponent(file)}`, request.url),
      );
      if (!asset.ok) return new Response("not found", { status: 404 });
      return rangeResponse(
        new Uint8Array(await asset.arrayBuffer()),
        contentType(file),
        request.headers.get("range"),
      );
    },

    async asset(_pathname: string, request: Request) {
      if (request.method !== "GET" && request.method !== "HEAD") return null;
      const response = await assets.fetch(request);
      return response.status === 404 ? null : response;
    },
  };
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    // Built per request from `env` alone: nothing is shared between requests.
    const handler = createHandler({
      store: assetStore(env.ASSETS),
      // The local server only answers loopback hosts; a deployed Worker is
      // public, and cross-origin API calls are still refused by origin.
      loopbackOnly: false,
      uploadsEnabled: false,
      enrichment: {
        enabled: env.ENABLE_GEMINI_ENRICHMENT === "1",
        token: env.GEMINI_ENRICHMENT_TOKEN || undefined,
        apiKey: env.GEMINI_API_KEY || undefined,
      },
    });
    return await handler(request);
  },
} satisfies ExportedHandler<WorkerEnv>;
