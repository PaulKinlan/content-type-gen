// lib/media.ts — runtime-neutral media types, limits, and filename rules.
// Nothing here touches a filesystem or a process, so the same module is used by
// the local Node server, the pregeneration CLI, and the Cloudflare Worker.
import { basename, extname } from "node:path";

export const MAX_MEDIA_TITLE_BYTES = 512;
export const MAX_MEDIA_PROMPT_BYTES = 16 * 1024;
export const MAX_MEDIA_FILENAME_BYTES = 512;

export const MEDIA_EXTENSIONS = [
  ".mp4",
  ".webm",
  ".mov",
  ".m4v",
  ".ogv",
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".opus",
  ".aac",
];

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".aac": "audio/aac",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

export type MediaKind = "video" | "audio";

export interface MediaProbe {
  path: string;
  kind: MediaKind;
  durationSec: number;
  width: number | null;
  height: number | null;
  codec: string | null;
  container: string | null;
  sizeBytes: number;
  /** A title tag suitable for the generated page heading. */
  metadataTitle: string | null;
  /** A comment/description/title tag if present in the file metadata. */
  metadataPrompt: string | null;
}

export class FfprobeUnavailableError extends Error {
  constructor() {
    super("ffprobe is required to validate uploads");
    this.name = "FfprobeUnavailableError";
  }
}

/** The named media file is not hosted. Reported to clients as a 404. */
export class MediaNotFoundError extends Error {
  constructor(message = "media not found") {
    super(message);
    this.name = "MediaNotFoundError";
  }
}

export function contentType(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function mediaKind(path: string): MediaKind | null {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (["mp4", "webm", "mov", "m4v", "ogv"].includes(ext)) return "video";
  if (["mp3", "m4a", "wav", "ogg", "opus", "aac"].includes(ext)) {
    return "audio";
  }
  return null;
}

/**
 * True only for a bare filename with a supported media extension. Anything
 * containing a path separator is rejected, which is what keeps request-supplied
 * names from escaping the media directory.
 */
export function isMediaFilename(file: string): boolean {
  return basename(file) === file && !/[\\/\0]/.test(file) &&
    MEDIA_EXTENSIONS.includes(extname(file).toLowerCase());
}

export function boundedMetadata(
  value: string | undefined,
  maximumBytes: number,
): string | null {
  if (!value) return null;
  const bytes = new TextEncoder().encode(value);
  const bounded = bytes.byteLength <= maximumBytes
    ? value
    : new TextDecoder().decode(bytes.slice(0, maximumBytes));
  return bounded.trim() || null;
}
