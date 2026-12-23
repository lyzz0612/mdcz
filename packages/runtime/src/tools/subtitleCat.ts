import { lstat } from "node:fs/promises";
import { dirname, extname, join, parse, resolve } from "node:path";
import { atomicWriteFile } from "@mdcz/media-store";
import type { Configuration } from "@mdcz/shared/config";
import type {
  SubtitleApplyItem,
  SubtitleApplyResultItem,
  SubtitleCandidate,
  SubtitleScanItem,
} from "@mdcz/shared/toolTypes";
import { load } from "cheerio";
import type { LocalScanService } from "../maintenance/LocalScanService";
import type { RuntimeNetworkClient } from "../network";
import { findSubtitleSidecars } from "../scrape/media/subtitleSidecars";
import { type RuntimeLogger, runtimeLoggerService, toErrorMessage } from "../shared";

const SUBTITLE_CAT_ORIGIN = "https://www.subtitlecat.com";
/** The site keeps one file per language; the languages it offers to translate on demand are not files yet. */
const CHINESE_SUBTITLE_LANGUAGES = ["zh-CN", "zh-TW"] as const;
const DETAIL_PAGE_LIMIT = 5;
const SRT_TIMESTAMP_PATTERN = /\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}/u;

interface SearchResult {
  detailPath: string;
  name: string;
  sourceLanguage: string | null;
  downloads: number;
}

const leadingNumber = (value: string): number => Number(value.match(/\d+/u)?.[0] ?? 0);

const parseSearchResults = (html: string): SearchResult[] => {
  const $ = load(html);
  const results = $("table.sub-table tbody tr")
    .toArray()
    .flatMap((row) => {
      const link = $(row).find("td:first-child a[href]").first();
      const detailPath = link.attr("href")?.trim();
      if (!detailPath) return [];
      return [
        {
          detailPath,
          name: link.text().trim(),
          sourceLanguage:
            $(row)
              .find("td:first-child")
              .text()
              .match(/\(translated from ([^)]+)\)/iu)?.[1] ?? null,
          downloads: leadingNumber($(row).find(".sub-table__metric-value").eq(1).text()),
        },
      ];
    });
  // Without rows or the site's empty-state block the page is a block page, which must not pass for "nothing found".
  if (results.length === 0 && $("#nores").length === 0) {
    throw new Error("Subtitle Cat returned an unreadable search page");
  }
  return results;
};

const parseDownloads = (html: string): Array<{ lang: string; url: string }> => {
  const $ = load(html);
  return $("a[id^='download_'][href]")
    .toArray()
    .flatMap((anchor) => {
      const lang = $(anchor).attr("id")?.slice("download_".length);
      const href = $(anchor).attr("href");
      return lang && href ? [{ lang, url: new URL(href, SUBTITLE_CAT_ORIGIN).toString() }] : [];
    });
};

/** A subtitle the site translated from Chinese was written in Chinese; one translated from another language reached Chinese by machine. */
const rankCandidates = (candidates: SubtitleCandidate[]): SubtitleCandidate[] =>
  candidates.toSorted(
    (left, right) =>
      Number(right.downloadUrl !== null) - Number(left.downloadUrl !== null) ||
      Number(right.sourceLanguage === "Chinese") - Number(left.sourceLanguage === "Chinese") ||
      right.downloads - left.downloads,
  );

export const scanMissingSubtitles = async (
  directory: string,
  config: Pick<Configuration, "paths">,
  localScanService: Pick<LocalScanService, "scan">,
): Promise<SubtitleScanItem[]> => {
  const entries = await localScanService.scan(resolve(directory.trim()), config.paths.sceneImagesFolder);
  const items: SubtitleScanItem[] = [];
  for (const { fileInfo, crawlerData } of entries) {
    if ((await findSubtitleSidecars(fileInfo.filePath)).length > 0) continue;
    const number = crawlerData?.number || fileInfo.number;
    items.push({
      filePath: fileInfo.filePath,
      number,
      title: crawlerData?.title_zh || crawlerData?.title || fileInfo.fileName,
      query: number || fileInfo.fileName,
    });
  }
  return items.toSorted((left, right) => left.filePath.localeCompare(right.filePath, "zh-CN"));
};

export const searchSubtitles = async (
  networkClient: Pick<RuntimeNetworkClient, "getText">,
  query: string,
  logger: Pick<RuntimeLogger, "warn"> = runtimeLoggerService.getLogger("SubtitleCat"),
): Promise<SubtitleCandidate[]> => {
  const searchUrl = new URL("/index.php", SUBTITLE_CAT_ORIGIN);
  searchUrl.searchParams.set("search", query.trim());
  const results = parseSearchResults(await networkClient.getText(searchUrl.toString()));

  const candidates: SubtitleCandidate[] = [];
  for (const result of results.slice(0, DETAIL_PAGE_LIMIT)) {
    let downloads: Array<{ lang: string; url: string }> = [];
    try {
      downloads = parseDownloads(
        await networkClient.getText(new URL(result.detailPath, SUBTITLE_CAT_ORIGIN).toString()),
      );
    } catch (error) {
      logger.warn(`Subtitle Cat detail page failed for "${result.name}": ${toErrorMessage(error)}`);
    }
    const preferred = CHINESE_SUBTITLE_LANGUAGES.flatMap((lang) =>
      downloads.filter((download) => download.lang === lang),
    )[0];
    candidates.push({
      id: result.detailPath,
      name: result.name,
      sourceLanguage: result.sourceLanguage,
      downloads: result.downloads,
      lang: preferred?.lang ?? null,
      downloadUrl: preferred?.url ?? null,
    });
  }
  return rankCandidates(candidates);
};

export const downloadSubtitles = async (
  networkClient: Pick<RuntimeNetworkClient, "getText">,
  items: readonly SubtitleApplyItem[],
): Promise<SubtitleApplyResultItem[]> => {
  const results: SubtitleApplyResultItem[] = [];
  for (const item of items) {
    const extension = extname(new URL(item.downloadUrl).pathname);
    const subtitlePath = join(dirname(item.filePath), `${parse(item.filePath).name}.${item.lang}${extension}`);
    try {
      const existing = await lstat(subtitlePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      // A subtitle someone placed by hand suits the file better than one timed for another release.
      if (existing) throw new Error(`Subtitle already exists: ${subtitlePath}`);
      const content = await networkClient.getText(item.downloadUrl);
      if (!SRT_TIMESTAMP_PATTERN.test(content)) throw new Error("The downloaded file is not a subtitle");
      await atomicWriteFile(subtitlePath, content);
      results.push({ filePath: item.filePath, success: true, subtitlePath });
    } catch (error) {
      results.push({ filePath: item.filePath, success: false, error: toErrorMessage(error) });
    }
  }
  return results;
};
