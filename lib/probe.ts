// lib/probe.ts — media probe for Node. Reads duration/dimensions/codec via
// ffprobe when available; falls back to a metadata-free stub for page
// generation. Upload validation uses the strict probe path so unverified bytes
// are never hosted. The Cloudflare Worker cannot run ffprobe and never imports
// this module: it reads the probes that scripts/generate.ts recorded instead.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import {
  boundedMetadata,
  FfprobeUnavailableError,
  MAX_MEDIA_PROMPT_BYTES,
  MAX_MEDIA_TITLE_BYTES,
  mediaKind,
  type MediaKind,
  type MediaProbe,
} from "./media.ts";

export {
  FfprobeUnavailableError,
  MAX_MEDIA_PROMPT_BYTES,
  MAX_MEDIA_TITLE_BYTES,
  mediaKind,
  type MediaProbe,
};

/** ffprobe prints one JSON document; real files stay far below this. */
const MAX_FFPROBE_OUTPUT_BYTES = 16 * 1024 * 1024;

interface FfprobeInfo {
  format?: {
    format_name?: string;
    duration?: string;
    tags?: Record<string, string>;
  };
  streams?: Array<Record<string, unknown>>;
}

type FfprobeResult =
  | { state: "ok"; info: FfprobeInfo }
  | { state: "invalid" }
  | { state: "unavailable" };

/**
 * An explicit executable can be supplied without invoking a shell. Otherwise
 * `ffprobe` is resolved through the process PATH.
 */
export function ffprobeExecutable(
  configured = process.env.FFPROBE_PATH,
): string {
  return configured?.trim() || "ffprobe";
}

function runFfprobe(path: string): Promise<FfprobeResult> {
  return new Promise((resolve, reject) => {
    // execFile passes arguments as an array and never goes through a shell.
    execFile(
      ffprobeExecutable(),
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        path,
      ],
      {
        encoding: "utf8",
        maxBuffer: MAX_FFPROBE_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // The executable itself is missing: uploads cannot be verified.
          if (code === "ENOENT") return resolve({ state: "unavailable" });
          // ffprobe ran and rejected the file (non-zero exit, a signal, or
          // more output than any real probe produces).
          if (
            typeof code === "number" || error.signal ||
            code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ) {
            return resolve({ state: "invalid" });
          }
          return reject(error);
        }
        try {
          resolve({ state: "ok", info: JSON.parse(stdout) as FfprobeInfo });
        } catch {
          resolve({ state: "invalid" });
        }
      },
    );
  });
}

/** Strictly verifies that ffprobe found a stream matching the file extension. */
export async function validateMediaFile(
  path: string,
  expectedKind: MediaKind,
): Promise<boolean> {
  const result = await runFfprobe(path);
  if (result.state === "unavailable") throw new FfprobeUnavailableError();
  if (result.state !== "ok") return false;
  return (result.info.streams ?? []).some((stream) =>
    stream.codec_type === expectedKind && typeof stream.codec_name === "string"
  );
}

export async function probeMedia(path: string): Promise<MediaProbe> {
  const kind = mediaKind(path) ?? "video";
  const sizeBytes = (await stat(path)).size;
  const result = await runFfprobe(path);
  const info = result.state === "ok" ? result.info : null;

  let durationSec = 0;
  let width: number | null = null;
  let height: number | null = null;
  let codec: string | null = null;
  let container: string | null = null;
  let metadataTitle: string | null = null;
  let metadataPrompt: string | null = null;

  if (info) {
    container = info.format?.format_name ?? null;
    durationSec = Number(info.format?.duration ?? 0);
    const streams = info.streams ?? [];
    for (const stream of streams) {
      if (stream.codec_type === "video" && width == null) {
        width = Number(stream.width ?? 0) || null;
        height = Number(stream.height ?? 0) || null;
        codec = (stream.codec_name as string) ?? null;
      } else if (stream.codec_type === "audio" && codec == null) {
        codec = (stream.codec_name as string) ?? null;
      }
    }
    const tags = info.format?.tags ?? {};
    metadataTitle = boundedMetadata(tags.title, MAX_MEDIA_TITLE_BYTES);
    // The media-as-prompt mechanism is bounded before it reaches generation or
    // the optional owner enrichment request.
    metadataPrompt = boundedMetadata(
      tags.comment ?? tags.description ?? tags.title,
      MAX_MEDIA_PROMPT_BYTES,
    );
  }

  return {
    path,
    kind,
    durationSec,
    width,
    height,
    codec,
    container,
    sizeBytes,
    metadataTitle,
    metadataPrompt,
  };
}
