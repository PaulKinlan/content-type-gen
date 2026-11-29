// Local Node server. Hosts media, exposes the probe → generate → render
// pipeline, and accepts bounded, verified audio/video uploads that become
// navigable mini-app pages. The request handling itself is runtime-neutral and
// lives in lib/handler.ts; this file adds the filesystem store and the
// node:http adapter. The hosted, read-only surface is src/worker.ts.
import { mkdir } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import {
  createHandler as createStoreHandler,
  type EnrichmentOptions,
  type HandlerOptions as StoreHandlerOptions,
} from "./lib/handler.ts";
import { createNodeStore } from "./lib/node-store.ts";

export {
  MAX_ENRICHMENT_REQUEST_BYTES,
  MAX_FILE_BYTES,
  MAX_PROMPT_BYTES,
  MAX_REQUEST_BYTES,
} from "./lib/handler.ts";
export type { EnrichmentOptions } from "./lib/handler.ts";
export { MAX_MEDIA_FILENAME_BYTES, MEDIA_EXTENSIONS } from "./lib/media.ts";

const DEFAULT_MEDIA_DIR = "./media";
const DEFAULT_PORT = 8080;

export interface HandlerOptions extends Omit<StoreHandlerOptions, "store"> {
  mediaDir?: string;
  publicDir?: string;
}

function optionalEnvironment(name: string): string | undefined {
  return process.env[name] || undefined;
}

/** Gemini stays off unless all three settings are present in the environment. */
function enrichmentFromEnvironment(): EnrichmentOptions {
  return {
    enabled: optionalEnvironment("ENABLE_GEMINI_ENRICHMENT") === "1",
    token: optionalEnvironment("GEMINI_ENRICHMENT_TOKEN"),
    apiKey: optionalEnvironment("GEMINI_API_KEY"),
  };
}

export function createHandler(
  options: HandlerOptions = {},
): (request: Request) => Promise<Response> {
  const { mediaDir, publicDir, ...rest } = options;
  return createStoreHandler({
    ...rest,
    store: createNodeStore({
      mediaDir: mediaDir ?? DEFAULT_MEDIA_DIR,
      publicDir: publicDir ?? "./public",
    }),
    enrichment: rest.enrichment ?? enrichmentFromEnvironment(),
  });
}

/**
 * Bridges node:http to the Web-standard handler. The request URL is built from
 * the Host header, so the handler's loopback check rejects DNS-rebinding
 * requests that reach 127.0.0.1 under another hostname.
 */
export function nodeListener(
  handler: (request: Request) => Promise<Response>,
): (incoming: IncomingMessage, outgoing: ServerResponse) => void {
  return (incoming, outgoing) => {
    void (async () => {
      let request: Request;
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else if (value !== undefined) {
            headers.set(name, value);
          }
        }
        const method = incoming.method ?? "GET";
        const hasBody = method !== "GET" && method !== "HEAD";
        // A streamed request body must be declared half-duplex; the option is
        // part of the Fetch standard but missing from the bundled types.
        const init: RequestInit & { duplex?: "half" } = { method, headers };
        if (hasBody) {
          init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
          init.duplex = "half";
        }
        request = new Request(
          new URL(incoming.url ?? "/", `http://${incoming.headers.host}`),
          init,
        );
      } catch {
        outgoing.writeHead(400, { "content-type": "text/plain" });
        outgoing.end("bad request");
        return;
      }

      try {
        const response = await handler(request);
        const body = Buffer.from(await response.arrayBuffer());
        const headers: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          headers[name] = value;
        });
        headers["content-length"] = String(body.byteLength);
        outgoing.writeHead(response.status, headers);
        outgoing.end(body);
      } catch (error) {
        console.error(error);
        if (!outgoing.headersSent) {
          outgoing.writeHead(500, { "content-type": "text/plain" });
        }
        outgoing.end("internal error");
      }
    })();
  };
}

if (import.meta.main) {
  const mediaDir = process.env.MEDIA_DIR ?? DEFAULT_MEDIA_DIR;
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const instanceId = process.env.SERVER_INSTANCE_ID ?? undefined;
  const generatedAt = process.env.BUILD_DATE ?? undefined;
  await mkdir(mediaDir, { recursive: true });
  const server = createServer(
    nodeListener(createHandler({ mediaDir, instanceId, generatedAt })),
  );
  server.listen(port, "127.0.0.1", () => {
    console.log(`content-type-gen server on http://127.0.0.1:${port}/`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  }
}
