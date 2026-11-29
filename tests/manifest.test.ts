import { readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { generatePageFromProbe } from "../lib/generate.ts";
import { manifestEntry, parseManifest } from "../lib/manifest.ts";
import { type MediaProbe } from "../lib/media.ts";
import { renderPage } from "../lib/page.ts";
import { listDir } from "./helpers.ts";

const entry = {
  file: "clip.mp3",
  kind: "audio",
  durationSec: 12,
  width: null,
  height: null,
  codec: "mp3",
  container: "mp3",
  sizeBytes: 100,
  metadataTitle: null,
  metadataPrompt: "A prompt",
};

async function committedManifest() {
  return parseManifest(
    JSON.parse(await readFile("src/media-manifest.json", "utf8")),
  );
}

describe("media manifest", () => {
  it("round-trips a probe without its local path", () => {
    const probe: MediaProbe = {
      path: "/somewhere/on/disk/clip.mp3",
      kind: "audio",
      durationSec: 12,
      width: null,
      height: null,
      codec: "mp3",
      container: "mp3",
      sizeBytes: 100,
      metadataTitle: null,
      metadataPrompt: "A prompt",
    };
    const recorded = manifestEntry("clip.mp3", probe);
    expect(recorded).toEqual(entry);
    expect(JSON.stringify(recorded)).not.toContain("/somewhere");
    expect(parseManifest({ media: [recorded] }).media).toEqual([entry]);
  });

  it("sorts entries by filename", () => {
    const parsed = parseManifest({
      media: [{ ...entry, file: "b.mp3" }, { ...entry, file: "a.mp3" }],
    });
    expect(parsed.media.map(({ file }) => file)).toEqual(["a.mp3", "b.mp3"]);
  });

  it("rejects malformed manifests instead of serving from them", () => {
    for (
      const bad of [
        null,
        {},
        { media: "clip.mp3" },
        { media: [null] },
        { media: [{ ...entry, file: "../clip.mp3" }] },
        { media: [{ ...entry, file: "notes.txt" }] },
        { media: [{ ...entry, kind: "image" }] },
        { media: [{ ...entry, durationSec: "12" }] },
        { media: [{ ...entry, durationSec: -1 }] },
        { media: [{ ...entry, sizeBytes: null }] },
        { media: [{ ...entry, width: "640" }] },
        { media: [{ ...entry, metadataPrompt: 7 }] },
        { media: [entry, entry] },
      ]
    ) {
      expect(() => parseManifest(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("describes exactly the media deployed from docs/media", async () => {
    const manifest = await committedManifest();
    expect(manifest.media.map(({ file }) => file)).toEqual(
      await listDir("docs/media"),
    );
    for (const { file, sizeBytes } of manifest.media) {
      const { size } = await stat(`docs/media/${file}`);
      expect(size, file).toBe(sizeBytes);
      // Workers Static Assets rejects files over 25 MiB.
      expect(size, file).toBeLessThanOrEqual(25 * 1024 * 1024);
    }
  });

  it("regenerates the committed static pages byte for byte", async () => {
    // The Worker builds its pages from the manifest, and docs/ was built by
    // ffprobe. If the two ever drift apart, `npm run pages` was not re-run.
    const manifest = await committedManifest();
    for (const { file, ...probe } of manifest.media) {
      const data = await generatePageFromProbe(
        { ...probe, path: `docs/media/${file}` },
        file,
        undefined,
        undefined,
        "./",
      );
      data.mediaPath = `media/${encodeURIComponent(file)}`;
      data.generatedAt = new Date(0).toISOString();
      expect(renderPage(data), file).toBe(
        await readFile(`docs/${data.slug}.html`, "utf8"),
      );
    }
  });
});
