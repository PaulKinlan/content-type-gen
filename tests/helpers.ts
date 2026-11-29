import {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The committed sample that carries both title and description tags. */
export const VOICE_MEMO = "docs/media/voice-memo.mp3";
export const OGV_FIXTURE = "tests/fixtures/extensionless-video.ogv";

export async function makeTempDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "content-type-gen-"));
}

export async function removeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/** File contents as a plain Uint8Array, so equality checks ignore Buffer. */
export async function readBytes(
  path: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await readFile(path));
}

export async function listDir(path: string): Promise<string[]> {
  return (await readdir(path)).sort();
}

/**
 * Filenames that differ only by case cannot coexist on a case-insensitive
 * filesystem (the macOS default). Returns the subset of `files` that can all
 * exist at once in `directory`.
 */
export async function coexistingFiles(
  directory: string,
  files: string[],
): Promise<string[]> {
  const probe = join(directory, "case-probe.tmp");
  await writeFile(probe, "");
  const caseSensitive = await access(join(directory, "CASE-PROBE.TMP")).then(
    () => false,
    () => true,
  );
  await rm(probe);
  if (caseSensitive) return files;
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = file.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
