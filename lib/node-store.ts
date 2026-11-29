// lib/node-store.ts — MediaStore backed by a local directory and ffprobe.
// This is what makes the local server able to accept uploads: every upload is
// written to a temporary file, verified by ffprobe, and only then linked into
// place under a name that cannot collide with existing media.
import { randomUUID } from "node:crypto";
import { link, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import {
  type MediaStore,
  rangeResponse,
  RequestError,
  type UploadStore,
} from "./handler.ts";
import {
  contentType,
  isMediaFilename,
  type MediaKind,
  MediaNotFoundError,
} from "./media.ts";
import { probeMedia, validateMediaFile } from "./probe.ts";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

async function persistWithoutOverwrite(
  mediaDir: string,
  tempPath: string,
  requestedName: string,
): Promise<string> {
  const extension = extname(requestedName);
  const stem = requestedName.slice(0, -extension.length);
  for (let sequence = 1; sequence < 10_000; sequence++) {
    const candidate = sequence === 1
      ? requestedName
      : `${stem}-${sequence}${extension}`;
    try {
      // A hard link fails atomically if the name exists, so two concurrent
      // uploads can never claim the same filename.
      await link(tempPath, join(mediaDir, candidate));
      return candidate;
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      throw error;
    }
  }
  throw new RequestError(409, "could not allocate upload filename");
}

export interface NodeStoreOptions {
  mediaDir: string;
  publicDir: string;
}

export function createNodeStore(options: NodeStoreOptions): MediaStore {
  const { mediaDir } = options;
  const publicRoot = resolve(options.publicDir);

  const uploads: UploadStore = {
    async save(name: string, bytes: Uint8Array, kind: MediaKind) {
      const tempPath = join(mediaDir, `.upload-${randomUUID()}.tmp`);
      try {
        await writeFile(tempPath, bytes, { flag: "wx" });
        if (!await validateMediaFile(tempPath, kind)) {
          throw new RequestError(415, "file content is not valid media");
        }
        return await persistWithoutOverwrite(mediaDir, tempPath, name);
      } finally {
        await rm(tempPath, { force: true }).catch(() => {});
      }
    },
    async remove(file: string) {
      if (!isMediaFilename(file)) return;
      await rm(join(mediaDir, file), { force: true });
    },
  };

  return {
    uploads,

    async list() {
      try {
        const entries = await readdir(mediaDir, { withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile() && isMediaFilename(entry.name))
          .map((entry) => entry.name)
          .sort();
      } catch (error) {
        if (errorCode(error) === "ENOENT") throw new MediaNotFoundError();
        throw error;
      }
    },

    async probe(file: string) {
      try {
        return await probeMedia(join(mediaDir, file));
      } catch (error) {
        if (errorCode(error) === "ENOENT") throw new MediaNotFoundError();
        throw error;
      }
    },

    async media(file: string, request: Request) {
      if (!isMediaFilename(file)) {
        return new Response("not found", { status: 404 });
      }
      const path = join(mediaDir, file);
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = new Uint8Array(await readFile(path));
      } catch {
        return new Response("not found", { status: 404 });
      }
      return rangeResponse(
        bytes,
        contentType(path),
        request.headers.get("range"),
      );
    },

    async asset(pathname: string) {
      const staticPath = resolve(publicRoot, pathname.replace(/^\/+/, ""));
      // The URL parser already collapses dot segments; this is a second,
      // independent guarantee that nothing outside publicDir is ever read.
      if (!staticPath.startsWith(publicRoot + sep)) return null;
      try {
        return new Response(new Uint8Array(await readFile(staticPath)), {
          headers: { "content-type": contentType(staticPath) },
        });
      } catch {
        return null;
      }
    },
  };
}
