// Node entry to the generator: probe a media file on disk, then build its page.
import { basename } from "node:path";
import {
  generatePageFromProbe,
  type PageData,
  type PageEnricher,
} from "./generate.ts";
import { probeMedia } from "./probe.ts";

export async function generatePage(
  mediaPath: string,
  explicitPrompt?: string,
  enricher?: PageEnricher,
  siteBase?: string,
): Promise<PageData> {
  const probe = await probeMedia(mediaPath);
  return await generatePageFromProbe(
    probe,
    basename(mediaPath),
    explicitPrompt,
    enricher,
    siteBase,
  );
}
