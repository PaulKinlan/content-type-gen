// Real-browser evidence run: `npm run browser`. Not part of `npm test`.
//
// Drives Chromium through the local server's upload/seek/highlight flow, the
// static docs/ pages under a GitHub Pages style prefix, and the unpacked MV3
// extension. Set CHROMIUM_PATH to use a specific Chromium build; otherwise
// Playwright's own Chromium is used (`npx playwright install chromium`).
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, type Page } from "playwright";
import { FAVICON_HREF } from "../lib/favicon.ts";
import { pageRouteForFile } from "../lib/route.ts";
import { coexistingFiles, OGV_FIXTURE, VOICE_MEMO } from "./helpers.ts";

const root = process.cwd();
const artifacts = join(root, "artifacts");
const pagesDirectory = join(root, "docs");
const pagesPrefix = "/content-type-gen/";
await mkdir(artifacts, { recursive: true });

async function collectHtmlFiles(
  directory: string,
  relativeDirectory = "",
): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(join(directory, relativeDirectory), {
    withFileTypes: true,
  });
  for (const entry of entries) {
    const relativePath = relativeDirectory
      ? `${relativeDirectory}/${entry.name}`
      : entry.name;
    if (entry.isDirectory()) {
      files.push(...await collectHtmlFiles(directory, relativePath));
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      files.push(relativePath);
    }
  }
  return files.sort();
}

async function scanStaticLinks(directory: string, prefix: string) {
  const htmlFiles = await collectHtmlFiles(directory);
  const checked: Array<{ page: string; attribute: string; value: string }> = [];
  const origin = "https://pages.example";
  for (const htmlFile of htmlFiles) {
    const html = await readFile(join(directory, htmlFile), "utf8");
    if (
      html.split('rel="icon"').length !== 2 ||
      !html.includes(`rel="icon" href="${FAVICON_HREF}"`)
    ) {
      throw new Error(`${htmlFile} does not have exactly one data-URL icon`);
    }
    for (
      const match of html.matchAll(/\b(href|src)\s*=\s*(["'])(.*?)\2/gi)
    ) {
      const [, attribute, , value] = match;
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value)) continue;
      const resolved = new URL(value, `${origin}${prefix}${htmlFile}`);
      if (resolved.origin !== origin || !resolved.pathname.startsWith(prefix)) {
        throw new Error(
          `${htmlFile} ${attribute}=${JSON.stringify(value)} escapes ${prefix}`,
        );
      }
      const targetFromPrefix = decodeURIComponent(
        resolved.pathname.slice(prefix.length),
      );
      const target = !targetFromPrefix || targetFromPrefix.endsWith("/")
        ? `${targetFromPrefix}index.html`
        : targetFromPrefix;
      let targetInfo: Awaited<ReturnType<typeof stat>>;
      try {
        targetInfo = await stat(join(directory, target));
      } catch {
        throw new Error(
          `${htmlFile} ${attribute}=${JSON.stringify(value)} has no target`,
        );
      }
      if (!targetInfo.isFile()) {
        throw new Error(
          `${htmlFile} ${attribute}=${JSON.stringify(value)} is not a file`,
        );
      }
      if (resolved.hash && target.endsWith(".html")) {
        const fragment = decodeURIComponent(resolved.hash.slice(1));
        const targetHtml = await readFile(join(directory, target), "utf8");
        if (
          !targetHtml.includes(`id="${fragment}"`) &&
          !targetHtml.includes(`id='${fragment}'`)
        ) {
          throw new Error(
            `${htmlFile} ${attribute}=${
              JSON.stringify(value)
            } has no fragment target`,
          );
        }
      }
      checked.push({ page: htmlFile, attribute, value });
    }
  }
  return { htmlFiles, checked };
}

const staticLinkScan = await scanStaticLinks(pagesDirectory, pagesPrefix);
const expectedIndexHrefs = staticLinkScan.htmlFiles.filter((file) =>
  file !== "index.html"
);

async function assertExplicitFavicon(page: Page, label: string) {
  const icons = page.locator('head link[rel~="icon"]');
  if (await icons.count() !== 1) {
    throw new Error(`${label} does not expose exactly one favicon`);
  }
  const href = await icons.getAttribute("href");
  if (href !== FAVICON_HREF) {
    throw new Error(`${label} favicon is not the expected data URL`);
  }
  return href;
}

async function capturePagesIndexEvidence(
  page: Page,
  expectedUrl: string,
  artifactPath: string,
) {
  const destination = new URL(expectedUrl);
  await page.waitForURL(expectedUrl);
  await page.waitForLoadState("load");
  await page.waitForFunction(
    ({ pathname, hash, hrefs }) => {
      const hasVisibleBox = (element: Element) => {
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return box.width > 0 && box.height > 0 &&
          style.display !== "none" && style.visibility !== "hidden" &&
          Number(style.opacity) > 0;
      };
      const heading = document.querySelector("h1");
      const links = [...document.querySelectorAll<HTMLAnchorElement>(
        "main > ul a",
      )];
      return location.pathname === pathname && location.hash === hash &&
        document.readyState === "complete" &&
        document.querySelector('head link[rel~="icon"]')?.getAttribute(
            "href",
          )?.startsWith("data:image/svg+xml,") === true &&
        heading?.textContent?.trim() === "content-type-gen" &&
        Boolean(heading && hasVisibleBox(heading)) &&
        links.length === hrefs.length &&
        links.every((link, index) =>
          link.getAttribute("href") === hrefs[index] && hasVisibleBox(link)
        );
    },
    {
      pathname: destination.pathname,
      hash: destination.hash,
      hrefs: expectedIndexHrefs,
    },
  );
  // Wait beyond layout readiness so CDP captures a composited frame rather than
  // the transient blank frame exposed by immediate post-navigation screenshots.
  await page.evaluate(() =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
  );
  const faviconHref = await assertExplicitFavicon(page, expectedUrl);
  const dom = await page.evaluate(() => {
    const boxFor = (element: Element | null) => {
      if (!element) return null;
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    const links = [...document.querySelectorAll<HTMLAnchorElement>(
      "main > ul a",
    )];
    return {
      readyState: document.readyState,
      heading: document.querySelector("h1")?.textContent?.trim(),
      visibleTextLength: document.body.innerText.trim().length,
      mainBox: boxFor(document.querySelector("main")),
      headingBox: boxFor(document.querySelector("h1")),
      linkBoxes: links.map(boxFor),
      indexHrefs: links.map((link) => link.getAttribute("href")),
    };
  });
  if (
    dom.visibleTextLength === 0 || !dom.mainBox || dom.mainBox.width <= 0 ||
    dom.mainBox.height <= 0 || !dom.headingBox || dom.headingBox.width <= 0 ||
    dom.headingBox.height <= 0 ||
    dom.linkBoxes.some((box) => !box || box.width <= 0 || box.height <= 0)
  ) {
    throw new Error(`Pages evidence DOM is visibly blank at ${expectedUrl}`);
  }
  const png = await page.screenshot({ path: artifactPath, fullPage: true });
  const pngBytes = (await stat(artifactPath)).size;
  if (png.byteLength !== pngBytes || pngBytes < 10_000) {
    throw new Error(
      `Pages evidence PNG is unexpectedly small or incomplete: ${pngBytes} bytes`,
    );
  }
  return { dom, faviconHref, pngBytes };
}

const pagesRequests: Array<{ pathname: string; status: number }> = [];
const pagesServer = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let status = 404;
    let type = "text/plain";
    let body: Uint8Array = new TextEncoder().encode("not found");
    if (url.pathname.startsWith(pagesPrefix)) {
      const fromPrefix = decodeURIComponent(
        url.pathname.slice(pagesPrefix.length),
      );
      const relativePath = !fromPrefix || fromPrefix.endsWith("/")
        ? `${fromPrefix}index.html`
        : fromPrefix;
      try {
        body = await readFile(join(pagesDirectory, relativePath));
        status = 200;
        type = relativePath.endsWith(".html")
          ? "text/html; charset=utf-8"
          : relativePath.endsWith(".mp3")
          ? "audio/mpeg"
          : relativePath.endsWith(".mp4")
          ? "video/mp4"
          : "application/octet-stream";
      } catch {
        // Falls through to the 404 above.
      }
    }
    pagesRequests.push({ pathname: url.pathname, status });
    response.writeHead(status, { "content-type": type });
    response.end(body);
  })();
});
await new Promise<void>((resolve) =>
  pagesServer.listen(0, "127.0.0.1", resolve)
);
const pagesBaseUrl = `http://127.0.0.1:${
  (pagesServer.address() as AddressInfo).port
}`;

// Ask the OS for an available port instead of assuming the developer port is
// ours. The instance nonce below prevents readiness from accepting an unrelated
// process if another listener wins the small close/spawn window.
const port = await new Promise<number>((resolve, reject) => {
  const allocation = createNetServer();
  allocation.once("error", reject);
  allocation.listen(0, "127.0.0.1", () => {
    const allocated = (allocation.address() as AddressInfo).port;
    allocation.close(() => resolve(allocated));
  });
});
const baseUrl = `http://127.0.0.1:${port}`;
const instanceId = randomUUID();
const mediaDir = await mkdtemp(join(tmpdir(), "content-type-gen-media-"));
await copyFile(VOICE_MEMO, join(mediaDir, "voice-memo.mp3"));
// Names that differ only by case cannot coexist on a case-insensitive
// filesystem (the macOS default), so only the ones that can are exercised.
const collidingFiles = await coexistingFiles(mediaDir, [
  "clip.mp3",
  "clip.wav",
  "Clip.mp3",
  "CLIP.MP3",
]);
for (const file of collidingFiles) {
  await copyFile(VOICE_MEMO, join(mediaDir, file));
}

// The server gets a clean environment: only what it documents.
const serverEnv: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  MEDIA_DIR: mediaDir,
  PORT: String(port),
  SERVER_INSTANCE_ID: instanceId,
  BUILD_DATE: new Date(0).toISOString(),
};
const ffprobePath = process.env.FFPROBE_PATH;
if (ffprobePath) serverEnv.FFPROBE_PATH = ffprobePath;

const server = spawn(process.execPath, ["server.ts"], {
  cwd: root,
  env: serverEnv,
  // This script's stdout is its JSON report, so the server's banner is dropped
  // and only its errors are passed through.
  stdio: ["ignore", "ignore", "inherit"],
});
const serverExited = new Promise<void>((resolve) =>
  server.once("exit", () => resolve())
);

async function waitForOwnedServer() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.instanceId === instanceId) return;
        throw new Error("allocated port is owned by a different server");
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "allocated port is owned by a different server"
      ) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("spawned server did not claim its allocated port");
}

const profile = await mkdtemp(join(tmpdir(), "content-type-gen-profile-"));
const appRequests: Array<{ pathname: string; status: number }> = [];
let context: BrowserContext | undefined;
try {
  await waitForOwnedServer();
  const extensionPath = join(root, "extension");
  const chromiumPath = process.env.CHROMIUM_PATH;
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    // Extensions need full Chromium, not the headless shell.
    ...(chromiumPath
      ? { executablePath: chromiumPath }
      : { channel: "chromium" }),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--autoplay-policy=no-user-gesture-required",
      // The flow plays real audio; never let it reach the speakers.
      "--mute-audio",
      // Never touch the OS keychain or credential store (on macOS a real
      // keychain makes Chromium prompt for the login password).
      "--use-mock-keychain",
      "--password-store=basic",
    ],
  });

  context.on("response", (response) => {
    const responseUrl = new URL(response.url());
    if (responseUrl.origin === baseUrl) {
      appRequests.push({
        pathname: responseUrl.pathname,
        status: response.status(),
      });
    }
  });

  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(`${baseUrl}/`);
  const indexFavicon = await assertExplicitFavicon(page, "dynamic index");
  await page.locator("#media-upload").setInputFiles(VOICE_MEMO);
  await page.locator("#prompt").fill(
    "Build a seekable research-notes mini-app",
  );
  await page.getByRole("button", { name: "Upload and generate" }).click();
  const generatedLink = page.locator("#out a");
  await generatedLink.waitFor();
  const uploadRoute = await generatedLink.getAttribute("href");
  await generatedLink.click();
  await page.waitForURL(`**/p/${pageRouteForFile("voice-memo-2.mp3")}`);
  const uploadFavicon = await assertExplicitFavicon(page, "dynamic media page");
  await page.locator("#media").evaluate((media: HTMLMediaElement) =>
    media.readyState > 0
      ? undefined
      : new Promise((resolve) =>
        media.addEventListener("loadedmetadata", resolve, { once: true })
      )
  );
  const chapterButtons = page.locator(".chapter");
  const chapterCount = await chapterButtons.count();
  const secondChapter = chapterButtons.nth(1);
  const clickedChapterTime = Number(await secondChapter.getAttribute("data-t"));
  await secondChapter.click();
  await page.waitForFunction((time) => {
    const media = document.querySelector<HTMLMediaElement>("#media");
    return Boolean(media && Math.abs(media.currentTime - Number(time)) < 0.5);
  }, clickedChapterTime);
  const mediaCurrentTime = await page.locator("#media").evaluate((
    media: HTMLMediaElement,
  ) => media.currentTime);
  const activeTranscriptStart = Number(
    await page.locator('.transcript-cue[aria-current="true"]').getAttribute(
      "data-start",
    ),
  );
  const uploadHeading = await page.locator("h1").textContent();
  await page.locator("#media").evaluate((media: HTMLMediaElement, time) => {
    media.pause();
    media.currentTime = Number(time);
  }, clickedChapterTime);
  await page.screenshot({
    path: join(artifacts, "upload-generated.png"),
    fullPage: true,
  });

  const staticPage = await context.newPage();
  const staticGeneratedUrl = `${pagesBaseUrl}${pagesPrefix}${
    pageRouteForFile("voice-memo.mp3")
  }.html`;
  await staticPage.goto(staticGeneratedUrl);
  const staticGeneratedFavicon = await assertExplicitFavicon(
    staticPage,
    "static media page",
  );
  const staticRelatedLinks = staticPage.locator("a.related");
  if (await staticRelatedLinks.count() !== 2) {
    throw new Error("static generated page did not render both related links");
  }
  await staticPage.getByRole("link", { name: "How it was generated" }).click();
  const howEvidence = await capturePagesIndexEvidence(
    staticPage,
    `${pagesBaseUrl}${pagesPrefix}#how`,
    join(artifacts, "pages-related-how.png"),
  );
  const howUrl = new URL(staticPage.url());
  if (await staticPage.locator("#how").count() !== 1) {
    throw new Error("How it was generated escaped the Pages project prefix");
  }

  await staticPage.goto(staticGeneratedUrl);
  await staticPage.getByRole("link", { name: "All media" }).click();
  const allMediaEvidence = await capturePagesIndexEvidence(
    staticPage,
    `${pagesBaseUrl}${pagesPrefix}`,
    join(artifacts, "pages-related-all-media.png"),
  );
  const allMediaUrl = new URL(staticPage.url());
  await staticPage.close();

  const collisionRoutes: Array<{ file: string; route: string; media: string }> =
    [];
  const collisionPage = await context.newPage();
  for (const file of collidingFiles) {
    const route = `/p/${pageRouteForFile(file)}`;
    await collisionPage.goto(`${baseUrl}${route}`);
    const media = await collisionPage.locator("#media").getAttribute("src");
    if (media !== `/media/${encodeURIComponent(file)}`) {
      throw new Error(`${route} rendered ${media} instead of ${file}`);
    }
    collisionRoutes.push({ file, route, media });
  }
  if (
    new Set(collisionRoutes.map(({ route }) => route)).size !==
      collidingFiles.length
  ) {
    throw new Error("colliding filenames did not receive distinct routes");
  }
  await collisionPage.close();

  const ogvPage = await context.newPage();
  await ogvPage.goto(`${baseUrl}/`);
  await ogvPage.locator("#media-upload").setInputFiles(OGV_FIXTURE);
  await ogvPage.getByRole("button", { name: "Upload and generate" }).click();
  await ogvPage.locator("#out a").click();
  const ogvRoute = `/p/${pageRouteForFile("extensionless-video.ogv")}`;
  await ogvPage.waitForURL(`**${ogvRoute}`);
  const ogvTag = await ogvPage.locator("#media").evaluate((element) =>
    element.tagName.toLowerCase()
  );
  const ogvMedia = await ogvPage.locator("#media").getAttribute("src");
  const ogvResponse = await ogvPage.evaluate(async () => {
    const response = await fetch("/media/extensionless-video.ogv");
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      bytes: (await response.arrayBuffer()).byteLength,
    };
  });
  if (
    ogvTag !== "video" || ogvMedia !== "/media/extensionless-video.ogv" ||
    ogvResponse.status !== 200 || ogvResponse.type !== "video/ogg" ||
    ogvResponse.bytes === 0
  ) {
    throw new Error("OGV browser upload did not roundtrip as video/ogg");
  }
  await ogvPage.close();

  const serviceWorker = context.serviceWorkers()[0] ??
    await context.waitForEvent("serviceworker", { timeout: 10_000 });
  const fixture = await context.newPage();
  await fixture.goto(`${baseUrl}/extension-fixture.html`);
  const fixtureFavicon = await assertExplicitFavicon(
    fixture,
    "extension fixture",
  );
  const extensionControl = fixture.locator("#content-type-gen-root button");
  await extensionControl.waitFor({ timeout: 10_000 });
  const extensionControlText = await extensionControl.textContent();
  // Chromium's native media timeline includes timing-dependent buffered pixels;
  // mask only that native control while retaining the real extension fixture.
  await fixture.screenshot({
    path: join(artifacts, "extension-fixture.png"),
    fullPage: true,
    mask: [fixture.locator("audio")],
    maskColor: "#3b3b3b",
  });
  const extensionPagePromise = context.waitForEvent("page");
  await extensionControl.click();
  const extensionPage = await extensionPagePromise;
  await extensionPage.waitForURL(
    `**/p/${pageRouteForFile("voice-memo-3.mp3")}`,
    { timeout: 15_000 },
  );
  await extensionPage.waitForLoadState("domcontentloaded");
  const extensionFavicon = await assertExplicitFavicon(
    extensionPage,
    "extension-generated media page",
  );
  const extensionHeading = await extensionPage.locator("h1").textContent();

  const pages404s = pagesRequests.filter(({ status }) => status === 404);
  if (pages404s.length) {
    throw new Error(
      `Pages browser flow received 404 responses: ${JSON.stringify(pages404s)}`,
    );
  }
  const faviconOrRootRequests = pagesRequests.filter(({ pathname }) =>
    pathname === "/favicon.ico" || !pathname.startsWith(pagesPrefix)
  );
  if (faviconOrRootRequests.length) {
    throw new Error(
      `Pages browser escaped the project prefix: ${
        JSON.stringify(faviconOrRootRequests)
      }`,
    );
  }
  const app404s = appRequests.filter(({ status }) => status === 404);
  const appFaviconRequests = appRequests.filter(({ pathname }) =>
    pathname === "/favicon.ico"
  );
  if (app404s.length || appFaviconRequests.length) {
    throw new Error(
      `App browser flow made unexpected requests: ${
        JSON.stringify({ app404s, appFaviconRequests })
      }`,
    );
  }

  console.log(JSON.stringify(
    {
      allocatedPort: port,
      ownedServerInstance: instanceId,
      uploadRoute,
      uploadHeading,
      favicons: {
        index: indexFavicon,
        uploadedPage: uploadFavicon,
        staticGeneratedPage: staticGeneratedFavicon,
        extensionFixture: fixtureFavicon,
        extensionGeneratedPage: extensionFavicon,
      },
      chapterCount,
      clickedChapterTime,
      mediaCurrentTime: Math.round(mediaCurrentTime * 10) / 10,
      activeTranscriptStart,
      collisionRoutes,
      staticPages: {
        prefix: pagesPrefix,
        generatedUrl: staticGeneratedUrl,
        howDestination: `${howUrl.pathname}${howUrl.hash}`,
        allMediaDestination: allMediaUrl.pathname,
        scannedHtmlFiles: staticLinkScan.htmlFiles,
        checkedHrefAndSrcCount: staticLinkScan.checked.length,
        expectedIndexHrefs,
        requests: pagesRequests,
        zero404Responses: pages404s.length === 0,
        zeroFaviconOrRootRequests: faviconOrRootRequests.length === 0,
        howEvidence,
        allMediaEvidence,
      },
      appSurface: {
        requests: appRequests,
        zero404Responses: app404s.length === 0,
        zeroFaviconRequests: appFaviconRequests.length === 0,
      },
      ogvRoute,
      ogvTag,
      ogvMedia,
      ogvResponse,
      extensionServiceWorkerUrl: serviceWorker.url(),
      extensionControlText,
      extensionGeneratedRoute: new URL(extensionPage.url()).pathname,
      extensionHeading,
      extensionUiBoundary:
        "Headless Chromium exercises the content-script control through runGeneration; toolbar/context-menu Chrome UI delegates to that same function but is outside Playwright page automation.",
      screenshots: [
        "artifacts/upload-generated.png",
        "artifacts/extension-fixture.png",
        "artifacts/pages-related-how.png",
        "artifacts/pages-related-all-media.png",
      ],
    },
    null,
    2,
  ));
} finally {
  if (context) await context.close();
  await new Promise((resolve) => pagesServer.close(resolve));
  // The server may already have exited after a browser-flow failure.
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    await serverExited;
  }
  await rm(profile, { recursive: true, force: true });
  await rm(mediaDir, { recursive: true, force: true });
}
