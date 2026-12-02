import type { LlmProvider } from '@myaioffice/shared';

/** USD pricing per 1,000,000 tokens for a language model. */
export interface ModelPricingRate {
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
}

/** Token usage breakdown passed into {@link PricingCalculator.calculateCostUsd}. */
export interface CalculateCostParams {
  provider: LlmProvider;
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens: number;
}

/** Zero-cost rate applied to all local Ollama models. */
export const OLLAMA_ZERO_PRICING: Readonly<ModelPricingRate> = {
  inputPer1M: 0,
  cachedInputPer1M: 0,
  outputPer1M: 0,
};

/** Zero-cost rate applied to locally-installed CLI agent backends (`cli_agent`). */
export const CLI_AGENT_ZERO_PRICING: Readonly<ModelPricingRate> = OLLAMA_ZERO_PRICING;

/** Default fallback pricing rate for OpenRouter or unrecognized hosted models. */
export const OPENROUTER_FALLBACK_PRICING: Readonly<ModelPricingRate> = {
  inputPer1M: 2.0,
  cachedInputPer1M: 0.5,
  outputPer1M: 8.0,
};

/** Built-in USD per 1M token pricing table across OpenAI, Anthropic, and Google models. */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricingRate>> = {
  // OpenAI
  'gpt-4o': { inputPer1M: 2.5, cachedInputPer1M: 1.25, outputPer1M: 10.0 },
  'gpt-4o-mini': { inputPer1M: 0.15, cachedInputPer1M: 0.075, outputPer1M: 0.6 },
  'gpt-4.1': { inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  'gpt-4.1-mini': { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
  'o3-mini': { inputPer1M: 1.1, cachedInputPer1M: 0.55, outputPer1M: 4.4 },

  // Anthropic
  'claude-3-5-sonnet': { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  'claude-3-7-sonnet': { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  'claude-sonnet-4': { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  'claude-4-sonnet': { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  'claude-3-5-haiku': { inputPer1M: 0.8, cachedInputPer1M: 0.08, outputPer1M: 4.0 },

  // Google Gemini
  'gemini-2.5-pro': { inputPer1M: 1.25, cachedInputPer1M: 0.3125, outputPer1M: 10.0 },
  'gemini-2.5-flash': { inputPer1M: 0.15, cachedInputPer1M: 0.0375, outputPer1M: 0.6 },
  'gemini-2.0-flash': { inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
};

function matchesModelKey(normalizedModel: string, key: string): boolean {
  return (
    normalizedModel === key ||
    normalizedModel.startsWith(`${key}-`) ||
    normalizedModel.startsWith(`${key}:`) ||
    normalizedModel.startsWith(`${key}.`)
  );
}

/**
 * Deterministic token cost calculator supporting prompt-cached input token discounts
 * across OpenAI, Anthropic, Google, OpenRouter, and local Ollama models.
 *
 * Billing formula:
 * - `billableCached = Math.min(safeInput, Math.max(0, cachedInputTokens))` (cache read discount)
 * - `billableCacheCreation = Math.min(remainingAfterCached, Math.max(0, cacheCreationInputTokens))` (1.25x input rate for Anthropic cache writes)
 * - `nonCachedInput = Math.max(0, safeInput - billableCached - billableCacheCreation)`
 * - `costUsd = (nonCachedInput * inputPer1M + billableCacheCreation * inputPer1M * 1.25 + billableCached * cachedInputPer1M + output * outputPer1M) / 1_000_000`
 */
export class PricingCalculator {
  private readonly rates: Record<string, ModelPricingRate>;
  private readonly sortedKeys: string[];

  constructor(customRates?: Record<string, ModelPricingRate>) {
    this.rates = { ...DEFAULT_MODEL_PRICING };
    if (customRates) {
      for (const [k, v] of Object.entries(customRates)) {
        this.rates[k.trim().toLowerCase()] = v;
      }
    }
    // Longest keys first so `gpt-4o-mini` resolves before `gpt-4o`
    this.sortedKeys = Object.keys(this.rates).sort((a, b) => b.length - a.length);
  }

  getRate(provider: LlmProvider, model: string): ModelPricingRate {
    if (provider === 'ollama') {
      return OLLAMA_ZERO_PRICING;
    }
    if (provider === 'cli_agent') {
      return CLI_AGENT_ZERO_PRICING;
    }

    const normalized = model.trim().toLowerCase();
    const baseCandidates =
      provider === 'openrouter' && normalized.includes('/')
        ? [normalized, normalized.slice(normalized.indexOf('/') + 1)]
        : [normalized];

    // Expand dot/hyphen variants (e.g. `claude-3.5-sonnet` -> `claude-3-5-sonnet`) after exact form
    const candidates: string[] = [];
    for (const candidate of baseCandidates) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
      const hyphenated = candidate.replace(/(\d)\.(\d)/g, '$1-$2');
      if (!candidates.includes(hyphenated)) candidates.push(hyphenated);
      const dotted = candidate.replace(/(\d)-(\d)/g, '$1.$2');
      if (!candidates.includes(dotted)) candidates.push(dotted);
    }

    for (const candidate of candidates) {
      const exact = this.rates[candidate];
      if (exact) {
        return exact;
      }
      for (const key of this.sortedKeys) {
        if (matchesModelKey(candidate, key)) {
          return this.rates[key]!;
        }
      }
    }

    return OPENROUTER_FALLBACK_PRICING;
  }

  calculateCostUsd(params: CalculateCostParams): number {
    const rate = this.getRate(params.provider, params.model);
    const safeInput = Number.isFinite(params.inputTokens) ? Math.max(0, params.inputTokens) : 0;
    const rawCached =
      params.cachedInputTokens !== undefined && Number.isFinite(params.cachedInputTokens)
        ? Math.max(0, params.cachedInputTokens)
        : 0;
    const rawCacheCreation =
      params.cacheCreationInputTokens !== undefined && Number.isFinite(params.cacheCreationInputTokens)
        ? Math.max(0, params.cacheCreationInputTokens)
        : 0;

    const billableCached = Math.min(safeInput, rawCached);
    const remainingAfterCached = Math.max(0, safeInput - billableCached);
    const billableCacheCreation = Math.min(remainingAfterCached, rawCacheCreation);
    const nonCachedInput = Math.max(0, remainingAfterCached - billableCacheCreation);
    const safeOutput = Number.isFinite(params.outputTokens) ? Math.max(0, params.outputTokens) : 0;

    const totalUsd =
      (nonCachedInput * rate.inputPer1M +
        billableCacheCreation * rate.inputPer1M * 1.25 +
        billableCached * rate.cachedInputPer1M +
        safeOutput * rate.outputPer1M) /
      1_000_000;

    return Number.isFinite(totalUsd) && totalUsd >= 0 ? totalUsd : 0;
  }
}
