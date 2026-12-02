import {
  ToolExecutionError,
  embedMany,
  generateText,
  streamText,
  type CoreMessage,
  type CoreSystemMessage,
  type FinishReason,
  type LanguageModelUsage,
  type LanguageModelV1,
  type LanguageModelV1StreamPart,
  type ProviderMetadata,
  type ToolChoice,
  type ToolSet,
} from 'ai';
import type { AgentProfile, LlmProvider, TokenLedgerEntry } from '@myaioffice/shared';
import type { AgentRepo, LedgerRepo } from '../db/index.js';
import { ApprovalRequiredError, PolicyDeniedError } from '../tools/errors.js';
import { ModelRegistry } from './model-registry.js';
import { PricingCalculator } from './pricing.js';

/** Default vector dimensionality used by offline deterministic embeddings. */
export const DETERMINISTIC_EMBEDDING_DIMS = 256;

function fnv1a32(input: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Computes a deterministic, L2-normalized local signed-hash projection vector
 * over word tokens, word bigrams, and character trigrams so hybrid memory search
 * works reliably without external embedding providers.
 */
export function computeDeterministicEmbedding(
  text: string,
  dims: number = DETERMINISTIC_EMBEDDING_DIMS,
): Float32Array {
  const vector = new Float32Array(dims);
  if (dims <= 0) {
    return vector;
  }

  const normalized = text.toLowerCase().trim();
  if (!normalized) {
    return vector;
  }

  const tokens = normalized.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) {
    return vector;
  }

  const addFeature = (feature: string, weight: number) => {
    const bucket = fnv1a32(feature, 0x9e3779b9) % dims;
    const sign = (fnv1a32(feature, 0x85ebca6b) & 1) === 0 ? 1 : -1;
    vector[bucket] = vector[bucket]! + sign * weight;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    addFeature(`w:${token}`, 2.0);

    if (i + 1 < tokens.length) {
      addFeature(`b:${token}_${tokens[i + 1]!}`, 1.25);
    }

    if (token.length >= 3) {
      const padded = `^${token}$`;
      for (let j = 0; j <= padded.length - 3; j += 1) {
        addFeature(`c:${padded.slice(j, j + 3)}`, 0.5);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const val = vector[i]!;
    normSq += val * val;
  }

  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dims; i += 1) {
      vector[i] = vector[i]! * invNorm;
    }
  }

  return vector;
}

/** Options configuring {@link EmbeddingService}. */
export interface EmbeddingServiceOptions {
  modelRegistry?: ModelRegistry;
  preferredProvider?: 'openai' | 'ollama' | 'google';
  preferredModel?: string;
  fallbackDims?: number;
}

/**
 * Generates vector embeddings via configured OpenAI/Ollama/Google models (`ai`'s `embedMany`),
 * falling back seamlessly to deterministic 256-dim local projections when offline.
 */
export class EmbeddingService {
  private readonly modelRegistry?: ModelRegistry;
  private readonly preferredProvider?: 'openai' | 'ollama' | 'google';
  private readonly preferredModel?: string;
  private readonly fallbackDims: number;

  constructor(options: EmbeddingServiceOptions = {}) {
    this.modelRegistry = options.modelRegistry;
    this.preferredProvider = options.preferredProvider;
    this.preferredModel = options.preferredModel;
    this.fallbackDims = options.fallbackDims ?? DETERMINISTIC_EMBEDDING_DIMS;
  }

  isUsingFallback(): boolean {
    return this.resolveExternal() === null;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }

    const resolved = this.resolveExternal();
    if (!resolved) {
      return texts.map((text) => computeDeterministicEmbedding(text, this.fallbackDims));
    }

    try {
      const result = await embedMany({
        model: resolved.model,
        values: texts,
      });
      if (!Array.isArray(result.embeddings) || result.embeddings.length !== texts.length) {
        return texts.map((text) => computeDeterministicEmbedding(text, this.fallbackDims));
      }
      return result.embeddings.map((vec) => Float32Array.from(vec));
    } catch {
      return texts.map((text) => computeDeterministicEmbedding(text, this.fallbackDims));
    }
  }

  async embedOne(text: string): Promise<Float32Array> {
    const [first] = await this.embed([text]);
    return first ?? new Float32Array(this.fallbackDims);
  }

  private resolveExternal() {
    if (!this.modelRegistry) {
      return null;
    }
    return this.modelRegistry.resolveEmbeddingModel({
      ...(this.preferredProvider ? { provider: this.preferredProvider } : {}),
      ...(this.preferredModel ? { model: this.preferredModel } : {}),
    });
  }
}

/** Minimal context shape consumed by {@link LlmGateway} from `ContextAssembler`. */
export interface LlmTurnContextInput {
  staticSystemPrefix?: string;
  systemMessagesForLlm: CoreSystemMessage[];
  chatMessagesForLlm: CoreMessage[];
}

/** Parameters passed to {@link LlmGateway.generateTurn} and {@link LlmGateway.streamTurn}. */
export interface LlmTurnParams<TOOLS extends ToolSet = ToolSet> {
  agentId: string;
  projectId: string;
  taskRunId?: string | null;
  cliSessionKey?: string;
  /** Direct chat: send ONLY messages (no system prompt/context); cli_agent gets the raw user message. */
  chatMode?: boolean;
  worktreePath?: string;
  cliSessionId?: string;
  onCliSessionId?: (sessionKey: string, sessionId: string) => void;
  staticSystemPrefix?: string;
  dynamicSystemContext?: string;
  systemMessages?: CoreSystemMessage[];
  messages?: CoreMessage[];
  prompt?: string;
  context?: LlmTurnContextInput;
  tools?: TOOLS;
  toolChoice?: ToolChoice<TOOLS>;
  maxSteps?: number;
  maxTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
}

/** Completed turn outcome returned by {@link LlmGateway.generateTurn} and final stream events. */
export interface LlmTurnResult {
  agent: AgentProfile;
  text: string;
  finishReason: FinishReason;
  toolCalls: Array<{
    toolCallId: string;
    toolName: string;
    args: unknown;
  }>;
  toolResults: Array<{
    toolCallId: string;
    toolName: string;
    result: unknown;
  }>;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUsd: number;
    latencyMs: number;
  };
  ledgerEntry: TokenLedgerEntry;
  providerMetadata?: ProviderMetadata;
  stepsCount: number;
}

/** Typed events yielded by {@link LlmGateway.streamTurn}. */
export type LlmStreamEvent =
  | { type: 'text-delta'; textDelta: string }
  | { type: 'reasoning'; textDelta: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool-result'; toolCallId: string; toolName: string; result: unknown }
  | { type: 'finish'; result: LlmTurnResult }
  | { type: 'error'; error: unknown };

/** Dependencies injected into {@link LlmGateway}. */
export interface LlmGatewayDependencies {
  agentRepo: AgentRepo;
  ledgerRepo: LedgerRepo;
  modelRegistry: ModelRegistry;
  pricingCalculator?: PricingCalculator;
  now?: () => number;
}

function toSafeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function stripAnthropicCacheOptions(
  options: ProviderMetadata | undefined,
): ProviderMetadata | undefined {
  if (!options || !Object.prototype.hasOwnProperty.call(options, 'anthropic')) {
    return options;
  }
  const rest: ProviderMetadata = {};
  for (const [key, val] of Object.entries(options)) {
    if (key !== 'anthropic') {
      rest[key] = val;
    }
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function looksLikeDynamicLayer2Or3(content: string): boolean {
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith('## Active Task Working State') ||
    trimmed.startsWith('## Conversation Rolling Summary') ||
    trimmed.startsWith('## Relevant Project Memories')
  );
}

function buildNormalizedSystemMessages<TOOLS extends ToolSet>(
  agent: AgentProfile,
  params: LlmTurnParams<TOOLS>,
): CoreSystemMessage[] {
  const entries: Array<{ msg: CoreSystemMessage; isStaticLayer1: boolean }> = [];

  if (params.systemMessages && params.systemMessages.length > 0) {
    const explicitStaticEmpty =
      (params.staticSystemPrefix !== undefined && params.staticSystemPrefix.trim().length === 0) ||
      (params.context?.staticSystemPrefix !== undefined &&
        params.context.staticSystemPrefix.trim().length === 0);

    params.systemMessages.forEach((msg, index) => {
      const existingOptions = msg.providerOptions ?? msg.experimental_providerMetadata;
      const hasAnthropicCache = Boolean(
        (existingOptions?.anthropic as Record<string, unknown> | undefined)?.cacheControl,
      );
      const isGenuinelyStatic =
        !explicitStaticEmpty &&
        index === 0 &&
        msg.content.trim().length > 0 &&
        (hasAnthropicCache || !looksLikeDynamicLayer2Or3(msg.content));
      entries.push({
        msg: { ...msg },
        isStaticLayer1: isGenuinelyStatic,
      });
    });
  } else if (params.context && params.context.systemMessagesForLlm.length > 0) {
    const hasStaticPrefix =
      params.context.staticSystemPrefix === undefined ||
      params.context.staticSystemPrefix.trim().length > 0;
    params.context.systemMessagesForLlm.forEach((msg, index) => {
      entries.push({
        msg: { ...msg },
        isStaticLayer1: hasStaticPrefix && index === 0 && msg.content.trim().length > 0,
      });
    });
  } else {
    const staticPrefix =
      params.staticSystemPrefix !== undefined ? params.staticSystemPrefix : agent.systemPrompt;
    if (staticPrefix.trim().length > 0) {
      entries.push({
        msg: { role: 'system', content: staticPrefix },
        isStaticLayer1: true,
      });
    }
    if (params.dynamicSystemContext && params.dynamicSystemContext.length > 0) {
      entries.push({
        msg: { role: 'system', content: params.dynamicSystemContext },
        isStaticLayer1: false,
      });
    }
  }

  return entries.map(({ msg, isStaticLayer1 }) => {
    const existingOptions = msg.providerOptions ?? msg.experimental_providerMetadata;
    const cleanedOptions = stripAnthropicCacheOptions(existingOptions);

    if (agent.provider === 'anthropic' && isStaticLayer1 && msg.content.trim().length > 0) {
      const existingAnthropic = existingOptions?.anthropic ?? {};
      const nextOptions: ProviderMetadata = {
        ...(cleanedOptions ?? {}),
        anthropic: {
          ...existingAnthropic,
          cacheControl: { type: 'ephemeral' },
        },
      };
      return {
        role: 'system',
        content: msg.content,
        providerOptions: nextOptions,
      };
    }

    return cleanedOptions
      ? { role: 'system', content: msg.content, providerOptions: cleanedOptions }
      : { role: 'system', content: msg.content };
  });
}

function buildFinalMessages<TOOLS extends ToolSet>(
  agent: AgentProfile,
  params: LlmTurnParams<TOOLS>,
): CoreMessage[] {
  if (params.chatMode) {
    const chatMsgs: CoreMessage[] =
      params.messages ??
      (params.prompt !== undefined ? [{ role: 'user', content: params.prompt }] : []);
    return chatMsgs.filter((m) => m.role !== 'system');
  }
  const systemMessages = buildNormalizedSystemMessages(agent, params);
  const chatMessages: CoreMessage[] =
    params.messages ??
    params.context?.chatMessagesForLlm ??
    (params.prompt !== undefined ? [{ role: 'user', content: params.prompt }] : []);

  return [...systemMessages, ...chatMessages];
}

function extractCacheFromMetadata(
  provider: LlmProvider,
  metadata: ProviderMetadata | undefined,
): { cachedRead: number; cacheCreation: number } {
  if (!metadata) {
    return { cachedRead: 0, cacheCreation: 0 };
  }

  if (provider === 'anthropic' || metadata.anthropic) {
    const anth = metadata.anthropic as Record<string, unknown> | undefined;
    return {
      cachedRead: toSafeInt(anth?.cacheReadInputTokens),
      cacheCreation: toSafeInt(anth?.cacheCreationInputTokens),
    };
  }

  if (provider === 'openai' || metadata.openai) {
    const oai = metadata.openai as Record<string, unknown> | undefined;
    return {
      cachedRead: toSafeInt(oai?.cachedPromptTokens),
      cacheCreation: 0,
    };
  }

  if (provider === 'google' || metadata.google) {
    const goo = metadata.google as Record<string, unknown> | undefined;
    return {
      cachedRead: toSafeInt(goo?.cachedContentTokenCount),
      cacheCreation: 0,
    };
  }

  if (provider === 'cli_agent' || metadata.cli_agent) {
    const cliMeta = metadata.cli_agent as Record<string, unknown> | undefined;
    return {
      cachedRead: toSafeInt(cliMeta?.cachedInputTokens ?? cliMeta?.cached_input_tokens),
      cacheCreation: 0,
    };
  }

  const openrouter = metadata.openrouter as Record<string, unknown> | undefined;
  return {
    cachedRead: toSafeInt(openrouter?.cachedPromptTokens ?? openrouter?.cachedTokens),
    cacheCreation: 0,
  };
}

/**
 * Extracts normalized `{ inputTokens, cachedInputTokens, cacheCreationInputTokens, outputTokens }` from AI SDK responses.
 *
 * Note on provider differences:
 * - Anthropic (`@ai-sdk/anthropic`) reports ONLY uncached tokens in `usage.promptTokens` and
 *   reports `cacheReadInputTokens` / `cacheCreationInputTokens` separately in `providerMetadata.anthropic`.
 *   We normalize `inputTokens` to total input tokens (`promptTokens + cacheRead + cacheCreation`)
 *   so `TokenLedgerEntry` and `PricingCalculator` remain uniform across all providers.
 * - OpenAI (`@ai-sdk/openai`) already includes `cachedPromptTokens` inside `usage.promptTokens`.
 */
function normalizeUsageMetrics(
  provider: LlmProvider,
  totalUsage: LanguageModelUsage,
  topMetadata: ProviderMetadata | undefined,
  steps: ReadonlyArray<{ usage: LanguageModelUsage; providerMetadata?: ProviderMetadata }>,
): {
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
} {
  if (steps.length > 0) {
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let outputTokens = 0;

    for (const step of steps) {
      const stepPrompt = toSafeInt(step.usage.promptTokens);
      const stepCompletion = toSafeInt(step.usage.completionTokens);
      const stepMeta = step.providerMetadata ?? (steps.length === 1 ? topMetadata : undefined);
      const { cachedRead, cacheCreation } = extractCacheFromMetadata(provider, stepMeta);

      if (provider === 'anthropic' || stepMeta?.anthropic) {
        inputTokens += stepPrompt + cachedRead + cacheCreation;
        cachedInputTokens += cachedRead;
        cacheCreationInputTokens += cacheCreation;
      } else {
        inputTokens += stepPrompt;
        cachedInputTokens += Math.min(stepPrompt, cachedRead);
      }
      outputTokens += stepCompletion;
    }

    return { inputTokens, cachedInputTokens, cacheCreationInputTokens, outputTokens };
  }

  const promptTokens = toSafeInt(totalUsage.promptTokens);
  const outputTokens = toSafeInt(totalUsage.completionTokens);
  const { cachedRead, cacheCreation } = extractCacheFromMetadata(provider, topMetadata);

  if (provider === 'anthropic' || topMetadata?.anthropic) {
    return {
      inputTokens: promptTokens + cachedRead + cacheCreation,
      cachedInputTokens: cachedRead,
      cacheCreationInputTokens: cacheCreation,
      outputTokens,
    };
  }

  return {
    inputTokens: promptTokens,
    cachedInputTokens: Math.min(promptTokens, cachedRead),
    cacheCreationInputTokens: 0,
    outputTokens,
  };
}

function isToolExecutionErrorLike(error: unknown): error is { cause?: unknown } {
  return (
    ToolExecutionError.isInstance(error) ||
    (error instanceof Error && error.name === 'AI_ToolExecutionError')
  );
}

function isApprovalOrPolicyError(
  error: unknown,
): error is ApprovalRequiredError | PolicyDeniedError {
  if (error instanceof ApprovalRequiredError || error instanceof PolicyDeniedError) {
    return true;
  }
  return (
    error instanceof Error &&
    (error.name === 'ApprovalRequiredError' || error.name === 'PolicyDeniedError')
  );
}

/** Recursively unwraps `ToolExecutionError.cause` down to the underlying tool error. */
function unwrapToolExecutionError(error: unknown): unknown {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (isToolExecutionErrorLike(current) && current.cause !== undefined) {
      current = current.cause;
      continue;
    }
    break;
  }
  return current;
}

/** Unwraps `ToolExecutionError` when its underlying cause is `ApprovalRequiredError` or `PolicyDeniedError`. */
function unwrapPolicyOrApprovalError(error: unknown): unknown {
  const unwrapped = unwrapToolExecutionError(error);
  return isApprovalOrPolicyError(unwrapped) ? unwrapped : error;
}

type CapturedModelStep = {
  usage: LanguageModelUsage;
  providerMetadata?: ProviderMetadata;
};

function sumStepUsages(steps: ReadonlyArray<CapturedModelStep>): LanguageModelUsage {
  let promptTokens = 0;
  let completionTokens = 0;
  for (const step of steps) {
    promptTokens += toSafeInt(step.usage.promptTokens);
    completionTokens += toSafeInt(step.usage.completionTokens);
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

/**
 * Wraps a `LanguageModelV1` per turn to capture token usage and provider metadata
 * from every model call before `ai`'s `executeTools` can throw a `ToolExecutionError`.
 */
function wrapModelForUsageTracking(
  model: LanguageModelV1,
  capturedSteps: CapturedModelStep[],
): LanguageModelV1 {
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    defaultObjectGenerationMode: model.defaultObjectGenerationMode,
    ...(model.supportsImageUrls !== undefined ? { supportsImageUrls: model.supportsImageUrls } : {}),
    ...(model.supportsStructuredOutputs !== undefined
      ? { supportsStructuredOutputs: model.supportsStructuredOutputs }
      : {}),
    ...(model.supportsUrl ? { supportsUrl: model.supportsUrl.bind(model) } : {}),
    doGenerate: async (options) => {
      const res = await model.doGenerate(options);
      const promptTokens = toSafeInt(res.usage.promptTokens);
      const completionTokens = toSafeInt(res.usage.completionTokens);
      capturedSteps.push({
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
        providerMetadata: res.providerMetadata,
      });
      return res;
    },
    doStream: async (options) => {
      const res = await model.doStream(options);
      const trackedStream = res.stream.pipeThrough(
        new TransformStream<LanguageModelV1StreamPart, LanguageModelV1StreamPart>({
          transform(chunk, controller) {
            if (chunk.type === 'finish') {
              const promptTokens = toSafeInt(chunk.usage.promptTokens);
              const completionTokens = toSafeInt(chunk.usage.completionTokens);
              capturedSteps.push({
                usage: {
                  promptTokens,
                  completionTokens,
                  totalTokens: promptTokens + completionTokens,
                },
                providerMetadata: chunk.providerMetadata,
              });
            }
            controller.enqueue(chunk);
          },
        }),
      );
      return {
        ...res,
        stream: trackedStream,
      };
    },
  };
}

/**
 * Multi-provider LLM gateway enforcing live `AgentProfile` hot-swapping on every turn,
 * Layer 1 Anthropic ephemeral prompt caching, and automatic `TokenLedgerEntry` recording.
 */
export class LlmGateway {
  private readonly agentRepo: AgentRepo;
  private readonly ledgerRepo: LedgerRepo;
  private readonly modelRegistry: ModelRegistry;
  private readonly pricingCalculator: PricingCalculator;
  private readonly now: () => number;

  constructor(deps: LlmGatewayDependencies) {
    this.agentRepo = deps.agentRepo;
    this.ledgerRepo = deps.ledgerRepo;
    this.modelRegistry = deps.modelRegistry;
    this.pricingCalculator = deps.pricingCalculator ?? new PricingCalculator();
    this.now = deps.now ?? Date.now;
  }

  async generateTurn<TOOLS extends ToolSet = ToolSet>(
    params: LlmTurnParams<TOOLS>,
  ): Promise<LlmTurnResult> {
    const agent = this.requireLatestAgent(params.agentId);
    const baseModel = this.modelRegistry.resolveLanguageModel(agent, {
      ...(params.cliSessionKey !== undefined ? { cliSessionKey: params.cliSessionKey } : {}),
      ...(params.chatMode ? { chatMode: true } : {}),
      ...(params.worktreePath !== undefined ? { worktreePath: params.worktreePath } : {}),
      ...(params.cliSessionId !== undefined ? { cliSessionId: params.cliSessionId } : {}),
      ...(params.onCliSessionId !== undefined ? { onCliSessionId: params.onCliSessionId } : {}),
    });
    const capturedModelSteps: CapturedModelStep[] = [];
    const completedSteps: CapturedModelStep[] = [];
    const model = wrapModelForUsageTracking(baseModel, capturedModelSteps);
    const messages = buildFinalMessages(agent, params);
    const temperature = params.temperature ?? agent.temperature;
    const startedAt = this.now();

    let result;
    try {
      result = await generateText({
        model,
        messages,
        ...(!params.chatMode && params.tools ? { tools: params.tools } : {}),
        ...(!params.chatMode && params.toolChoice ? { toolChoice: params.toolChoice } : {}),
        ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        temperature,
        ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
        onStepFinish: (step) => {
          completedSteps.push({
            usage: step.usage,
            providerMetadata: step.providerMetadata,
          });
        },
      });
    } catch (error) {
      const stepsToBill =
        capturedModelSteps.length >= completedSteps.length ? capturedModelSteps : completedSteps;
      if (stepsToBill.length > 0) {
        const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
        const usageMetrics = normalizeUsageMetrics(
          agent.provider,
          sumStepUsages(stepsToBill),
          undefined,
          stepsToBill,
        );
        if (usageMetrics.inputTokens > 0 || usageMetrics.outputTokens > 0) {
          this.recordTurnLedger(agent, params, usageMetrics, latencyMs);
        }
      }
      throw unwrapPolicyOrApprovalError(error);
    }

    const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
    const usageMetrics = normalizeUsageMetrics(
      agent.provider,
      result.usage,
      result.providerMetadata,
      result.steps,
    );

    const { costUsd, ledgerEntry } = this.recordTurnLedger(agent, params, usageMetrics, latencyMs);

    return {
      agent,
      text: result.text,
      finishReason: result.finishReason,
      toolCalls: result.toolCalls.map((tc) => ({
        toolCallId: tc.toolCallId,
        toolName: String(tc.toolName),
        args: tc.args,
      })),
      toolResults: result.toolResults.map((tr) => ({
        toolCallId: tr.toolCallId,
        toolName: String(tr.toolName),
        result: tr.result,
      })),
      usage: {
        inputTokens: usageMetrics.inputTokens,
        cachedInputTokens: usageMetrics.cachedInputTokens,
        outputTokens: usageMetrics.outputTokens,
        costUsd,
        latencyMs,
      },
      ledgerEntry,
      providerMetadata: result.providerMetadata,
      stepsCount: result.steps.length,
    };
  }

  async *streamTurn<TOOLS extends ToolSet = ToolSet>(
    params: LlmTurnParams<TOOLS>,
  ): AsyncIterable<LlmStreamEvent> {
    const agent = this.requireLatestAgent(params.agentId);
    const baseModel = this.modelRegistry.resolveLanguageModel(agent, {
      ...(params.cliSessionKey !== undefined ? { cliSessionKey: params.cliSessionKey } : {}),
      ...(params.chatMode ? { chatMode: true } : {}),
      ...(params.worktreePath !== undefined ? { worktreePath: params.worktreePath } : {}),
      ...(params.cliSessionId !== undefined ? { cliSessionId: params.cliSessionId } : {}),
      ...(params.onCliSessionId !== undefined ? { onCliSessionId: params.onCliSessionId } : {}),
    });
    const capturedModelSteps: CapturedModelStep[] = [];
    const completedSteps: CapturedModelStep[] = [];
    const model = wrapModelForUsageTracking(baseModel, capturedModelSteps);
    const messages = buildFinalMessages(agent, params);
    const temperature = params.temperature ?? agent.temperature;
    const startedAt = this.now();

    const streamResult = streamText({
      model,
      messages,
      ...(!params.chatMode && params.tools ? { tools: params.tools } : {}),
      ...(!params.chatMode && params.toolChoice ? { toolChoice: params.toolChoice } : {}),
      ...(params.maxSteps !== undefined ? { maxSteps: params.maxSteps } : {}),
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      temperature,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
      onStepFinish: (step) => {
        completedSteps.push({
          usage: step.usage,
          providerMetadata: step.providerMetadata,
        });
      },
    });

    let sawError = false;
    let sawFinishPart = false;
    let ledgerRecorded = false;

    const settleStreamPromises = () =>
      Promise.allSettled([
        streamResult.text,
        streamResult.usage,
        streamResult.finishReason,
        streamResult.toolCalls,
        streamResult.toolResults,
        streamResult.providerMetadata,
        streamResult.steps,
      ]);

    try {
      for await (const part of streamResult.fullStream) {
        switch (part.type) {
          case 'text-delta':
            yield { type: 'text-delta', textDelta: part.textDelta };
            break;
          case 'reasoning':
            yield { type: 'reasoning', textDelta: part.textDelta };
            break;
          case 'tool-call':
            yield {
              type: 'tool-call',
              toolCallId: part.toolCallId,
              toolName: String(part.toolName),
              args: part.args,
            };
            break;
          case 'tool-result':
            yield {
              type: 'tool-result',
              toolCallId: part.toolCallId,
              toolName: String(part.toolName),
              result: part.result,
            };
            break;
          case 'error':
            sawError = true;
            yield { type: 'error', error: unwrapToolExecutionError(part.error) };
            break;
          case 'finish':
            sawFinishPart = true;
            break;
          default:
            break;
        }
      }

      if (!sawError && sawFinishPart) {
        const [text, totalUsage, finishReason, toolCalls, toolResults, providerMetadata, steps] =
          await Promise.all([
            streamResult.text,
            streamResult.usage,
            streamResult.finishReason,
            streamResult.toolCalls,
            streamResult.toolResults,
            streamResult.providerMetadata,
            streamResult.steps,
          ]);

        const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
        const usageMetrics = normalizeUsageMetrics(
          agent.provider,
          totalUsage,
          providerMetadata,
          steps,
        );

        const { costUsd, ledgerEntry } = this.recordTurnLedger(
          agent,
          params,
          usageMetrics,
          latencyMs,
        );
        ledgerRecorded = true;

        yield {
          type: 'finish',
          result: {
            agent,
            text,
            finishReason,
            toolCalls: toolCalls.map((tc) => ({
              toolCallId: tc.toolCallId,
              toolName: String(tc.toolName),
              args: tc.args,
            })),
            toolResults: toolResults.map((tr) => ({
              toolCallId: tr.toolCallId,
              toolName: String(tr.toolName),
              result: tr.result,
            })),
            usage: {
              inputTokens: usageMetrics.inputTokens,
              cachedInputTokens: usageMetrics.cachedInputTokens,
              outputTokens: usageMetrics.outputTokens,
              costUsd,
              latencyMs,
            },
            ledgerEntry,
            providerMetadata,
            stepsCount: steps.length,
          },
        };
      }
    } finally {
      if (sawFinishPart) {
        void settleStreamPromises();
      }
      if (!ledgerRecorded) {
        let stepsToBill: CapturedModelStep[] =
          capturedModelSteps.length >= completedSteps.length ? capturedModelSteps : completedSteps;
        let topMeta: ProviderMetadata | undefined;
        let resolvedTotalUsage: LanguageModelUsage | undefined;

        if (sawFinishPart) {
          const [usageRes, metaRes, stepsRes] = await Promise.allSettled([
            streamResult.usage,
            streamResult.providerMetadata,
            streamResult.steps,
          ]);
          if (usageRes.status === 'fulfilled') {
            resolvedTotalUsage = usageRes.value;
          }
          if (metaRes.status === 'fulfilled') {
            topMeta = metaRes.value;
          }
          if (stepsRes.status === 'fulfilled' && stepsRes.value.length > stepsToBill.length) {
            stepsToBill = stepsRes.value;
          }
        }

        if (stepsToBill.length > 0 || resolvedTotalUsage !== undefined) {
          const latencyMs = Math.max(0, Math.round(this.now() - startedAt));
          const usageMetrics = normalizeUsageMetrics(
            agent.provider,
            resolvedTotalUsage ?? sumStepUsages(stepsToBill),
            topMeta,
            stepsToBill,
          );
          if (usageMetrics.inputTokens > 0 || usageMetrics.outputTokens > 0) {
            this.recordTurnLedger(agent, params, usageMetrics, latencyMs);
          }
        }
      }
    }
  }

  private recordTurnLedger<TOOLS extends ToolSet>(
    agent: AgentProfile,
    params: LlmTurnParams<TOOLS>,
    usageMetrics: {
      inputTokens: number;
      cachedInputTokens: number;
      cacheCreationInputTokens: number;
      outputTokens: number;
    },
    latencyMs: number,
  ): { costUsd: number; ledgerEntry: TokenLedgerEntry } {
    const effectiveModel =
      agent.provider === 'cli_agent'
        ? agent.cliConfig?.subModel?.trim() || agent.model
        : agent.model;

    const costUsd = this.pricingCalculator.calculateCostUsd({
      provider: agent.provider,
      model: effectiveModel,
      inputTokens: usageMetrics.inputTokens,
      cachedInputTokens: usageMetrics.cachedInputTokens,
      cacheCreationInputTokens: usageMetrics.cacheCreationInputTokens,
      outputTokens: usageMetrics.outputTokens,
    });

    const ledgerEntry = this.ledgerRepo.record({
      projectId: params.projectId,
      taskRunId: params.taskRunId ?? null,
      agentId: agent.id,
      provider: agent.provider,
      model: effectiveModel,
      inputTokens: usageMetrics.inputTokens,
      cachedInputTokens: usageMetrics.cachedInputTokens,
      outputTokens: usageMetrics.outputTokens,
      costUsd,
      latencyMs,
    });

    return { costUsd, ledgerEntry };
  }

  private requireLatestAgent(agentId: string): AgentProfile {
    const agent = this.agentRepo.getById(agentId);
    if (!agent) {
      throw new Error(`Agent "${agentId}" not found in AgentRepo`);
    }
    return agent;
  }
}
