import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadSubtitles, scanMissingSubtitles, searchSubtitles } from "@mdcz/runtime/tools";
import { type Configuration, configurationSchema, defaultConfiguration } from "@mdcz/shared/config";
import { Website } from "@mdcz/shared/enums";
import type { SubtitleCandidate } from "@mdcz/shared/toolTypes";
import type { LocalScanEntry } from "@mdcz/shared/types";
import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://www.subtitlecat.com";
const SRT = "1\r\n00:00:21,521 --> 00:00:24,490\r\n你好\r\n";
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const config = (): Pick<Configuration, "paths"> => configurationSchema.parse(defaultConfiguration);

const createTempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const searchRow = (detailPath: string, name: string, source: string, downloads: number) => `
<tr>
  <td><a href="${detailPath}">${name}</a> (translated from ${source})</td>
  <td class="sub-table__stars">&nbsp;</td>
  <td class="sub-table__metric"><span class="sub-table__metric-label">Size</span><span class="sub-table__metric-value">79 KB</span></td>
  <td class="sub-table__metric"><span class="sub-table__metric-label">Downloads</span><span class="sub-table__metric-value">${downloads}<span class="sub-table__metric-unit"> downloads</span></span></td>
  <td class="sub-table__metric"><span class="sub-table__metric-label">Languages</span><span class="sub-table__metric-value">11<span class="sub-table__metric-unit"> languages</span></span></td>
</tr>`;

const detailPage = (downloads: Array<[lang: string, path: string]>, untranslated: string[] = []) =>
  [
    ...downloads.map(
      ([lang, path]) =>
        `<div class="sub-single"><span>${lang}</span><a id="download_${lang}" href="${path}" class="green-link">Download</a></div>`,
    ),
    ...untranslated.map(
      (lang) =>
        `<div class="sub-single"><span>${lang}</span><button id="${lang}" class="yellow-link">Translate</button></div>`,
    ),
  ].join("");

const createNetworkClient = (pages: Record<string, string>) => ({
  getText: vi.fn(async (url: string) => {
    const page = pages[url];
    if (page === undefined) throw new Error(`Unexpected request: ${url}`);
    return page;
  }),
});

const createEntry = (
  filePath: string,
  overrides: Partial<NonNullable<LocalScanEntry["crawlerData"]>> = {},
): LocalScanEntry => ({
  fileId: filePath,
  ref: { rootId: "test-root", relativePath: filePath },
  fileInfo: {
    filePath,
    fileName: filePath.split("/").at(-1) ?? filePath,
    extension: ".mp4",
    number: filePath.match(/([A-Z]+-\d+)/u)?.[1] ?? "",
    isSubtitled: false,
  },
  nfoPath: undefined,
  nfoPaths: [],
  crawlerData: {
    title: "Title",
    number: "",
    actors: [],
    genres: [],
    scene_images: [],
    website: Website.JAVDB,
    ...overrides,
  },
  nfoLocalState: undefined,
  scanError: undefined,
  assets: { sceneImages: [], actorPhotos: [] },
  currentDir: "/library",
  groupingDirectory: "/library",
});

describe("subtitle download tool", () => {
  it("ranks the site's candidates and keeps only languages it holds a file for", async () => {
    const networkClient = createNetworkClient({
      [`${ORIGIN}/index.php?search=IPZZ-795`]: `<table class="table sub-table"><tbody>${[
        searchRow("subs/1606/IPZZ-795.html", "IPZZ-795", "Chinese", 11),
        searchRow("subs/1492/IPZZ-795.chs.html", "IPZZ-795.chs", "Chinese", 13),
        searchRow("subs/1440/IPZZ-795.restored.html", "IPZZ-795.restored", "English", 32),
        searchRow("subs/1700/IPZZ-795.en.html", "IPZZ-795.en", "English", 50),
      ].join("")}</tbody></table>`,
      [`${ORIGIN}/subs/1606/IPZZ-795.html`]: detailPage([["zh-TW", "/subs/1617/IPZZ-795-zh-TW.srt"]], ["en"]),
      [`${ORIGIN}/subs/1492/IPZZ-795.chs.html`]: detailPage([
        ["zh-TW", "/subs/1493/IPZZ-795.chs-zh-TW.srt"],
        ["zh-CN", "/subs/1492/IPZZ-795.chs-zh-CN.srt"],
      ]),
      [`${ORIGIN}/subs/1440/IPZZ-795.restored.html`]: detailPage([["zh-CN", "/subs/1616/IPZZ-795-zh-CN.srt"]]),
      [`${ORIGIN}/subs/1700/IPZZ-795.en.html`]: detailPage([["en", "/subs/1700/IPZZ-795-en.srt"]]),
    });

    const candidates = await searchSubtitles(networkClient, " IPZZ-795 ");

    expect(networkClient.getText).toHaveBeenCalledTimes(5);
    // A subtitle written in Chinese outranks one machine-translated into Chinese; within a subtitle the site's
    // languages are not all equal, and the tool prefers Simplified.
    expect(candidates).toEqual<SubtitleCandidate[]>([
      {
        id: "subs/1492/IPZZ-795.chs.html",
        name: "IPZZ-795.chs",
        sourceLanguage: "Chinese",
        downloads: 13,
        lang: "zh-CN",
        downloadUrl: `${ORIGIN}/subs/1492/IPZZ-795.chs-zh-CN.srt`,
      },
      {
        id: "subs/1606/IPZZ-795.html",
        name: "IPZZ-795",
        sourceLanguage: "Chinese",
        downloads: 11,
        lang: "zh-TW",
        downloadUrl: `${ORIGIN}/subs/1617/IPZZ-795-zh-TW.srt`,
      },
      {
        id: "subs/1440/IPZZ-795.restored.html",
        name: "IPZZ-795.restored",
        sourceLanguage: "English",
        downloads: 32,
        lang: "zh-CN",
        downloadUrl: `${ORIGIN}/subs/1616/IPZZ-795-zh-CN.srt`,
      },
      {
        id: "subs/1700/IPZZ-795.en.html",
        name: "IPZZ-795.en",
        sourceLanguage: "English",
        downloads: 50,
        lang: null,
        downloadUrl: null,
      },
    ]);
  });

  it("tells an empty result from a page the site did not answer", async () => {
    const empty = await searchSubtitles(
      createNetworkClient({ [`${ORIGIN}/index.php?search=ZZZZ-000`]: '<div class="nores" id="nores"></div>' }),
      "ZZZZ-000",
    );
    expect(empty).toEqual([]);

    await expect(
      searchSubtitles(
        createNetworkClient({ [`${ORIGIN}/index.php?search=ZZZZ-000`]: "<html>Just a moment...</html>" }),
        "ZZZZ-000",
      ),
    ).rejects.toThrow("unreadable search page");
  });

  it("lists the videos without a subtitle file and searches them by the number their NFO settled on", async () => {
    const root = await createTempDir("mdcz-subtitle-scan-");
    await writeFile(join(root, "AAA-001.mp4"), "");
    await writeFile(join(root, "AAA-001.zh.srt"), SRT);
    await writeFile(join(root, "BBB-002.mp4"), "");
    await writeFile(join(root, "unknown-file.mp4"), "");
    const localScanService = {
      scan: vi.fn(async () => [
        createEntry(join(root, "AAA-001.mp4"), { number: "AAA-001" }),
        createEntry(join(root, "BBB-002.mp4"), { number: "BBB-002", title: "Title", title_zh: "中文名" }),
        createEntry(join(root, "unknown-file.mp4"), { number: "CCC-003", title: "Title", title_zh: "中文名" }),
      ]),
    };

    const items = await scanMissingSubtitles(root, config(), localScanService);

    expect(localScanService.scan).toHaveBeenCalledWith(root, defaultConfiguration.paths.sceneImagesFolder);
    expect(items).toEqual([
      { filePath: join(root, "BBB-002.mp4"), number: "BBB-002", title: "中文名", query: "BBB-002" },
      { filePath: join(root, "unknown-file.mp4"), number: "CCC-003", title: "中文名", query: "CCC-003" },
    ]);
  });

  it("writes a subtitle next to its video and leaves anything already there alone", async () => {
    const root = await createTempDir("mdcz-subtitle-download-");
    const networkClient = createNetworkClient({
      [`${ORIGIN}/a.srt`]: SRT,
      [`${ORIGIN}/b.srt`]: "<html>Access denied</html>",
    });
    await writeFile(join(root, "BBB-002.zh-CN.srt"), "placed by hand");

    const results = await downloadSubtitles(networkClient, [
      { filePath: join(root, "AAA-001.mp4"), lang: "zh-CN", downloadUrl: `${ORIGIN}/a.srt` },
      { filePath: join(root, "BBB-002.mp4"), lang: "zh-CN", downloadUrl: `${ORIGIN}/a.srt` },
      { filePath: join(root, "CCC-003.mp4"), lang: "zh-CN", downloadUrl: `${ORIGIN}/b.srt` },
    ]);

    expect(results).toMatchObject([
      { filePath: join(root, "AAA-001.mp4"), success: true, subtitlePath: join(root, "AAA-001.zh-CN.srt") },
      { filePath: join(root, "BBB-002.mp4"), success: false, error: expect.stringContaining("already exists") },
      { filePath: join(root, "CCC-003.mp4"), success: false, error: "The downloaded file is not a subtitle" },
    ]);
    expect(await readFile(join(root, "AAA-001.zh-CN.srt"), "utf8")).toBe(SRT);
    expect(await readFile(join(root, "BBB-002.zh-CN.srt"), "utf8")).toBe("placed by hand");
    // A subtitle that is already there is not fetched again.
    expect(networkClient.getText).toHaveBeenCalledTimes(2);
    // A file that failed validation leaves nothing behind for a later scan to mistake for a subtitle.
    expect((await readdir(root)).sort()).toEqual(["AAA-001.zh-CN.srt", "BBB-002.zh-CN.srt"]);
  });
});
