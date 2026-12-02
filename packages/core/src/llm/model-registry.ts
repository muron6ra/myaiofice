import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { EmbeddingModelV1, LanguageModelV1 } from '@ai-sdk/provider';
import type { AgentProfile } from '@myaioffice/shared';
import { CliAgentRunner, createCliLanguageModel } from './cli-agent-runner.js';

/** Runtime context forwarded to {@link ModelRegistry.resolveLanguageModel} for CLI session wiring. */
export interface LanguageModelRuntimeContext {
  cliSessionKey?: string;
  chatMode?: boolean;
  worktreePath?: string;
  cliSessionId?: string;
  onCliSessionId?: (sessionKey: string, sessionId: string) => void;
}

/** Environment overrides accepted by {@link ModelRegistry}. */
export interface ModelRegistryEnv {
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  OLLAMA_BASE_URL?: string;
  OPENAI_EMBEDDING_MODEL?: string;
  OLLAMA_EMBEDDING_MODEL?: string;
  GOOGLE_EMBEDDING_MODEL?: string;
}

/** Provider/model descriptor passed to embedding model resolution. */
export interface EmbeddingTarget {
  provider: 'openai' | 'ollama' | 'google';
  model: string;
}

/** Resolved AI SDK embedding model with provider metadata. */
export interface ResolvedEmbeddingModel {
  provider: 'openai' | 'ollama' | 'google';
  modelId: string;
  model: EmbeddingModelV1<string>;
}

/** Configuration for {@link ModelRegistry}, supporting custom factories for deterministic testing. */
export interface ModelRegistryOptions {
  env?: ModelRegistryEnv;
  cliAgentRunner?: CliAgentRunner;
  customLanguageModelFactory?: (
    agent: AgentProfile,
    runtimeCtx?: LanguageModelRuntimeContext,
  ) => LanguageModelV1;
  customEmbeddingModelFactory?: (target: EmbeddingTarget) => EmbeddingModelV1<string> | null;
}

const DEFAULT_EMBEDDING_MODELS: Record<'openai' | 'ollama' | 'google', string> = {
  openai: 'text-embedding-3-small',
  ollama: 'nomic-embed-text',
  google: 'text-embedding-004',
};

/**
 * Resolves AI SDK `LanguageModelV1` and `EmbeddingModelV1` instances dynamically
 * from live `AgentProfile` definitions and environment configuration.
 */
export class ModelRegistry {
  private readonly env: ModelRegistryEnv;
  private readonly cliAgentRunner: CliAgentRunner;
  private readonly customLanguageModelFactory?: (
    agent: AgentProfile,
    runtimeCtx?: LanguageModelRuntimeContext,
  ) => LanguageModelV1;
  private readonly customEmbeddingModelFactory?: (
    target: EmbeddingTarget,
  ) => EmbeddingModelV1<string> | null;

  constructor(options: ModelRegistryOptions = {}) {
    this.env = options.env ?? {};
    this.cliAgentRunner = options.cliAgentRunner ?? new CliAgentRunner();
    this.customLanguageModelFactory = options.customLanguageModelFactory;
    this.customEmbeddingModelFactory = options.customEmbeddingModelFactory;
  }

  getCliAgentRunner(): CliAgentRunner {
    return this.cliAgentRunner;
  }

  resolveLanguageModel(
    agent: AgentProfile,
    runtimeCtx?: LanguageModelRuntimeContext,
  ): LanguageModelV1 {
    if (this.customLanguageModelFactory) {
      return this.customLanguageModelFactory(agent, runtimeCtx);
    }

    switch (agent.provider) {
      case 'openai': {
        const provider = createOpenAI({
          apiKey: this.getEnv('OPENAI_API_KEY'),
        });
        return provider(agent.model);
      }

      case 'anthropic': {
        const provider = createAnthropic({
          apiKey: this.getEnv('ANTHROPIC_API_KEY'),
        });
        return provider(agent.model);
      }

      case 'google': {
        const provider = createGoogleGenerativeAI({
          apiKey: this.getEnv('GOOGLE_GENERATIVE_AI_API_KEY'),
        });
        return provider(agent.model);
      }

      case 'openrouter': {
        const provider = createOpenAI({
          name: 'openrouter',
          baseURL: 'https://openrouter.ai/api/v1',
          apiKey: this.getEnv('OPENROUTER_API_KEY'),
          compatibility: 'compatible',
        });
        return provider(agent.model);
      }

      case 'ollama': {
        const ollamaBaseUrl = this.getEnv('OLLAMA_BASE_URL')?.trim();
        const provider = createOpenAI({
          name: 'ollama',
          baseURL: ollamaBaseUrl || 'http://127.0.0.1:11434/v1',
          apiKey: 'ollama',
          compatibility: 'compatible',
        });
        return provider(agent.model);
      }

      case 'cli_agent': {
        return createCliLanguageModel({
          agent,
          cliRunner: this.cliAgentRunner,
          ...(runtimeCtx?.chatMode ? { chatMode: true } : {}),
          ...(runtimeCtx?.cliSessionKey ? { cliSessionKey: runtimeCtx.cliSessionKey } : {}),
          ...(runtimeCtx?.worktreePath ? { worktreePath: runtimeCtx.worktreePath } : {}),
          ...(runtimeCtx?.cliSessionId ? { cliSessionId: runtimeCtx.cliSessionId } : {}),
          ...(runtimeCtx?.onCliSessionId ? { onSessionId: runtimeCtx.onCliSessionId } : {}),
        });
      }
    }
  }

  resolveEmbeddingModel(preferred?: Partial<EmbeddingTarget>): ResolvedEmbeddingModel | null {
    if (this.customEmbeddingModelFactory) {
      const targetProvider = preferred?.provider ?? 'openai';
      const targetModel = preferred?.model ?? this.defaultEmbeddingModelFor(targetProvider);
      const custom = this.customEmbeddingModelFactory({
        provider: targetProvider,
        model: targetModel,
      });
      if (custom) {
        return {
          provider: targetProvider,
          modelId: targetModel,
          model: custom,
        };
      }
    }

    const openAiKey = this.getEnv('OPENAI_API_KEY')?.trim();
    const ollamaUrl = this.getEnv('OLLAMA_BASE_URL')?.trim();
    const googleKey = this.getEnv('GOOGLE_GENERATIVE_AI_API_KEY')?.trim();

    if (preferred?.provider === 'openai') {
      if (!openAiKey) return null;
      const modelId = preferred.model ?? this.defaultEmbeddingModelFor('openai');
      return {
        provider: 'openai',
        modelId,
        model: createOpenAI({ apiKey: openAiKey }).textEmbeddingModel(modelId),
      };
    }

    if (preferred?.provider === 'ollama') {
      const modelId = preferred.model ?? this.defaultEmbeddingModelFor('ollama');
      return {
        provider: 'ollama',
        modelId,
        model: createOpenAI({
          name: 'ollama',
          baseURL: ollamaUrl || 'http://127.0.0.1:11434/v1',
          apiKey: 'ollama',
          compatibility: 'compatible',
        }).textEmbeddingModel(modelId),
      };
    }

    if (preferred?.provider === 'google') {
      if (!googleKey) return null;
      const modelId = preferred.model ?? this.defaultEmbeddingModelFor('google');
      return {
        provider: 'google',
        modelId,
        model: createGoogleGenerativeAI({ apiKey: googleKey }).textEmbeddingModel(modelId),
      };
    }

    if (openAiKey) {
      const modelId = this.defaultEmbeddingModelFor('openai');
      return {
        provider: 'openai',
        modelId,
        model: createOpenAI({ apiKey: openAiKey }).textEmbeddingModel(modelId),
      };
    }

    if (ollamaUrl) {
      const modelId = this.defaultEmbeddingModelFor('ollama');
      return {
        provider: 'ollama',
        modelId,
        model: createOpenAI({
          name: 'ollama',
          baseURL: ollamaUrl,
          apiKey: 'ollama',
          compatibility: 'compatible',
        }).textEmbeddingModel(modelId),
      };
    }

    return null;
  }

  private defaultEmbeddingModelFor(provider: 'openai' | 'ollama' | 'google'): string {
    switch (provider) {
      case 'openai':
        return this.getEnv('OPENAI_EMBEDDING_MODEL')?.trim() || DEFAULT_EMBEDDING_MODELS.openai;
      case 'ollama':
        return this.getEnv('OLLAMA_EMBEDDING_MODEL')?.trim() || DEFAULT_EMBEDDING_MODELS.ollama;
      case 'google':
        return this.getEnv('GOOGLE_EMBEDDING_MODEL')?.trim() || DEFAULT_EMBEDDING_MODELS.google;
    }
  }

  private getEnv(key: keyof ModelRegistryEnv): string | undefined {
    if (Object.prototype.hasOwnProperty.call(this.env, key)) {
      return this.env[key];
    }
    return process.env[key];
  }
}
