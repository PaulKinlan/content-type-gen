// Runs inside the Workers runtime (see vitest.config.ts), against the real
// Static Assets binding declared in wrangler.jsonc.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pageRouteForFile } from "../lib/route.ts";
import manifest from "../src/media-manifest.json";
import worker from "../src/worker.ts";

const BASE = "https://content-type-gen.example";
const API_KEY = "mock-api-key-not-a-credential";
const OWNER_TOKEN = "mock-owner-token-not-a-credential";
const GEMINI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash:generateContent";

const enabled = {
  ...env,
  ENABLE_GEMINI_ENRICHMENT: "1",
  GEMINI_API_KEY: API_KEY,
  GEMINI_ENRICHMENT_TOKEN: OWNER_TOKEN,
};

function enrichRequest(body: unknown, token = OWNER_TOKEN): Request {
  return new Request(`${BASE}/api/enrich`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("worker", () => {
  it("serves the dynamic index on a public host with uploads disabled", async () => {
    const root = await worker.fetch(new Request(`${BASE}/`), env);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await root.text();
    expect(html).toContain("Uploads are unavailable on this deployment");
    expect(html).not.toContain('id="media-upload"');
    for (const { file } of manifest.media) {
      expect(html).toContain(`href="/p/${pageRouteForFile(file)}">${file}</a>`);
    }

    const upload = await worker.fetch(
      new Request(`${BASE}/api/upload`, {
        method: "POST",
        body: "not parsed because uploads are disabled",
      }),
      env,
    );
    expect(upload.status).toBe(501);
    expect(await upload.json()).toEqual({
      error: "uploads are not implemented here",
    });
  });

  it("generates pages and JSON from the build-time manifest", async () => {
    const page = await worker.fetch(
      new Request(`${BASE}/p/${pageRouteForFile("voice-memo.mp3")}`),
      env,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Voice memo: offline-first ideas");
    expect(html).toContain('<audio id="media"');
    expect(html).toContain('src="/media/voice-memo.mp3"');

    const video = await worker.fetch(
      new Request(`${BASE}/api/page?file=future-of-web.mp4&prompt=ignored`),
      env,
    );
    expect(video.status).toBe(200);
    const data = await video.json<Record<string, unknown>>();
    expect(data.kind).toBe("video");
    expect(data.mediaPath).toBe("/media/future-of-web.mp4");
    // The file's own metadata comment wins over a caller-supplied prompt.
    expect(data.sourcePrompt).toContain("future of the web");

    const prompted = await worker.fetch(
      new Request(`${BASE}/api/generate`, {
        method: "POST",
        body: JSON.stringify({ file: "napkin-drawing.mp4", prompt: "Sketch" }),
      }),
      env,
    );
    expect(prompted.status).toBe(200);
    const generated = await prompted.json<
      { pageUrl: string; data: { sourcePrompt: string } }
    >();
    expect(generated.pageUrl).toBe(
      `/p/${pageRouteForFile("napkin-drawing.mp4")}`,
    );
    expect(generated.data.sourcePrompt).toBe("Sketch");
  });

  it("refuses names that are not hosted", async () => {
    for (
      const path of [
        "/api/page?file=missing.mp3",
        "/api/page?file=../src/worker.ts",
        `/p/${pageRouteForFile("missing.mp3")}`,
        "/p/not+a+valid+route",
        "/media/missing.mp3",
        "/media/%zz.mp3",
        "/nope.html",
      ]
    ) {
      const response = await worker.fetch(new Request(`${BASE}${path}`), env);
      expect(response.status, path).toBe(404);
    }
  });

  it("serves the hosted media bytes from Static Assets", async () => {
    for (const { file, sizeBytes } of manifest.media) {
      const direct = await env.ASSETS.fetch(`${BASE}/media/${file}`);
      expect(direct.status, file).toBe(200);
      expect((await direct.arrayBuffer()).byteLength, file).toBe(sizeBytes);

      const viaWorker = await worker.fetch(
        new Request(`${BASE}/media/${file}`),
        env,
      );
      expect(viaWorker.status, file).toBe(200);
      expect(viaWorker.headers.get("accept-ranges"), file).toBe("bytes");
      expect((await viaWorker.arrayBuffer()).byteLength, file).toBe(sizeBytes);
    }
    const audio = await worker.fetch(
      new Request(`${BASE}/media/voice-memo.mp3`),
      env,
    );
    expect(audio.headers.get("content-type")).toBe("audio/mpeg");
    await audio.arrayBuffer();
  });

  it("answers media Range requests so players can seek", async () => {
    const whole = new Uint8Array(
      await (await env.ASSETS.fetch(`${BASE}/media/voice-memo.mp3`))
        .arrayBuffer(),
    );
    const requestRange = (range: string) =>
      worker.fetch(
        new Request(`${BASE}/media/voice-memo.mp3`, { headers: { range } }),
        env,
      );

    const closed = await requestRange("bytes=10-19");
    expect(closed.status).toBe(206);
    expect(closed.headers.get("content-range")).toBe(
      `bytes 10-19/${whole.length}`,
    );
    expect(new Uint8Array(await closed.arrayBuffer())).toEqual(
      whole.slice(10, 20),
    );

    const open = await requestRange(`bytes=${whole.length - 12}-`);
    expect(open.status).toBe(206);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(whole.slice(-12));

    const suffix = await requestRange("bytes=-9");
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(
      `bytes ${whole.length - 9}-${whole.length - 1}/${whole.length}`,
    );
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(whole.slice(-9));

    const unsatisfiable = await requestRange(`bytes=${whole.length}-`);
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(
      `bytes */${whole.length}`,
    );
    await unsatisfiable.arrayBuffer();

    // Unsupported multiple ranges are ignored, as on the local server.
    const multiple = await requestRange("bytes=0-2,5-7");
    expect(multiple.status).toBe(200);
    expect((await multiple.arrayBuffer()).byteLength).toBe(whole.length);
  });

  it("denies cross-origin API calls and answers same-origin ones", async () => {
    const foreign = await worker.fetch(
      new Request(`${BASE}/api/page?file=voice-memo.mp3`, {
        headers: { origin: "https://attacker.example" },
      }),
      env,
    );
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();

    const same = await worker.fetch(
      new Request(`${BASE}/api/health`, { headers: { origin: BASE } }),
      env,
    );
    expect(same.status).toBe(200);
    expect(same.headers.get("access-control-allow-origin")).toBe(BASE);
    expect(await same.json()).toEqual({ ok: true, instanceId: null });
  });

  it("keeps enrichment off unless all three secrets are set", async () => {
    const outbound = vi.spyOn(globalThis, "fetch");

    const disabled = await worker.fetch(
      enrichRequest({ file: "voice-memo.mp3" }),
      env,
    );
    expect(disabled.status).toBe(404);

    // A value other than exactly "1" does not enable it.
    const notOne = await worker.fetch(
      enrichRequest({ file: "voice-memo.mp3" }),
      { ...enabled, ENABLE_GEMINI_ENRICHMENT: "true" },
    );
    expect(notOne.status).toBe(404);

    for (const missing of ["GEMINI_API_KEY", "GEMINI_ENRICHMENT_TOKEN"]) {
      const response = await worker.fetch(
        enrichRequest({ file: "voice-memo.mp3" }),
        { ...enabled, [missing]: "" },
      );
      expect(response.status, missing).toBe(503);
    }

    const get = await worker.fetch(new Request(`${BASE}/api/enrich`), enabled);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");

    for (const token of ["wrong", "", API_KEY]) {
      const response = await worker.fetch(
        enrichRequest({ file: "voice-memo.mp3" }, token),
        enabled,
      );
      expect(response.status, token).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      const text = await response.text();
      expect(text).not.toContain(OWNER_TOKEN);
      expect(text).not.toContain(API_KEY);
    }

    const oversized = await worker.fetch(
      enrichRequest({ file: "voice-memo.mp3", padding: "x".repeat(40_000) }),
      enabled,
    );
    expect(oversized.status).toBe(413);

    const unhosted = await worker.fetch(
      enrichRequest({ file: "http://169.254.169.254/latest.mp3" }),
      enabled,
    );
    expect(unhosted.status).toBe(404);

    expect(outbound).not.toHaveBeenCalled();
  });

  it("enriches for the owner through the one fixed Gemini request", async () => {
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(Response.json({
        candidates: [{
          content: {
            parts: [{ text: JSON.stringify({ title: "Owner enriched" }) }],
          },
        }],
      }))
    );

    const response = await worker.fetch(
      enrichRequest({
        file: "voice-memo.mp3",
        url: "http://169.254.169.254/latest/meta-data/",
        model: "another-model",
      }),
      enabled,
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text).data.title).toBe("Owner enriched");
    expect(text).not.toContain(OWNER_TOKEN);
    expect(text).not.toContain(API_KEY);

    expect(outbound).toHaveBeenCalledTimes(1);
    const [url, init] = outbound.mock.calls[0];
    expect(String(url)).toBe(GEMINI_ENDPOINT);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-goog-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBeNull();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(String(init?.body)).not.toContain("169.254.169.254");

    // The public page is still the deterministic one.
    const page = await worker.fetch(
      new Request(`${BASE}/api/page?file=voice-memo.mp3`),
      enabled,
    );
    expect((await page.json<{ title: string }>()).title).toBe(
      "Voice memo: offline-first ideas",
    );
    expect(outbound).toHaveBeenCalledTimes(1);
  });
});
