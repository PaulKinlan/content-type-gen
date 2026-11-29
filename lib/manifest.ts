// The media manifest is how the Cloudflare Worker knows what ffprobe saw.
// Workers cannot spawn ffprobe, so scripts/generate.ts records each hosted
// file's probe at build time and the Worker reads that record at request time.
import {
  isMediaFilename,
  type MediaKind,
  type MediaProbe,
} from "./media.ts";

/** One hosted file: its stored name plus everything the probe reported. */
export interface ManifestEntry extends Omit<MediaProbe, "path"> {
  file: string;
}

export interface MediaManifest {
  media: ManifestEntry[];
}

export function manifestEntry(file: string, probe: MediaProbe): ManifestEntry {
  return {
    file,
    kind: probe.kind,
    durationSec: probe.durationSec,
    width: probe.width,
    height: probe.height,
    codec: probe.codec,
    container: probe.container,
    sizeBytes: probe.sizeBytes,
    metadataTitle: probe.metadataTitle,
    metadataPrompt: probe.metadataPrompt,
  };
}

function isKind(value: unknown): value is MediaKind {
  return value === "audio" || value === "video";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullable<T>(
  value: unknown,
  check: (candidate: unknown) => candidate is T,
): value is T | null {
  return value === null || check(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/**
 * Validates untyped JSON as a manifest. A malformed manifest is a build
 * mistake, so this throws instead of serving pages from half-read data.
 */
export function parseManifest(value: unknown): MediaManifest {
  const media = (value as { media?: unknown } | null)?.media;
  if (!Array.isArray(media)) {
    throw new TypeError("media manifest must have a media array");
  }
  const seen = new Set<string>();
  const entries = media.map((candidate: unknown, index): ManifestEntry => {
    const entry = (candidate ?? {}) as Record<string, unknown>;
    const { file } = entry;
    if (
      !isString(file) || !isMediaFilename(file) || seen.has(file) ||
      !isKind(entry.kind) || !isFiniteNumber(entry.durationSec) ||
      entry.durationSec < 0 || !isFiniteNumber(entry.sizeBytes) ||
      !isNullable(entry.width, isFiniteNumber) ||
      !isNullable(entry.height, isFiniteNumber) ||
      !isNullable(entry.codec, isString) ||
      !isNullable(entry.container, isString) ||
      !isNullable(entry.metadataTitle, isString) ||
      !isNullable(entry.metadataPrompt, isString)
    ) {
      throw new TypeError(`media manifest entry ${index} is invalid`);
    }
    seen.add(file);
    return {
      file,
      kind: entry.kind,
      durationSec: entry.durationSec,
      width: entry.width,
      height: entry.height,
      codec: entry.codec,
      container: entry.container,
      sizeBytes: entry.sizeBytes,
      metadataTitle: entry.metadataTitle,
      metadataPrompt: entry.metadataPrompt,
    };
  });
  return { media: entries.sort((a, b) => (a.file < b.file ? -1 : 1)) };
}
