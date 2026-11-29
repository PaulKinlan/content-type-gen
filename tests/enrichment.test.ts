import { copyFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  GEMINI_MAX_OUTPUT_TOKENS,
  geminiEnricher,
  MAX_ENRICHED_CHAPTER_LABEL_LENGTH,
  MAX_ENRICHED_CHAPTERS,
  MAX_ENRICHED_DESCRIPTION_LENGTH,
  MAX_ENRICHED_TITLE_LENGTH,
  MAX_METADATA_BYTES,
} from "../lib/enrich-gemini.ts";
import { type PageData } from "../lib/generate.ts";
import { type MediaProbe } from "../lib/probe.ts";
import { createHandler } from "../server.ts";
import { makeTempDir, readBytes, removeDir, VOICE_MEMO } from "./helpers.ts";

const BASE = "http://127.0.0.1:8080";
const API_KEY = "mock-api-key-not-a-credential";
const OWNER_TOKEN = "mock-owner-token-not-a-credential";
const GEMINI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash:generateContent";

const probe: MediaProbe = {
  path: `/media/${"m".repeat(20_000)}.mp3`,
  kind: "audio",
  durationSec: 60,
  width: null,
  height: null,
  codec: "mp3",
  container: "mp3",
  sizeBytes: 100,
  metadataTitle: null,
  metadataPrompt: null,
};

const page: PageData = {
  durationSec: 60,
  slug: "media",
  mediaPath: "/media/media.mp3",
  kind: "audio",
  title: "Offline title",
  description: "Offline description",
  chapters: [{ t: 0, label: "Offline chapter" }],
  transcript: "Transcript",
  transcriptCues: [],
  related: [],
  sourcePrompt: "p".repeat(20_000),
  generatedAt: new Date(0).toISOString(),
};

function geminiResponse(output: unknown): Response {
  return Response.json({
    candidates: [{
      content: { parts: [{ text: JSON.stringify(output) }] },
    }],
  });
}

async function handlerFixture(fetcher: typeof fetch) {
  const mediaDir = await makeTempDir();
  await copyFile(VOICE_MEMO, `${mediaDir}/voice-memo.mp3`);
  return {
    mediaDir,
    handler: createHandler({
      mediaDir,
      generatedAt: new Date(0).toISOString(),
      enrichment: {
        enabled: true,
        token: OWNER_TOKEN,
        apiKey: API_KEY,
        fetcher,
      },
    }),
  };
}

function jsonRequest(
  path: string,
  body: unknown,
  token = OWNER_TOKEN,
): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe("Gemini enrichment", () => {
  it("uses a fixed header-authenticated bounded request and output", async () => {
    let calledUrl = "";
    let calledInit: RequestInit | undefined;
    const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
      calledUrl = String(input);
      calledInit = init;
      return Promise.resolve(geminiResponse({
        title: "T".repeat(MAX_ENRICHED_TITLE_LENGTH + 50),
        description: "D".repeat(MAX_ENRICHED_DESCRIPTION_LENGTH + 50),
        chapters: Array.from(
          { length: MAX_ENRICHED_CHAPTERS + 5 },
          (_, index) => ({
            t: index * 4,
            label: "L".repeat(MAX_ENRICHED_CHAPTER_LABEL_LENGTH + 50),
          }),
        ),
      }));
    }) as typeof fetch;

    const result = await geminiEnricher({ apiKey: API_KEY, fetcher })(
      page,
      probe,
    );
    expect(calledUrl).toBe(GEMINI_ENDPOINT);
    expect(calledUrl).not.toContain(API_KEY);
    expect(new URL(calledUrl).search).toBe("");
    const headers = new Headers(calledInit?.headers);
    expect(headers.get("x-goog-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBeNull();
    const body = JSON.parse(String(calledInit?.body));
    expect(body.generationConfig.maxOutputTokens).toBe(
      GEMINI_MAX_OUTPUT_TOKENS,
    );
    const sentPrompt = body.contents[0].parts[0].text as string;
    expect(new TextEncoder().encode(sentPrompt).byteLength).toBeLessThan(
      MAX_METADATA_BYTES + 700,
    );
    expect(result.title).toHaveLength(MAX_ENRICHED_TITLE_LENGTH);
    expect(result.description).toHaveLength(MAX_ENRICHED_DESCRIPTION_LENGTH);
    expect(result.chapters).toHaveLength(MAX_ENRICHED_CHAPTERS);
    expect(
      result.chapters.every((chapter) =>
        chapter.label.length === MAX_ENRICHED_CHAPTER_LABEL_LENGTH &&
        chapter.t <= probe.durationSec
      ),
    ).toBe(true);
  });

  it("falls back on timeout and oversized responses without leaking", async () => {
    let observedAbort = false;
    const hangingFetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          observedAbort = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }) as typeof fetch;
    const timedOut = await geminiEnricher({
      apiKey: API_KEY,
      fetcher: hangingFetch,
      timeoutMs: 5,
    })(page, probe);
    expect(observedAbort).toBe(true);
    expect(timedOut).toEqual(page);

    const oversizedFetch = (() =>
      Promise.resolve(
        new Response("x".repeat(65), {
          headers: { "content-length": "65" },
        }),
      )) as typeof fetch;
    const oversized = await geminiEnricher({
      apiKey: API_KEY,
      fetcher: oversizedFetch,
      maxResponseBytes: 64,
    })(page, probe);
    expect(oversized).toEqual(page);

    // The same cap holds when the provider does not declare a length: a
    // well-formed answer that would otherwise be used is dropped once the
    // stream itself passes the limit.
    const wellFormed = JSON.stringify({
      candidates: [{
        content: { parts: [{ text: JSON.stringify({ title: "Too big" }) }] },
      }],
    });
    expect(wellFormed.length).toBeGreaterThan(64);
    const undeclaredFetch = (() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(wellFormed));
              controller.close();
            },
          }),
        ),
      )) as typeof fetch;
    const undeclared = await geminiEnricher({
      apiKey: API_KEY,
      fetcher: undeclaredFetch,
      maxResponseBytes: 64,
    })(page, probe);
    expect(undeclared).toEqual(page);
    // With room to spare, the very same answer is applied.
    const accepted = await geminiEnricher({
      apiKey: API_KEY,
      fetcher: undeclaredFetch,
    })(page, probe);
    expect(accepted.title).toBe("Too big");
  });

  it("owner enrichment is POST-only, gated, authenticated, and isolated", async () => {
    let fetchCalls = 0;
    const calledUrls: string[] = [];
    const fetcher = ((input: string | URL | Request) => {
      fetchCalls++;
      calledUrls.push(String(input));
      return Promise.resolve(geminiResponse({ title: "Owner enriched" }));
    }) as typeof fetch;
    const { mediaDir, handler } = await handlerFixture(fetcher);
    try {
      const publicRequests = [
        new Request(`${BASE}/p/dm9pY2UtbWVtby5tcDM`),
        new Request(`${BASE}/api/page?file=voice-memo.mp3`),
        jsonRequest("/api/generate", { file: "voice-memo.mp3" }),
      ];
      for (const request of publicRequests) {
        expect((await handler(request)).status).toBe(200);
      }
      const uploadForm = new FormData();
      uploadForm.append(
        "media",
        new File(
          [await readBytes(VOICE_MEMO)],
          "ordinary-upload.mp3",
          { type: "audio/mpeg" },
        ),
      );
      expect(
        (await handler(
          new Request(`${BASE}/api/upload`, {
            method: "POST",
            body: uploadForm,
          }),
        )).status,
      ).toBe(200);
      expect(fetchCalls).toBe(0);

      const get = await handler(new Request(`${BASE}/api/enrich`));
      expect(get.status).toBe(405);
      expect(get.headers.get("allow")).toBe("POST");
      expect(fetchCalls).toBe(0);

      for (const token of ["wrong", ""]) {
        const response = await handler(
          jsonRequest("/api/enrich", { file: "voice-memo.mp3" }, token),
        );
        expect(response.status).toBe(401);
        const text = await response.text();
        expect(text).not.toContain(OWNER_TOKEN);
        expect(text).not.toContain(API_KEY);
      }
      expect(fetchCalls).toBe(0);

      const enriched = await handler(
        jsonRequest("/api/enrich", { file: "voice-memo.mp3" }),
      );
      expect(enriched.status).toBe(200);
      const enrichedText = await enriched.text();
      expect(JSON.parse(enrichedText).data.title).toBe("Owner enriched");
      expect(enrichedText).not.toContain(OWNER_TOKEN);
      expect(enrichedText).not.toContain(API_KEY);
      expect(fetchCalls).toBe(1);

      // Enrichment is never inserted into the public deterministic cache.
      const publicPage = await handler(
        new Request(`${BASE}/api/page?file=voice-memo.mp3`),
      );
      expect((await publicPage.json()).title).toBe(
        "Voice memo: offline-first ideas",
      );
      expect(fetchCalls).toBe(1);

      // The caller cannot steer the outbound request: extra fields naming a
      // URL, model, or headers are ignored, and unhosted or traversing media
      // names never reach the provider at all.
      const steered = await handler(
        jsonRequest("/api/enrich", {
          file: "voice-memo.mp3",
          url: "http://169.254.169.254/latest/meta-data/",
          endpoint: "http://127.0.0.1:1/",
          model: "another-model",
          headers: { "x-goog-api-key": "caller-key" },
        }),
      );
      expect(steered.status).toBe(200);
      expect(fetchCalls).toBe(2);
      for (
        const file of [
          "missing.mp3",
          "../server.ts",
          "http://169.254.169.254/x.mp3",
          "https://attacker.example/a.mp3",
        ]
      ) {
        const response = await handler(jsonRequest("/api/enrich", { file }));
        expect(response.status, file).toBe(404);
      }
      expect(fetchCalls).toBe(2);
      expect(new Set(calledUrls)).toEqual(new Set([GEMINI_ENDPOINT]));

      const foreign = await handler(
        new Request(`${BASE}/api/enrich`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${OWNER_TOKEN}`,
            origin: "https://attacker.example",
          },
          body: JSON.stringify({ file: "voice-memo.mp3" }),
        }),
      );
      expect(foreign.status).toBe(403);
      expect(fetchCalls).toBe(2);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("defaults disabled and bounds requests before fetch", async () => {
    let fetchCalls = 0;
    const fetcher = (() => {
      fetchCalls++;
      return Promise.resolve(geminiResponse({ title: "unexpected" }));
    }) as typeof fetch;
    const mediaDir = await makeTempDir();
    await copyFile(VOICE_MEMO, `${mediaDir}/voice-memo.mp3`);
    try {
      const disabled = createHandler({ mediaDir });
      expect(
        (await disabled(jsonRequest("/api/enrich", { file: "voice-memo.mp3" })))
          .status,
      ).toBe(404);

      const unavailable = createHandler({
        mediaDir,
        enrichment: { enabled: true, token: OWNER_TOKEN },
      });
      expect(
        (await unavailable(
          jsonRequest("/api/enrich", { file: "voice-memo.mp3" }),
        )).status,
      ).toBe(503);

      const bounded = createHandler({
        mediaDir,
        maxPromptBytes: 4,
        maxEnrichmentRequestBytes: 80,
        enrichment: {
          enabled: true,
          token: OWNER_TOKEN,
          apiKey: API_KEY,
          fetcher,
        },
      });
      const prompt = await bounded(
        jsonRequest("/api/enrich", { file: "voice-memo.mp3", prompt: "12345" }),
      );
      expect(prompt.status).toBe(413);
      expect((await prompt.json()).error).toMatch(/prompt too large/);

      const request = await bounded(
        jsonRequest("/api/enrich", {
          file: "voice-memo.mp3",
          padding: "x".repeat(200),
        }),
      );
      expect(request.status).toBe(413);
      expect((await request.json()).error).toMatch(/request too large/);

      // A body larger than the cap is refused even when its declared length
      // is missing: the stream itself is counted.
      const streamed = await bounded(
        new Request(`${BASE}/api/enrich`, {
          method: "POST",
          headers: { authorization: `Bearer ${OWNER_TOKEN}` },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    file: "voice-memo.mp3",
                    padding: "x".repeat(200),
                  }),
                ),
              );
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit),
      );
      expect(streamed.status).toBe(413);

      const malformed = await bounded(
        new Request(`${BASE}/api/enrich`, {
          method: "POST",
          headers: { authorization: `Bearer ${OWNER_TOKEN}` },
          body: "{not json",
        }),
      );
      expect(malformed.status).toBe(400);
      expect(fetchCalls).toBe(0);
    } finally {
      await removeDir(mediaDir);
    }
  });
});
