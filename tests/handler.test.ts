import { describe, expect, it, vi } from "vitest";
import { createHandler, type MediaStore } from "../lib/handler.ts";
import { type MediaProbe } from "../lib/media.ts";
import { pageRouteForFile } from "../lib/route.ts";

const BASE = "http://127.0.0.1:8080";

/** A store that would happily describe any name it is asked about. */
function permissiveStore(hosted: string[]) {
  const probe = vi.fn((file: string): Promise<MediaProbe> =>
    Promise.resolve({
      path: `/media/${file}`,
      kind: "audio",
      durationSec: 30,
      width: null,
      height: null,
      codec: "mp3",
      container: "mp3",
      sizeBytes: 1,
      metadataTitle: null,
      metadataPrompt: null,
    })
  );
  const store: MediaStore = {
    list: () => Promise.resolve(hosted),
    probe,
    media: () => Promise.resolve(new Response("bytes")),
    asset: () => Promise.resolve(null),
  };
  return { store, probe };
}

describe("handler", () => {
  it("only ever probes names the store itself lists", async () => {
    const { store, probe } = permissiveStore(["hosted.mp3"]);
    const handler = createHandler({
      store,
      enrichment: {
        enabled: true,
        token: "owner",
        apiKey: "key",
        fetcher: () => Promise.reject(new Error("must not be called")),
      },
    });

    const hosted = await handler(
      new Request(`${BASE}/api/page?file=hosted.mp3`),
    );
    expect(hosted.status).toBe(200);
    expect(probe).toHaveBeenCalledTimes(1);

    // A filesystem that ignores case, or any other lenient store, must not
    // widen what a caller can name: identity is the exact listed filename.
    const requests = [
      new Request(`${BASE}/api/page?file=Hosted.mp3`),
      new Request(`${BASE}/api/page?file=other.mp3`),
      new Request(`${BASE}/p/${pageRouteForFile("other.mp3")}`),
      new Request(`${BASE}/api/generate`, {
        method: "POST",
        body: JSON.stringify({ file: "other.mp3" }),
      }),
      new Request(`${BASE}/api/enrich`, {
        method: "POST",
        headers: { authorization: "Bearer owner" },
        body: JSON.stringify({ file: "other.mp3" }),
      }),
      new Request(`${BASE}/api/page?file=${"a".repeat(600)}.mp3`),
    ];
    for (const request of requests) {
      const response = await handler(request);
      expect(response.status, request.url).toBe(404);
    }
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("answers 501 for uploads when the store cannot accept them", async () => {
    const { store } = permissiveStore([]);
    const handler = createHandler({ store });
    const index = await (await handler(new Request(`${BASE}/`))).text();
    expect(index).toContain("Uploads are unavailable on this deployment");

    // Asking for uploads cannot conjure storage the store does not have.
    const forced = createHandler({ store, uploadsEnabled: true });
    const response = await forced(
      new Request(`${BASE}/api/upload`, { method: "POST", body: "x" }),
    );
    expect(response.status).toBe(501);
  });

  it("keeps enrichment off unless it is explicitly configured", async () => {
    const { store } = permissiveStore(["hosted.mp3"]);
    const response = await createHandler({ store })(
      new Request(`${BASE}/api/enrich`, {
        method: "POST",
        headers: { authorization: "Bearer anything" },
        body: JSON.stringify({ file: "hosted.mp3" }),
      }),
    );
    expect(response.status).toBe(404);
  });
});
