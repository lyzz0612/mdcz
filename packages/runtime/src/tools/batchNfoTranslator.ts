import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createMediaRoot, deterministicMediaRootId, type MediaRoot } from "@mdcz/media-store";
import type { Configuration } from "@mdcz/shared/config";
import { missingLlmSetting } from "@mdcz/shared/llm";
import type {
  BatchTranslateApplyResultItem,
  BatchTranslateField,
  BatchTranslateMode,
  BatchTranslateScanItem,
} from "@mdcz/shared/toolTypes";
import type { LocalScanEntry } from "@mdcz/shared/types";
import { type MovieLibrary, resolveRegisteredNfoPaths, writePublishedMovie } from "../library/registeredMedia";
import { acquireOutputDirectories } from "../publication/outputMutex";
import { toRootFileRef } from "../publication/outputRefs";
import type { PublicationOutputPort } from "../publication/types";
import { WriteOutput } from "../publication/WriteOutput";
import {
  ensureTargetChinese,
  type LanguageTarget,
  normalizeNewlines,
  type TranslateService,
  toTarget,
} from "../scrape";
import { DirectoryInventory } from "../scrape/DirectoryInventory";
import { NfoGenerator, nfoIgnoreFieldsToEnabledFields } from "../scrape/nfo";
import type { RuntimeLogger } from "../shared";
import { detectLanguage, toErrorMessage } from "../shared";

type BatchTranslateLocalScanService = {
  scan(dirPath: string, sceneImagesFolder: string): Promise<LocalScanEntry[]>;
  scanVideo(root: MediaRoot, videoPath: string, sceneImagesFolder: string): Promise<LocalScanEntry>;
};

type BatchTranslationAction =
  | { field: BatchTranslateField; kind: "translate"; text: string }
  | { field: BatchTranslateField; kind: "convert"; value: string }
  | { field: BatchTranslateField; kind: "restore" };

type BatchTranslationPlanItem = {
  entry: LocalScanEntry;
  titleAction?: BatchTranslationAction;
  plotAction?: BatchTranslationAction;
};

type FieldTranslation = { value: string } | { error: string };

export interface BatchNfoTranslatorDependencies {
  publication?: {
    roots: readonly { id: string; hostPath: string }[];
    outputs?: PublicationOutputPort;
    library?: MovieLibrary;
  };
  localScanService?: BatchTranslateLocalScanService;
  translateService?: Pick<TranslateService, "translateText">;
  nfoGenerator?: NfoGenerator;
  logger?: RuntimeLogger;
}

export interface BatchNfoTranslatorApplyOptions {
  mode: BatchTranslateMode;
}

const FIELD_TRANSLATION_ATTEMPTS = 2;

const noopLogger: RuntimeLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const normalizeText = (value: string | undefined): string => normalizeNewlines(value ?? "").trim();

const buildFieldAction = (
  field: BatchTranslateField,
  sourceValue: string | undefined,
  currentValue: string | undefined,
  target: LanguageTarget,
  mode: BatchTranslateMode,
): BatchTranslationAction | undefined => {
  const source = normalizeText(sourceValue);
  const translated = normalizeText(currentValue);
  if (mode === "restore") return source && translated && translated !== source ? { field, kind: "restore" } : undefined;
  const current = translated || source;
  if (!current) return undefined;

  const text = mode === "all" ? source || current : current;
  if (detectLanguage(text) === "zh") {
    const value = ensureTargetChinese(text, target);
    return value === current ? undefined : { field, kind: "convert", value };
  }

  return { field, kind: "translate", text: source || current };
};

const toScanItem = (
  entry: LocalScanEntry,
  target: LanguageTarget,
  mode: BatchTranslateMode,
): BatchTranslateScanItem | null => {
  if (!entry.nfoPath || !entry.crawlerData) return null;

  const pendingFields: BatchTranslateField[] = [];
  if (buildFieldAction("title", entry.crawlerData.title, entry.crawlerData.title_zh, target, mode))
    pendingFields.push("title");
  if (buildFieldAction("plot", entry.crawlerData.plot, entry.crawlerData.plot_zh, target, mode))
    pendingFields.push("plot");
  if (pendingFields.length === 0) return null;

  return {
    filePath: entry.fileInfo.filePath,
    nfoPath: entry.nfoPath,
    directory: entry.currentDir,
    number: entry.crawlerData.number || entry.fileInfo.number,
    title: entry.crawlerData.title_zh?.trim() || entry.crawlerData.title,
    pendingFields,
  };
};

const assertLlmConfiguration = (config: Configuration): void => {
  if (config.translate.engine !== "openai") return;
  const missing = missingLlmSetting(config.llm);
  if (missing === "missing_model") throw new Error("Configure LLM model name first");
  if (missing === "missing_credentials") throw new Error("Configure LLM API key first");
};

/** A translated field is one engine request, so a bad answer costs a retry instead of the whole run. */
const translateField = async (
  translateService: Pick<TranslateService, "translateText">,
  text: string,
  target: LanguageTarget,
  config: Configuration,
): Promise<FieldTranslation> => {
  let reason = "engine returned no translation";
  for (let attempt = 0; attempt < FIELD_TRANSLATION_ATTEMPTS; attempt += 1) {
    try {
      const translated = normalizeText(await translateService.translateText(text, target, config));
      if (translated && translated !== text) return { value: translated };
      reason = "engine returned the source text";
    } catch (error) {
      reason = toErrorMessage(error);
    }
  }
  return { error: reason };
};

export const scanBatchNfoTranslations = async (
  directory: string,
  mode: BatchTranslateMode,
  config: Configuration,
  dependencies: BatchNfoTranslatorDependencies = {},
): Promise<BatchTranslateScanItem[]> => {
  if (!dependencies.localScanService) {
    throw new Error("Batch NFO translation scan requires a localScanService dependency");
  }

  const target = toTarget(config.translate.targetLanguage);
  const entries = await dependencies.localScanService.scan(resolve(directory.trim()), config.paths.sceneImagesFolder);
  return entries
    .map((entry) => toScanItem(entry, target, mode))
    .filter((item): item is BatchTranslateScanItem => item !== null)
    .sort((left, right) => left.nfoPath.localeCompare(right.nfoPath, "zh-CN"));
};

export const applyBatchNfoTranslations = async (
  items: BatchTranslateScanItem[],
  config: Configuration,
  dependencies: BatchNfoTranslatorDependencies,
  options: BatchNfoTranslatorApplyOptions,
): Promise<BatchTranslateApplyResultItem[]> => {
  if (items.length === 0) return [];
  if (!dependencies.localScanService) {
    throw new Error("Batch NFO translation apply requires a localScanService dependency");
  }
  const publication = dependencies.publication;
  if (!publication) throw new Error("Batch NFO translation requires registered roots");
  const translateService = dependencies.translateService;
  if (!translateService) throw new Error("Batch NFO translation apply requires a translateService dependency");

  assertLlmConfiguration(config);
  const logger = dependencies.logger ?? noopLogger;
  const nfoGenerator = dependencies.nfoGenerator ?? new NfoGenerator();
  const target = toTarget(config.translate.targetLanguage);
  const plans: BatchTranslationPlanItem[] = [];
  const nfoPaths = new Set<string>();

  for (const item of items) {
    const root = createMediaRoot({
      id: deterministicMediaRootId(dirname(item.filePath)),
      displayName: dirname(item.filePath),
      hostPath: dirname(item.filePath),
    });
    const entry = await dependencies.localScanService.scanVideo(root, item.filePath, config.paths.sceneImagesFolder);
    if (!entry.nfoPath || !entry.crawlerData) {
      plans.push({ entry });
      continue;
    }
    const nfoKey = resolve(entry.nfoPath);
    if (nfoPaths.has(nfoKey)) continue;
    nfoPaths.add(nfoKey);

    plans.push({
      entry,
      titleAction: item.pendingFields.includes("title")
        ? buildFieldAction("title", entry.crawlerData.title, entry.crawlerData.title_zh, target, options.mode)
        : undefined,
      plotAction: item.pendingFields.includes("plot")
        ? buildFieldAction("plot", entry.crawlerData.plot, entry.crawlerData.plot_zh, target, options.mode)
        : undefined,
    });
  }

  const results: BatchTranslateApplyResultItem[] = [];

  for (const plan of plans) {
    const entry = plan.entry;
    const baseResult = {
      filePath: entry.fileInfo.filePath,
      nfoPath: entry.nfoPath ?? "",
      directory: entry.currentDir,
      number: entry.crawlerData?.number || entry.fileInfo.number,
    };

    if (!entry.nfoPath || !entry.crawlerData) {
      results.push({
        ...baseResult,
        success: false,
        translatedFields: [],
        error: "Missing writable NFO or metadata",
      });
      continue;
    }

    const nextCrawlerData = { ...entry.crawlerData };
    const translatedFields: BatchTranslateField[] = [];
    const errors: string[] = [];

    for (const action of [plan.titleAction, plan.plotAction]) {
      if (!action) continue;
      const translatedKey = action.field === "title" ? "title_zh" : "plot_zh";

      if (action.kind !== "translate") {
        nextCrawlerData[translatedKey] = action.kind === "convert" ? action.value : undefined;
        translatedFields.push(action.field);
        continue;
      }

      const outcome = await translateField(translateService, action.text, target, config);
      if ("value" in outcome) {
        nextCrawlerData[translatedKey] = ensureTargetChinese(outcome.value, target);
        translatedFields.push(action.field);
        continue;
      }

      const fieldLabel = action.field === "title" ? "Title" : "Plot";
      logger.warn(`Batch translation ${action.field} failed for ${baseResult.number}: ${outcome.error}`);
      errors.push(`${fieldLabel} translation failed: ${outcome.error}`);
    }

    if (translatedFields.length === 0) {
      results.push({
        ...baseResult,
        success: false,
        translatedFields,
        error: errors.join("; ") || "No writable translation results generated",
      });
      continue;
    }

    try {
      const registered = publication.outputs
        ? await resolveRegisteredNfoPaths(entry.nfoPath, publication.outputs, publication.roots)
        : undefined;
      // Metadata is read from one NFO, but every copy a media server may read must carry the translation.
      const targetPaths = registered?.paths ?? entry.nfoPaths;
      const inventory = new DirectoryInventory();
      const release = await acquireOutputDirectories(targetPaths, (directory) =>
        inventory.canonicalDirectory(directory),
      );
      try {
        const nfoOptions = {
          enabledFields: nfoIgnoreFieldsToEnabledFields(config.download.nfoIgnoreFields),
          localState: entry.nfoLocalState,
          titleNaming: config.naming,
        };
        const artifacts = await Promise.all(
          targetPaths.map(async (targetPath) => ({
            targetPath,
            data: nfoGenerator.mergeTranslatedXml(await readFile(targetPath, "utf8"), nextCrawlerData, nfoOptions),
          })),
        );
        await new WriteOutput().install(artifacts, {
          protectedMediaFiles: registered?.mediaPaths,
          commit: async () => {
            if (!registered) return;
            if (!publication.library) throw new Error("Registered NFO write requires library updates");
            await writePublishedMovie(
              publication.library,
              registered.movieId,
              artifacts.map((artifact) => {
                const ref = toRootFileRef(artifact.targetPath, publication.roots);
                return {
                  kind: "nfo",
                  uri: ref.relativePath,
                  rootId: ref.rootId,
                  relativePath: ref.relativePath,
                  published: true,
                };
              }),
            );
          },
        });
      } finally {
        release();
      }

      results.push({
        ...baseResult,
        success: errors.length === 0,
        translatedFields,
        error: errors.length > 0 ? errors.join("; ") : undefined,
      });
    } catch (error) {
      results.push({
        ...baseResult,
        success: false,
        translatedFields: [],
        error: toErrorMessage(error),
      });
    }
  }

  return results;
};
