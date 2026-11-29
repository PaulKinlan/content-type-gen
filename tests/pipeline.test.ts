import { execFile } from "node:child_process";
import { access, copyFile, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { FAVICON_HREF } from "../lib/favicon.ts";
import { generatePage } from "../lib/generate-file.ts";
import { renderPage } from "../lib/page.ts";
import {
  ffprobeExecutable,
  mediaKind,
  probeMedia,
  validateMediaFile,
} from "../lib/probe.ts";
import { fileForPageRoute, pageRouteForFile } from "../lib/route.ts";
import {
  coexistingFiles,
  makeTempDir,
  removeDir,
  VOICE_MEMO,
} from "./helpers.ts";

const run = promisify(execFile);

describe("pipeline", () => {
  it("probe reads ffprobe media metadata", async () => {
    expect(ffprobeExecutable(" /opt/media tools/ffprobe ")).toBe(
      "/opt/media tools/ffprobe",
    );
    expect(ffprobeExecutable("")).toBe("ffprobe");
    expect(mediaKind("memo.MP3")).toBe("audio");
    expect(mediaKind("talk.mp4")).toBe("video");
    expect(mediaKind("extensionless-video.ogv")).toBe("video");
    expect(mediaKind("notes.txt")).toBeNull();
    const probe = await probeMedia(VOICE_MEMO);
    expect(probe.kind).toBe("audio");
    expect(probe.durationSec).toBeGreaterThan(11);
    expect(probe.metadataTitle).toBe("Voice memo: offline-first ideas");
    expect(probe.metadataPrompt).toContain("to-do list app");
    expect(await validateMediaFile(VOICE_MEMO, "audio")).toBe(true);
    expect(await validateMediaFile(VOICE_MEMO, "video")).toBe(false);
  });

  it("generator returns every page field without an external AI", async () => {
    const page = await generatePage(VOICE_MEMO);
    expect(page.slug).toBe(pageRouteForFile("voice-memo.mp3"));
    expect(page.title).toBe("Voice memo: offline-first ideas");
    expect(page.description).toContain("to-do list app");
    expect(page.chapters).toHaveLength(2);
    expect(page.transcriptCues).toHaveLength(page.chapters.length);
    expect(page.transcript).toContain("to-do list app");
    expect(page.related).toEqual([
      { label: "How it was generated", href: "/#how" },
      { label: "All media", href: "/" },
    ]);
  });

  it("page routes preserve complete filename identity", () => {
    const files = ["clip.mp3", "clip.wav", "Clip.mp3", "CLIP.MP3", "café.ogg"];
    const routes = files.map(pageRouteForFile);
    expect(new Set(routes).size).toBe(files.length);
    expect(routes.map(fileForPageRoute)).toEqual(files);
    expect(fileForPageRoute("not+a+route")).toBeNull();
  });

  it("pregeneration keeps colliding stems in distinct output files", async () => {
    const mediaDir = await makeTempDir();
    const outputDir = await makeTempDir();
    try {
      const files = await coexistingFiles(mediaDir, [
        "clip.mp3",
        "clip.wav",
        "Clip.mp3",
        "CLIP.MP3",
      ]);
      expect(files.length).toBeGreaterThanOrEqual(2);
      for (const file of files) {
        await copyFile(VOICE_MEMO, `${mediaDir}/${file}`);
      }
      // Runs the real CLI the way `npm run pregenerate` does, with only the
      // variables it documents.
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        MEDIA_DIR: mediaDir,
        OUT_DIR: outputDir,
        MEDIA_BASE: "../media",
        COPY_MEDIA: "0",
        BUILD_DATE: new Date(0).toISOString(),
      };
      if (process.env.FFPROBE_PATH) env.FFPROBE_PATH = process.env.FFPROBE_PATH;
      await run(process.execPath, ["scripts/generate.ts"], { env });

      for (const file of files) {
        const html = await readFile(
          `${outputDir}/${pageRouteForFile(file)}.html`,
          "utf8",
        );
        expect(html).toContain(`src="../media/${encodeURIComponent(file)}"`);
        expect(html).toContain(`rel="icon" href="${FAVICON_HREF}"`);
        expect(html).toContain('href="./#how"');
        expect(html).toContain('href="./"');
      }
      const index = await readFile(`${outputDir}/index.html`, "utf8");
      expect(index).toContain(`rel="icon" href="${FAVICON_HREF}"`);
      expect(index).toContain('<section id="how">');
      // The legacy normalized route must not be generated.
      await expect(access(`${outputDir}/clip.html`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await removeDir(mediaDir);
      await removeDir(outputDir);
    }
  });

  it("provider seam can enrich generated data", async () => {
    const page = await generatePage(
      VOICE_MEMO,
      undefined,
      (data, probe) => ({
        ...data,
        title: `Enriched ${probe.kind}`,
      }),
      "/preview/content-type-gen/",
    );
    expect(page.title).toBe("Enriched audio");
    expect(page.related).toEqual([
      {
        label: "How it was generated",
        href: "/preview/content-type-gen/#how",
      },
      { label: "All media", href: "/preview/content-type-gen/" },
    ]);
  });

  it("renderer escapes prompts and wires seek and transcript highlighting", async () => {
    const page = await generatePage(
      VOICE_MEMO,
      undefined,
      (data) => ({
        ...data,
        title: `<unsafe>`,
      }),
    );
    const html = renderPage(page);
    expect(html).toContain("&lt;unsafe&gt;");
    expect(html).not.toContain("<unsafe>");
    expect(html).toContain(`rel="icon" href="${FAVICON_HREF}"`);
    expect(html).toContain('class="chapter"');
    expect(html).toContain('class="transcript-cue"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('addEventListener("timeupdate"');
  });
});
