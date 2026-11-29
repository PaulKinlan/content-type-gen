import { access, copyFile, mkdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { fileNameFor } from "../extension/file-name.js";
import { FAVICON_HREF } from "../lib/favicon.ts";
import { pageRouteForFile } from "../lib/route.ts";
import { createHandler, nodeListener } from "../server.ts";
import {
  coexistingFiles,
  listDir,
  makeTempDir,
  OGV_FIXTURE,
  readBytes,
  removeDir,
  VOICE_MEMO,
} from "./helpers.ts";

const BASE = "http://127.0.0.1:8080";

async function fixtureHandler(
  options: Parameters<typeof createHandler>[0] = {},
) {
  const mediaDir = await makeTempDir();
  await copyFile(VOICE_MEMO, `${mediaDir}/voice-memo.mp3`);
  return {
    mediaDir,
    handler: createHandler({ mediaDir, ...options }),
  };
}

function uploadRequest(
  bytes: BlobPart,
  name = "uploaded-demo.mp3",
  type = "audio/mpeg",
  prompt?: string,
  headers?: HeadersInit,
): Request {
  const form = new FormData();
  form.append("media", new File([bytes], name, { type }));
  if (prompt !== undefined) form.append("prompt", prompt);
  return new Request(`${BASE}/api/upload`, {
    method: "POST",
    body: form,
    headers,
  });
}

describe("server", () => {
  it("renders pages and JSON", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const index = await handler(new Request(`${BASE}/`));
      expect(index.status).toBe(200);
      const indexHtml = await index.text();
      expect(indexHtml).toContain("voice-memo.mp3");
      expect(indexHtml).toContain(`rel="icon" href="${FAVICON_HREF}"`);

      const page = await handler(
        new Request(`${BASE}/p/${pageRouteForFile("voice-memo.mp3")}`),
      );
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).toContain("Voice memo: offline-first ideas");
      expect(html).toContain("transcript-cue");
      expect(html).toContain(`rel="icon" href="${FAVICON_HREF}"`);
      expect(html).toContain('href="/#how"');
      expect(html).toContain('href="/"');

      const json = await handler(
        new Request(`${BASE}/api/page?file=voice-memo.mp3`),
      );
      expect(json.status).toBe(200);
      expect((await json.json()).kind).toBe("audio");
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("page routes cannot collide across extensions or filename case", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    const allFiles = ["clip.mp3", "clip.wav", "Clip.mp3", "CLIP.MP3"];
    try {
      const files = await coexistingFiles(mediaDir, allFiles);
      expect(files.length).toBeGreaterThanOrEqual(2);
      for (const file of files) {
        await copyFile(VOICE_MEMO, `${mediaDir}/${file}`);
      }

      const index = await (await handler(new Request(`${BASE}/`))).text();
      for (const file of files) {
        const route = pageRouteForFile(file);
        expect(index).toContain(`href="/p/${route}">${file}</a>`);
        const response = await handler(new Request(`${BASE}/p/${route}`));
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain(`src="/media/${encodeURIComponent(file)}"`);
      }

      expect(new Set(allFiles.map(pageRouteForFile)).size).toBe(
        allFiles.length,
      );
      expect(
        (await handler(new Request(`${BASE}/p/not+a+valid+route`))).status,
      ).toBe(404);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("media supports closed, open, and suffix ranges", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const bytes = await readBytes(VOICE_MEMO);
      const requestRange = (range: string) =>
        handler(
          new Request(`${BASE}/media/voice-memo.mp3`, { headers: { range } }),
        );

      const closed = await requestRange("bytes=10-19");
      expect(closed.status).toBe(206);
      expect(new Uint8Array(await closed.arrayBuffer())).toEqual(
        bytes.slice(10, 20),
      );
      expect(closed.headers.get("content-range")).toBe(
        `bytes 10-19/${bytes.length}`,
      );

      const open = await requestRange(`bytes=${bytes.length - 12}-`);
      expect(open.status).toBe(206);
      expect(new Uint8Array(await open.arrayBuffer())).toEqual(
        bytes.slice(-12),
      );

      const suffix = await requestRange("bytes=-9");
      expect(suffix.status).toBe(206);
      expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(
        bytes.slice(-9),
      );
      expect(suffix.headers.get("content-range")).toBe(
        `bytes ${bytes.length - 9}-${bytes.length - 1}/${bytes.length}`,
      );

      const oversizedSuffix = await requestRange(`bytes=-${bytes.length + 50}`);
      expect(oversizedSuffix.status).toBe(206);
      expect((await oversizedSuffix.arrayBuffer()).byteLength).toBe(
        bytes.length,
      );

      for (
        const value of [
          `bytes=${bytes.length}-`,
          "bytes=20-10",
          "bytes=-0",
        ]
      ) {
        const response = await requestRange(value);
        expect(response.status).toBe(416);
        expect(response.headers.get("content-range")).toBe(
          `bytes */${bytes.length}`,
        );
      }

      // Invalid syntax and unsupported multiple ranges may be ignored per RFC 9110.
      expect((await requestRange("items=0-2")).status).toBe(200);
      expect((await requestRange("bytes=0-2,5-7")).status).toBe(200);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("upload validates and hosts an MP3", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const bytes = await readBytes(VOICE_MEMO);
      const upload = await handler(
        uploadRequest(bytes, "uploaded-demo.mp3", "audio/mpeg", "Field notes"),
      );
      const result = await upload.json();
      expect(upload.status).toBe(200);
      expect(result.pageUrl).toBe(`/p/${pageRouteForFile(result.file)}`);
      expect(result.file).toBe("uploaded-demo.mp3");

      const page = await handler(new Request(`${BASE}${result.pageUrl}`));
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<audio id="media"');
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("video/ogg named .ogg is normalized and accepted as OGV", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const extensionResponse = new Response(null, {
        headers: { "content-type": "video/ogg" },
      });
      const file = fileNameFor(
        extensionResponse,
        "https://media.example/extensionless-video.ogg",
      );
      expect(file).toBe("extensionless-video.ogv");

      const bytes = await readBytes(OGV_FIXTURE);
      const response = await handler(
        uploadRequest(bytes, file, "video/ogg"),
      );
      const result = await response.json();
      expect(response.status).toBe(200);
      expect(result.file).toBe(file);
      expect(result.pageUrl).toBe(`/p/${pageRouteForFile(file)}`);

      const page = await handler(new Request(`${BASE}${result.pageUrl}`));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('<video id="media"');
      expect(html).toContain(`src="/media/${file}"`);

      const media = await handler(new Request(`${BASE}/media/${file}`));
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type")).toBe("video/ogg");
      expect(new Uint8Array(await media.arrayBuffer())).toEqual(bytes);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("upload never overwrites a colliding media filename", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const original = await readBytes(`${mediaDir}/voice-memo.mp3`);
      const response = await handler(
        uploadRequest(original, "voice-memo.mp3"),
      );
      const result = await response.json();
      expect(response.status).toBe(200);
      expect(result.file).toBe("voice-memo-2.mp3");
      expect(result.pageUrl).toBe(`/p/${pageRouteForFile(result.file)}`);
      expect(await readBytes(`${mediaDir}/voice-memo.mp3`)).toEqual(original);
      expect(await readBytes(`${mediaDir}/voice-memo-2.mp3`)).toEqual(original);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("fake media rejects without persistence and cleans temporary files", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const response = await handler(
        uploadRequest("plain text is not an mp3", "fake.mp3", "audio/mpeg"),
      );
      expect(response.status).toBe(415);
      expect((await response.json()).error).toMatch(/not valid media/);
      expect(await listDir(mediaDir)).toEqual(["voice-memo.mp3"]);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("multipart request, media file, and prompt limits are enforced", async () => {
    const bytes = await readBytes(VOICE_MEMO);

    const requestFixture = await fixtureHandler({ maxRequestBytes: 100 });
    try {
      const response = await requestFixture.handler(uploadRequest(bytes));
      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/request too large/);
    } finally {
      await removeDir(requestFixture.mediaDir);
    }

    const fileFixture = await fixtureHandler({
      maxRequestBytes: bytes.length + 10_000,
      maxFileBytes: bytes.length - 1,
    });
    try {
      const response = await fileFixture.handler(uploadRequest(bytes));
      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/file too large/);
    } finally {
      await removeDir(fileFixture.mediaDir);
    }

    const promptFixture = await fixtureHandler({
      maxRequestBytes: bytes.length + 10_000,
      maxPromptBytes: 4,
    });
    try {
      const response = await promptFixture.handler(
        uploadRequest(bytes, "prompt.mp3", "audio/mpeg", "12345"),
      );
      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/prompt too large/);
      expect(await listDir(promptFixture.mediaDir)).toEqual(["voice-memo.mp3"]);
    } finally {
      await removeDir(promptFixture.mediaDir);
    }
  });

  it("API CORS permits loopback origins without wildcarding mutations", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      const bytes = await readBytes(VOICE_MEMO);
      const allowed = await handler(
        uploadRequest(bytes, "cors.mp3", "audio/mpeg", undefined, {
          origin: "http://localhost:3000",
        }),
      );
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:3000",
      );
      expect(allowed.headers.get("access-control-allow-origin")).not.toContain(
        "*",
      );

      const capabilityResponse = await handler(
        new Request(`${BASE}/api/upload-capability`),
      );
      expect(capabilityResponse.status).toBe(200);
      const { capability } = await capabilityResponse.json();
      const extensionUpload = await handler(
        uploadRequest(bytes, "extension.mp3", "audio/mpeg", undefined, {
          origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
          "x-content-type-gen-capability": capability,
        }),
      );
      expect(extensionUpload.status).toBe(200);
      expect(extensionUpload.headers.get("access-control-allow-origin"))
        .toBeNull();

      const denied = await handler(
        uploadRequest(bytes, "foreign.mp3", "audio/mpeg", undefined, {
          origin: "https://attacker.example",
        }),
      );
      expect(denied.status).toBe(403);
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
      // The foreign-origin upload must not have been persisted.
      await expect(access(`${mediaDir}/foreign.mp3`)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const wrongHost = await handler(new Request("http://example.test/"));
      expect(wrongHost.status).toBe(403);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("rejects traversal, absent media, and non-media uploads", async () => {
    const { mediaDir, handler } = await fixtureHandler();
    try {
      expect(
        (await handler(new Request(`${BASE}/api/page?file=../server.ts`)))
          .status,
      ).toBe(404);
      expect(
        (await handler(new Request(`${BASE}/api/page?file=missing.mp3`)))
          .status,
      ).toBe(404);
      expect(
        (await handler(uploadRequest("nope", "notes.txt", "text/plain")))
          .status,
      ).toBe(415);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("serves only files inside the media and public directories", async () => {
    const root = await makeTempDir();
    const mediaDir = `${root}/media`;
    const publicDir = `${root}/public`;
    try {
      await mkdir(mediaDir);
      await mkdir(publicDir);
      await copyFile(VOICE_MEMO, `${mediaDir}/voice-memo.mp3`);
      await writeFile(`${publicDir}/page.html`, "<p>public</p>");
      await writeFile(`${root}/secret.txt`, "outside both directories");
      const handler = createHandler({ mediaDir, publicDir });

      const page = await handler(new Request(`${BASE}/page.html`));
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await page.text()).toBe("<p>public</p>");

      for (
        const path of [
          "/secret.txt",
          "/..%2fsecret.txt",
          "/%2e%2e/secret.txt",
          "/media/..%2fsecret.txt",
          "/media/..%2f..%2fsecret.txt",
          "/media/%zz.mp3",
          "/media/missing.mp3",
          "/media/",
          "/nope.html",
        ]
      ) {
        const response = await handler(new Request(`${BASE}${path}`));
        expect(response.status, path).toBe(404);
        expect(await response.text(), path).not.toContain("outside");
      }
    } finally {
      await removeDir(root);
    }
  });

  it("escapes hosted filenames in the index", async () => {
    const mediaDir = await makeTempDir();
    try {
      await copyFile(VOICE_MEMO, `${mediaDir}/a&b.mp3`);
      const handler = createHandler({ mediaDir });
      const html = await (await handler(new Request(`${BASE}/`))).text();
      expect(html).toContain(">a&amp;b.mp3</a>");
      expect(html).toContain(`href="/media/${encodeURIComponent("a&b.mp3")}"`);
    } finally {
      await removeDir(mediaDir);
    }
  });

  it("answers real HTTP requests through the node:http adapter", async () => {
    const { mediaDir, handler } = await fixtureHandler({
      instanceId: "adapter-test",
    });
    const server = createServer(nodeListener(handler));
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        ok: true,
        instanceId: "adapter-test",
      });

      const head = await fetch(`${base}/`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      const bytes = await readBytes(VOICE_MEMO);
      const form = new FormData();
      form.append(
        "media",
        new File([bytes], "over-http.mp3", { type: "audio/mpeg" }),
      );
      const upload = await fetch(`${base}/api/upload`, {
        method: "POST",
        body: form,
      });
      expect(upload.status).toBe(200);
      expect((await upload.json()).file).toBe("over-http.mp3");

      const range = await fetch(`${base}/media/over-http.mp3`, {
        headers: { range: "bytes=0-3" },
      });
      expect(range.status).toBe(206);
      expect(new Uint8Array(await range.arrayBuffer())).toEqual(
        bytes.slice(0, 4),
      );

      // A request that reaches the loopback socket under another hostname
      // (DNS rebinding) is refused on its Host header.
      const reboundStatus = await new Promise<number | undefined>(
        (resolve, reject) => {
          httpRequest({
            host: "127.0.0.1",
            port,
            path: "/api/health",
            headers: { host: "attacker.example" },
          }, (response) => {
            response.resume();
            resolve(response.statusCode);
          }).on("error", reject).end();
        },
      );
      expect(reboundStatus).toBe(403);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await removeDir(mediaDir);
    }
  });
});
