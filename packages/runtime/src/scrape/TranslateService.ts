import { toUniqueActorNames } from "@mdcz/shared/actorAliases";
import type { Configuration } from "@mdcz/shared/config";
import type { TranslateEngine } from "@mdcz/shared/enums";
import type { CrawlerData } from "@mdcz/shared/types";
import { LlmApiClient } from "../llm";
import { isUnrecoverableNetworkError, type RuntimeNetworkClient, runWithNetworkChannel } from "../network";
import { detectLanguage, noopRuntimeLogger, type RuntimeLogger, toErrorMessage } from "../shared";
import { ActorNameNormalizer } from "./translate/ActorNameNormalizer";
import { BaiduTranslator } from "./translate/engines/BaiduTranslator";
import { DeeplTranslator } from "./translate/engines/DeeplTranslator";
import { GoogleTranslator } from "./translate/engines/GoogleTranslator";
import { type LlmMetadataTranslationInput, OpenAiTranslator } from "./translate/engines/OpenAiTranslator";
import { GenreTranslator } from "./translate/GenreTranslator";
import { ensureTargetChinese, normalizeNewlines } from "./translate/shared";
import { type LanguageTarget, type MachineTranslator, type TranslationMappingStore, toTarget } from "./translate/types";
import { isAbortError, throwIfAborted } from "./utils/abort";

/** Fields whose published translation is already decided; a present key with no value publishes the source text. */
export type SettledTranslations = Partial<Record<"title" | "plot", string | undefined>>;

/** A translated field is one engine request, so a bad answer costs a retry instead of the whole run. */
export type FieldTranslation = { value: string } | { error: string };

const FIELD_TRANSLATION_ATTEMPTS = 2;

export interface TranslateServiceOptions {
  logger?: RuntimeLogger;
  llmApiClient?: LlmApiClient;
  mappingStore?: TranslationMappingStore;
}

export class TranslateService {
  private readonly logger: RuntimeLogger;

  private readonly actorNameNormalizer: ActorNameNormalizer;

  private readonly openAiTranslator: OpenAiTranslator;

  private readonly translators: Record<Exclude<TranslateEngine, "openai">, MachineTranslator>;

  private readonly genreTranslator: GenreTranslator;

  constructor(networkClient: RuntimeNetworkClient, options: TranslateServiceOptions = {}) {
    this.logger = options.logger ?? noopRuntimeLogger;
    this.actorNameNormalizer = new ActorNameNormalizer(options.mappingStore);
    const llmApiClient = options.llmApiClient ?? new LlmApiClient(networkClient);
    this.openAiTranslator = new OpenAiTranslator(this.logger, llmApiClient, networkClient);
    this.translators = {
      google: new GoogleTranslator(networkClient).translate,
      deepl: new DeeplTranslator(networkClient).translate,
      baidu: new BaiduTranslator(networkClient).translate,
    };
    this.genreTranslator = new GenreTranslator(options.mappingStore);
  }

  async translateCrawlerData(
    data: CrawlerData,
    config: Configuration,
    signal?: AbortSignal,
    settled: SettledTranslations = {},
    kept: ReadonlySet<keyof CrawlerData> = new Set(),
  ): Promise<{ data: CrawlerData; error: string | null }> {
    if (!config.translate.enableTranslation) {
      return { data: { ...data, title_zh: settled.title, plot_zh: settled.plot }, error: null };
    }

    throwIfAborted(signal);

    const target = toTarget(config.translate.targetLanguage);
    const startedAt = Date.now();
    this.logger.info(
      `[translation] number=${data.number} engine=${config.translate.engine} target=${target} model=${config.translate.engine === "openai" ? config.llm.modelName : "none"} reasoning=${config.translate.engine === "openai" ? config.llm.reasoning : "none"} titleChars=${data.title.length} plotChars=${data.plot?.length ?? 0} genres=${data.genres?.length ?? 0}`,
    );

    const keepActors = kept.has("actors");
    const mappedActors = keepActors
      ? (data.actors ?? [])
      : await Promise.all((data.actors ?? []).map((actor) => this.actorNameNormalizer.normalizeAlias(actor)));
    const mappedActorProfiles = keepActors
      ? []
      : await Promise.all(
          (data.actor_profiles ?? []).map((profile) => this.actorNameNormalizer.normalizeProfile(profile)),
        );
    const selectedFields = new Set(config.translate.fields);
    const prepareField = (
      field: "title" | "plot",
      input: string | undefined,
    ): { source: string | null; translated: string | undefined } => {
      if (field in settled) return { source: null, translated: settled[field] };
      const text = normalizeNewlines(input ?? "").trim();
      if (!text || !selectedFields.has(field)) return { source: null, translated: undefined };
      if (detectLanguage(text) === "zh") return { source: null, translated: ensureTargetChinese(text, target) };
      return { source: text, translated: undefined };
    };
    const fields = { title: prepareField("title", data.title), plot: prepareField("plot", data.plot) };
    const translateGenres = selectedFields.has("genres") && !kept.has("genres");
    const genres = await this.genreTranslator.resolve(translateGenres ? (data.genres ?? []) : [], target, signal);
    const errors: string[] = [];
    let translatedGenres: Array<string | null> = [];
    if (genres.unresolvedEntries.length > 0) {
      try {
        translatedGenres = (
          await this.translateMetadata(
            { title: null, plot: null, genres: genres.unresolvedEntries.map(([, term]) => term) },
            target,
            config,
            signal,
          )
        ).genres;
      } catch (error) {
        if (isAbortError(error) || isUnrecoverableNetworkError(error)) throw error;
        const message = toErrorMessage(error);
        errors.push(message);
        this.logger.warn(`Translation failed for genres (${data.number}): ${message}`);
      }
    }
    const mappedGenres = translateGenres
      ? this.genreTranslator.remember(genres, translatedGenres, target)
      : (data.genres ?? []);

    for (const field of ["title", "plot"] as const) {
      const prepared = fields[field];
      if (!prepared.source) continue;
      const outcome = await this.translateField(prepared.source, target, config, signal);
      if ("value" in outcome) {
        prepared.translated = outcome.value;
        continue;
      }
      const message = `Translation engine failed for ${field} (${data.number}), returning original text: ${outcome.error}`;
      this.logger.warn(message);
      errors.push(message);
    }

    throwIfAborted(signal);
    const title_zh = fields.title.translated;
    const plot_zh = fields.plot.translated;
    this.logger.info(
      `[translation] number=${data.number} durationMs=${Date.now() - startedAt} title=${title_zh ? "accepted" : "original"} plot=${!data.plot ? "absent" : plot_zh ? "accepted" : "original"} genresIn=${data.genres?.length ?? 0} genresOut=${mappedGenres.length} genresWithKana=${mappedGenres.filter((genre) => detectLanguage(genre) === "jp").length}`,
    );

    return {
      data: {
        ...data,
        title_zh,
        plot_zh,
        actors: keepActors ? mappedActors : toUniqueActorNames(mappedActors),
        actor_profiles: mappedActorProfiles.length > 0 ? mappedActorProfiles : data.actor_profiles,
        genres: mappedGenres,
      },
      error: errors.length > 0 ? errors.join("; ") : null,
    };
  }

  /** The one field-level translation both scraping and the batch tool use, with a retry for a bad answer. */
  async translateField(
    input: string,
    target: LanguageTarget,
    config: Configuration,
    signal?: AbortSignal,
  ): Promise<FieldTranslation> {
    let reason = "engine returned no translation";
    for (let attempt = 0; attempt < FIELD_TRANSLATION_ATTEMPTS; attempt += 1) {
      try {
        const translated = normalizeNewlines(await this.translateText(input, target, config, signal)).trim();
        if (translated && translated !== input) return { value: ensureTargetChinese(translated, target) };
        reason = "engine returned the source text";
      } catch (error) {
        if (isAbortError(error) || isUnrecoverableNetworkError(error)) throw error;
        reason = toErrorMessage(error);
      }
    }
    return { error: reason };
  }

  async translateMetadata(
    input: LlmMetadataTranslationInput,
    target: LanguageTarget,
    config: Configuration,
    signal?: AbortSignal,
  ): Promise<{ title: string | null; plot: string | null; genres: Array<string | null> }> {
    throwIfAborted(signal);
    return await runWithNetworkChannel("translation", async () => {
      if (config.translate.engine === "openai") {
        return await this.openAiTranslator.translateMetadata(input, target, config, signal);
      }
      const sources = [input.title, input.plot].filter((text): text is string => text !== null);
      const translated = await this.translators[config.translate.engine](
        [...sources, ...input.genres],
        target,
        config,
        signal,
      );
      let index = 0;
      return {
        title: input.title !== null ? (translated[index++] ?? null) : null,
        plot: input.plot !== null ? (translated[index++] ?? null) : null,
        genres: translated.slice(index),
      };
    });
  }

  async readFileNumber(
    fileName: string,
    missedNumber: string,
    config: Configuration,
    signal?: AbortSignal,
  ): Promise<string | null> {
    throwIfAborted(signal);
    return await runWithNetworkChannel("translation", () =>
      this.openAiTranslator.readFileNumber(fileName, missedNumber, config, signal),
    );
  }

  async translateText(
    input: string,
    target: LanguageTarget,
    config: Configuration,
    signal?: AbortSignal,
  ): Promise<string> {
    const text = normalizeNewlines(input).trim();
    if (!text) {
      return "";
    }

    throwIfAborted(signal);

    if (detectLanguage(text) === "zh") return ensureTargetChinese(text, target);

    const engine = config.translate.engine;

    const translated = await runWithNetworkChannel("translation", () =>
      engine === "openai"
        ? this.openAiTranslator.translateText(text, target, config, signal)
        : this.translators[engine]([text], target, config, signal).then((results) => results[0]),
    );
    if (translated?.trim() && translated.trim() !== text) return ensureTargetChinese(translated.trim(), target);

    this.logger.warn(`Translation engine ${engine} returned no translated text; returning original text`);
    return text;
  }
}
