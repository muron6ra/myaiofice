import { afterEach, describe, expect, it, vi } from 'vitest';
import { tool, type LanguageModelV1Prompt } from 'ai';
import { MockEmbeddingModelV1, MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import { ApprovalRequiredError, PolicyDeniedError } from '../../src/tools/errors.js';
import {
  CliAgentRunner,
  DETERMINISTIC_EMBEDDING_DIMS,
  EmbeddingService,
  LlmGateway,
  ModelRegistry,
  PricingCalculator,
  computeDeterministicEmbedding,
  type LlmStreamEvent,
} from '../../src/llm/index.js';

describe('@myaioffice/core LLM Gateway, ModelRegistry, Pricing & Embeddings', () => {
  const openDbs: OfficeDatabase[] = [];

  function makeDb() {
    const officeDb = new OfficeDatabase(':memory:');
    openDbs.push(officeDb);
    return { officeDb, repos: createRepositories(officeDb) };
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  describe('PricingCalculator', () => {
    it('calculates non-cached vs cached token costs across openai, anthropic, google, openrouter, and ollama', () => {
      const pricing = new PricingCalculator();

      // OpenAI gpt-4o: input $2.50/1M, cached $1.25/1M, output $10.00/1M
      // 1,000,000 total input with 600,000 cached => 400k * 2.50 + 600k * 1.25 + 200k * 10.00
      const openaiCost = pricing.calculateCostUsd({
        provider: 'openai',
        model: 'gpt-4o',
        inputTokens: 1_000_000,
        cachedInputTokens: 600_000,
        outputTokens: 200_000,
      });
      expect(openaiCost).toBeCloseTo(0.4 * 2.5 + 0.6 * 1.25 + 0.2 * 10.0, 8);

      // Anthropic claude-sonnet-4-20250514 matches claude-sonnet-4:
      // input $3.00/1M, cached $0.30/1M, output $15.00/1M
      const anthropicCost = pricing.calculateCostUsd({
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        inputTokens: 1_000_000,
        cachedInputTokens: 800_000,
        outputTokens: 100_000,
      });
      expect(anthropicCost).toBeCloseTo(0.2 * 3.0 + 0.8 * 0.3 + 0.1 * 15.0, 8);

      // Google gemini-2.5-flash: input $0.15/1M, cached $0.0375/1M, output $0.60/1M
      const googleCost = pricing.calculateCostUsd({
        provider: 'google',
        model: 'gemini-2.5-flash',
        inputTokens: 500_000,
        cachedInputTokens: 200_000,
        outputTokens: 100_000,
      });
      expect(googleCost).toBeCloseTo(0.3 * 0.15 + 0.2 * 0.0375 + 0.1 * 0.6, 8);

      // OpenRouter fallback for arbitrary vendor model
      const openrouterCost = pricing.calculateCostUsd({
        provider: 'openrouter',
        model: 'meta-llama/llama-3.3-70b-instruct',
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 500_000,
      });
      expect(openrouterCost).toBeGreaterThan(0);

      // Ollama is always $0
      const ollamaCost = pricing.calculateCostUsd({
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        inputTokens: 2_000_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 500_000,
      });
      expect(ollamaCost).toBe(0);

      // Verify additional model variants resolve accurately (including longest-prefix match gpt-4o-mini vs gpt-4o)
      expect(
        pricing.calculateCostUsd({
          provider: 'openai',
          model: 'gpt-4o-mini-2024-07-18',
          inputTokens: 1_000_000,
          cachedInputTokens: 0,
          outputTokens: 0,
        }),
      ).toBeCloseTo(0.15, 8);
      expect(
        pricing.calculateCostUsd({
          provider: 'openai',
          model: 'gpt-4.1-mini',
          inputTokens: 1_000_000,
          cachedInputTokens: 500_000,
          outputTokens: 1_000_000,
        }),
      ).toBeCloseTo(0.5 * 0.4 + 0.5 * 0.1 + 1.6, 8);
      expect(
        pricing.calculateCostUsd({
          provider: 'anthropic',
          model: 'claude-3-5-haiku-20241022',
          inputTokens: 1_000_000,
          cachedInputTokens: 500_000,
          outputTokens: 0,
        }),
      ).toBeCloseTo(0.5 * 0.8 + 0.5 * 0.08, 8);
      expect(
        pricing.calculateCostUsd({
          provider: 'google',
          model: 'gemini-2.5-pro',
          inputTokens: 1_000_000,
          cachedInputTokens: 0,
          outputTokens: 1_000_000,
        }),
      ).toBeCloseTo(11.25, 8);
    });

    it('guards against negative tokens and cachedInputTokens exceeding inputTokens', () => {
      const pricing = new PricingCalculator();
      const cost = pricing.calculateCostUsd({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 1000,
        cachedInputTokens: 5000,
        outputTokens: 0,
      });
      // All 1000 input tokens treated as cached, non-cached = 0
      expect(cost).toBeCloseTo((1000 * 0.075) / 1_000_000, 10);
    });

    it('normalizes OpenRouter dot/hyphen model variants and bills Anthropic cacheCreationInputTokens at 1.25x', () => {
      const pricing = new PricingCalculator();

      // OpenRouter anthropic/claude-3.5-sonnet -> claude-3-5-sonnet ($3.00 / $0.30 / $15.00)
      const orClaude = pricing.calculateCostUsd({
        provider: 'openrouter',
        model: 'anthropic/claude-3.5-sonnet',
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 100_000,
      });
      expect(orClaude).toBeCloseTo(3.0 + 1.5, 8);

      // OpenRouter anthropic/claude-3.5-haiku -> claude-3-5-haiku ($0.80 / $0.08 / $4.00)
      const orHaiku = pricing.calculateCostUsd({
        provider: 'openrouter',
        model: 'anthropic/claude-3.5-haiku',
        inputTokens: 1_000_000,
        cachedInputTokens: 500_000,
        outputTokens: 0,
      });
      expect(orHaiku).toBeCloseTo(0.5 * 0.8 + 0.5 * 0.08, 8);

      // Anthropic cacheCreationInputTokens billed at 1.25x input rate:
      // 1,000,000 total input = 400k non-cached + 400k cache creation (1.25x * 3.0 = 3.75) + 200k cache read (0.30)
      const cacheWriteCost = pricing.calculateCostUsd({
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        inputTokens: 1_000_000,
        cachedInputTokens: 200_000,
        cacheCreationInputTokens: 400_000,
        outputTokens: 100_000,
      });
      expect(cacheWriteCost).toBeCloseTo(
        0.4 * 3.0 + 0.4 * (3.0 * 1.25) + 0.2 * 0.3 + 0.1 * 15.0,
        8,
      );
    });
  });

  describe('ModelRegistry', () => {
    it('resolves provider-specific LanguageModelV1 instances for all 5 providers', () => {
      const { repos } = makeDb();
      const registry = new ModelRegistry({
        env: {
          OPENAI_API_KEY: 'sk-openai-test',
          ANTHROPIC_API_KEY: 'sk-anthropic-test',
          GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google-test',
          OPENROUTER_API_KEY: 'sk-openrouter-test',
          OLLAMA_BASE_URL: 'http://127.0.0.1:11434/v1',
        },
      });

      const base = {
        projectId: null,
        systemPrompt: 'Test prompt',
        temperature: 0.2,
        maxContextTokens: 16000,
        builtinTools: [],
        mcpServerIds: [],
        isActive: true,
      };

      const openaiAgent = repos.agents.create({
        ...base,
        slug: '@oai',
        name: 'OAI',
        roleKind: 'router',
        provider: 'openai',
        model: 'gpt-4o-mini',
      });
      const anthropicAgent = repos.agents.create({
        ...base,
        slug: '@ant',
        name: 'ANT',
        roleKind: 'manager',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      });
      const googleAgent = repos.agents.create({
        ...base,
        slug: '@goo',
        name: 'GOO',
        roleKind: 'specialist',
        provider: 'google',
        model: 'gemini-2.5-flash',
      });
      const openrouterAgent = repos.agents.create({
        ...base,
        slug: '@or',
        name: 'OR',
        roleKind: 'specialist',
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4',
      });
      const ollamaAgent = repos.agents.create({
        ...base,
        slug: '@oll',
        name: 'OLL',
        roleKind: 'specialist',
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
      });

      const mOpenai = registry.resolveLanguageModel(openaiAgent);
      const mAnthropic = registry.resolveLanguageModel(anthropicAgent);
      const mGoogle = registry.resolveLanguageModel(googleAgent);
      const mOpenrouter = registry.resolveLanguageModel(openrouterAgent);
      const mOllama = registry.resolveLanguageModel(ollamaAgent);

      expect(mOpenai.modelId).toBe('gpt-4o-mini');
      expect(mAnthropic.modelId).toBe('claude-sonnet-4-20250514');
      expect(mGoogle.modelId).toBe('gemini-2.5-flash');
      expect(mOpenrouter.modelId).toBe('anthropic/claude-sonnet-4');
      expect(mOpenrouter.provider).toContain('openrouter');
      expect(mOllama.modelId).toBe('qwen2.5-coder:7b');
      expect(mOllama.provider).toContain('ollama');
    });
  });

  describe('LlmGateway prompt caching, ledger persistence, streaming, and live hot-swap', () => {
    it('attaches Anthropic ephemeral cacheControl ONLY on Layer 1 staticSystemPrefix and records cached_input_tokens in LedgerRepo', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'CacheProj', rootPath: 'C:/repos/cache' });
      const [_, manager] = repos.agents.seedDefaultAgents();
      expect(manager!.provider).toBe('anthropic');

      const capturedPrompts: LanguageModelV1Prompt[] = [];

      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doGenerate: async (options) => {
              capturedPrompts.push(options.prompt);
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: {
                  // Anthropic SDK reports uncached input_tokens in promptTokens
                  promptTokens: 300,
                  completionTokens: 120,
                },
                text: 'Plan ready.',
                providerMetadata: {
                  anthropic: {
                    cacheCreationInputTokens: 0,
                    cacheReadInputTokens: 700,
                  },
                },
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const result = await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        taskRunId: 'task-cache-1',
        staticSystemPrefix: 'Role: Manager\nProject Digest: TypeScript monorepo',
        dynamicSystemContext: 'Working State: goal=Add refund; Recent summary: ...',
        messages: [{ role: 'user', content: 'Build the refund plan' }],
      });

      expect(result.text).toBe('Plan ready.');
      expect(capturedPrompts).toHaveLength(1);
      const sentPrompt = capturedPrompts[0]!;
      expect(sentPrompt[0]).toMatchObject({
        role: 'system',
        content: 'Role: Manager\nProject Digest: TypeScript monorepo',
        providerMetadata: {
          anthropic: {
            cacheControl: { type: 'ephemeral' },
          },
        },
      });
      // Dynamic Layer 2/3 system message stays uncached
      expect(sentPrompt[1]).toMatchObject({
        role: 'system',
        content: 'Working State: goal=Add refund; Recent summary: ...',
      });
      expect(sentPrompt[1]?.providerMetadata?.anthropic).toBeUndefined();

      // Ledger persists total input (300 uncached + 700 cache read = 1000), 700 cached, 120 output
      expect(result.ledgerEntry.cachedInputTokens).toBe(700);
      expect(result.ledgerEntry.inputTokens).toBe(1000);
      expect(result.ledgerEntry.outputTokens).toBe(120);
      expect(result.ledgerEntry.provider).toBe('anthropic');
      expect(result.ledgerEntry.costUsd).toBeGreaterThan(0);

      const persisted = repos.ledger.listByTask('task-cache-1');
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.cachedInputTokens).toBe(700);
      expect(persisted[0]?.inputTokens).toBe(1000);

      const summary = repos.ledger.summarizeByTask('task-cache-1');
      expect(summary?.cacheHitRatio).toBeCloseTo(0.7, 5);
    });

    it('accepts AssembledContext-compatible context object directly in generateTurn', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'CtxProj', rootPath: 'C:/repos/ctx' });
      const [_, manager] = repos.agents.seedDefaultAgents();

      const capturedPrompts: LanguageModelV1Prompt[] = [];
      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doGenerate: async (options) => {
              capturedPrompts.push(options.prompt);
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: { promptTokens: 120, completionTokens: 30 },
                text: 'Context consumed.',
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const res = await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        context: {
          staticSystemPrefix: 'Layer 1 Static',
          systemMessagesForLlm: [
            { role: 'system', content: 'Layer 1 Static' },
            { role: 'system', content: 'Layer 2/3 Dynamic' },
          ],
          chatMessagesForLlm: [{ role: 'user', content: 'Execute task' }],
        },
      });

      expect(res.text).toBe('Context consumed.');
      expect(capturedPrompts[0]?.[0]?.providerMetadata).toEqual({
        anthropic: { cacheControl: { type: 'ephemeral' } },
      });
      expect(capturedPrompts[0]?.[1]?.providerMetadata?.anthropic).toBeUndefined();
      expect(capturedPrompts[0]?.[2]).toMatchObject({ role: 'user' });
    });

    it('streams deltas, tool calls, and final usage into LedgerRepo via streamTurn', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'StreamProj', rootPath: 'C:/repos/stream' });
      const backend = repos.agents.create({
        slug: '@backend-stream',
        name: 'Backend',
        roleKind: 'specialist',
        systemPrompt: 'Write code',
        provider: 'openai',
        model: 'gpt-4o',
      });

      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: 'openai.chat',
            modelId: agent.model,
            doStream: async () => ({
              rawCall: { rawPrompt: null, rawSettings: {} },
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-delta', textDelta: 'Checking ' },
                  { type: 'text-delta', textDelta: 'files...' },
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'tc-1',
                    toolName: 'echo_tool',
                    args: JSON.stringify({ msg: 'hi' }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { promptTokens: 500, completionTokens: 40 },
                    providerMetadata: {
                      openai: { cachedPromptTokens: 200 },
                    },
                  },
                ],
                initialDelayInMs: null,
                chunkDelayInMs: null,
              }),
            }),
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const events: LlmStreamEvent[] = [];
      for await (const ev of gateway.streamTurn({
        agentId: backend.id,
        projectId: project.id,
        staticSystemPrefix: 'Static',
        prompt: 'Inspect repo',
        tools: {
          echo_tool: tool({
            description: 'Echoes text',
            parameters: z.object({ msg: z.string() }),
            execute: async ({ msg }) => ({ echoed: msg }),
          }),
        },
      })) {
        events.push(ev);
      }

      const deltas = events
        .filter((e): e is Extract<LlmStreamEvent, { type: 'text-delta' }> => e.type === 'text-delta')
        .map((e) => e.textDelta)
        .join('');
      expect(deltas).toBe('Checking files...');
      expect(events.some((e) => e.type === 'tool-call' && e.toolName === 'echo_tool')).toBe(true);
      expect(events.some((e) => e.type === 'tool-result' && e.toolName === 'echo_tool')).toBe(true);

      const finishEvent = events.find(
        (e): e is Extract<LlmStreamEvent, { type: 'finish' }> => e.type === 'finish',
      );
      expect(finishEvent).toBeDefined();
      expect(finishEvent!.result.usage.cachedInputTokens).toBe(200);
      expect(finishEvent!.result.usage.inputTokens).toBe(500);
      expect(repos.ledger.listByProject(project.id)).toHaveLength(1);
    });

    it('hot-swaps provider, model, temperature, and maxContextTokens on the very next turn after AgentRepo.update', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'SwapProj', rootPath: 'C:/repos/swap' });
      const agent = repos.agents.create({
        projectId: project.id,
        slug: '@backend',
        name: 'Backend',
        roleKind: 'specialist',
        systemPrompt: 'Initial prompt',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        temperature: 0.4,
        maxContextTokens: 32000,
      });

      const observedCalls: Array<{
        provider: string;
        model: string;
        temperature: number | undefined;
        hasAnthropicCacheMarker: boolean;
      }> = [];

      const registry = new ModelRegistry({
        customLanguageModelFactory: (liveAgent) =>
          new MockLanguageModelV1({
            provider: `${liveAgent.provider}.custom`,
            modelId: liveAgent.model,
            doGenerate: async (options) => {
              const firstSys = options.prompt[0];
              observedCalls.push({
                provider: liveAgent.provider,
                model: liveAgent.model,
                temperature: options.temperature,
                hasAnthropicCacheMarker: Boolean(firstSys?.providerMetadata?.anthropic),
              });
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: { promptTokens: 100, completionTokens: 20 },
                text: `reply-from-${liveAgent.model}`,
              };
            },
            doStream: async (options) => {
              const firstSys = options.prompt[0];
              observedCalls.push({
                provider: liveAgent.provider,
                model: liveAgent.model,
                temperature: options.temperature,
                hasAnthropicCacheMarker: Boolean(firstSys?.providerMetadata?.anthropic),
              });
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    { type: 'text-delta', textDelta: `stream-from-${liveAgent.model}` },
                    {
                      type: 'finish',
                      finishReason: 'stop',
                      usage: { promptTokens: 80, completionTokens: 10 },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const turn1 = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        staticSystemPrefix: 'Static layer 1',
        prompt: 'Turn 1',
      });
      expect(turn1.text).toBe('reply-from-claude-sonnet-4-20250514');
      expect(turn1.agent.maxContextTokens).toBe(32000);

      // Mid-task hot swap!
      repos.agents.update(agent.id, {
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        maxContextTokens: 8000,
        temperature: 0.05,
      });

      // Next turn immediately reflects updated provider, model, temperature, maxContextTokens, and strips Anthropic cache marker
      const turn2 = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        systemMessages: [
          {
            role: 'system',
            content: 'Static layer 1',
            providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
          },
        ],
        prompt: 'Turn 2',
      });
      expect(turn2.text).toBe('reply-from-qwen2.5-coder:7b');
      expect(turn2.agent.provider).toBe('ollama');
      expect(turn2.agent.model).toBe('qwen2.5-coder:7b');
      expect(turn2.agent.maxContextTokens).toBe(8000);
      expect(turn2.ledgerEntry.costUsd).toBe(0);

      // Stream turn also reflects hot-swap
      for await (const _ of gateway.streamTurn({
        agentId: agent.id,
        projectId: project.id,
        staticSystemPrefix: 'Static layer 1',
        prompt: 'Turn 3',
      })) {
        // drain
      }

      expect(observedCalls).toEqual([
        {
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          temperature: 0.4,
          hasAnthropicCacheMarker: true,
        },
        {
          provider: 'ollama',
          model: 'qwen2.5-coder:7b',
          temperature: 0.05,
          hasAnthropicCacheMarker: false,
        },
        {
          provider: 'ollama',
          model: 'qwen2.5-coder:7b',
          temperature: 0.05,
          hasAnthropicCacheMarker: false,
        },
      ]);
    });

    it('defaults omitted staticSystemPrefix to agent.systemPrompt when dynamicSystemContext is provided and never caches dynamicSystemContext', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'DynCacheProj', rootPath: 'C:/repos/dyncache' });
      const [_, manager] = repos.agents.seedDefaultAgents();

      const capturedPrompts: LanguageModelV1Prompt[] = [];
      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doGenerate: async (options) => {
              capturedPrompts.push(options.prompt);
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: { promptTokens: 200, completionTokens: 20 },
                text: 'ok',
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      // Case 1: staticSystemPrefix omitted -> defaults to agent.systemPrompt (cached), dynamicSystemContext uncached
      await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        dynamicSystemContext: 'Dynamic working memory block',
        prompt: 'Proceed',
      });

      expect(capturedPrompts[0]?.[0]).toMatchObject({
        role: 'system',
        content: manager!.systemPrompt,
        providerMetadata: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      });
      expect(capturedPrompts[0]?.[1]).toMatchObject({
        role: 'system',
        content: 'Dynamic working memory block',
      });
      expect(capturedPrompts[0]?.[1]?.providerMetadata?.anthropic).toBeUndefined();

      // Case 2: explicit empty staticSystemPrefix: '' -> dynamicSystemContext MUST NEVER get cacheControl
      await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        staticSystemPrefix: '',
        dynamicSystemContext: 'Dynamic only context',
        prompt: 'Proceed',
      });

      expect(capturedPrompts[1]?.[0]).toMatchObject({
        role: 'system',
        content: 'Dynamic only context',
      });
      expect(capturedPrompts[1]?.[0]?.providerMetadata?.anthropic).toBeUndefined();
    });

    it('unwraps ApprovalRequiredError and PolicyDeniedError from ToolExecutionError in generateTurn and still records LedgerRepo usage', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'ApproveProj', rootPath: 'C:/repos/approve' });
      const thread = repos.threads.create({ projectId: project.id, title: 'Approval Thread' });
      const [_, manager] = repos.agents.seedDefaultAgents();
      const task = repos.tasks.createTask({
        projectId: project.id,
        threadId: thread.id,
        goal: 'Deploy branch',
        baseBranch: 'main',
      });
      const approval = repos.approvals.create({
        taskRunId: task.id,
        agentId: manager!.id,
        actionKind: 'git_push',
        payload: { command: 'git push origin ai-office/task-1' },
      });

      let step = 0;
      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doGenerate: async () => {
              step += 1;
              if (step === 1) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 400, completionTokens: 50 },
                  providerMetadata: {
                    anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 600 },
                  },
                  toolCalls: [
                    {
                      toolCallType: 'function',
                      toolCallId: 'tc-read',
                      toolName: 'read_status',
                      args: JSON.stringify({}),
                    },
                  ],
                };
              }
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'tool-calls',
                usage: { promptTokens: 300, completionTokens: 30 },
                providerMetadata: {
                  anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 700 },
                },
                toolCalls: [
                  {
                    toolCallType: 'function',
                    toolCallId: 'tc-push',
                    toolName: 'git_push',
                    args: JSON.stringify({}),
                  },
                ],
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      await expect(
        gateway.generateTurn({
          agentId: manager!.id,
          projectId: project.id,
          taskRunId: task.id,
          maxSteps: 3,
          prompt: 'Push changes',
          tools: {
            read_status: tool({
              description: 'Reads git status',
              parameters: z.object({}),
              execute: async () => ({ clean: true }),
            }),
            git_push: tool({
              description: 'Pushes git branch',
              parameters: z.object({}),
              execute: async (): Promise<unknown> => {
                throw new ApprovalRequiredError(approval);
              },
            }),
          },
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof ApprovalRequiredError && err.approvalRequest.id === approval.id,
      );

      // Tokens across both step 1 (1000 in / 600 cached / 50 out) and step 2 (1000 in / 700 cached / 30 out) were recorded!
      const ledgerEntries = repos.ledger.listByTask(task.id);
      expect(ledgerEntries).toHaveLength(1);
      expect(ledgerEntries[0]?.inputTokens).toBe(2000);
      expect(ledgerEntries[0]?.cachedInputTokens).toBe(1300);
      expect(ledgerEntries[0]?.outputTokens).toBe(80);
      expect(ledgerEntries[0]?.costUsd).toBeGreaterThan(0);

      // Also verify PolicyDeniedError is unwrapped cleanly on single-step tool throw
      const denyAgent = repos.agents.create({
        projectId: project.id,
        slug: '@deny-tester',
        name: 'Deny Tester',
        roleKind: 'specialist',
        systemPrompt: 'Test',
        provider: 'openai',
        model: 'gpt-4o-mini',
      });
      const denyRegistry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: 'openai.chat',
            modelId: agent.model,
            doGenerate: async () => ({
              rawCall: { rawPrompt: null, rawSettings: {} },
              finishReason: 'tool-calls',
              usage: { promptTokens: 150, completionTokens: 25 },
              toolCalls: [
                {
                  toolCallType: 'function',
                  toolCallId: 'tc-deny',
                  toolName: 'danger',
                  args: '{}',
                },
              ],
            }),
          }),
      });
      const denyGateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: denyRegistry,
      });

      await expect(
        denyGateway.generateTurn({
          agentId: denyAgent.id,
          projectId: project.id,
          prompt: 'Run dangerous cmd',
          tools: {
            danger: tool({
              description: 'Denied tool',
              parameters: z.object({}),
              execute: async (): Promise<unknown> => {
                throw new PolicyDeniedError({ verdict: 'DENY', reason: 'Forbidden path' });
              },
            }),
          },
        }),
      ).rejects.toBeInstanceOf(PolicyDeniedError);
    });

    it('unwraps ApprovalRequiredError in streamTurn error events and records consumed LedgerRepo tokens without unhandled rejections', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'StreamApprove', rootPath: 'C:/repos/strapprove' });
      const thread = repos.threads.create({ projectId: project.id, title: 'Stream Approval Thread' });
      const [_, manager] = repos.agents.seedDefaultAgents();
      const task = repos.tasks.createTask({
        projectId: project.id,
        threadId: thread.id,
        goal: 'Stream deploy',
        baseBranch: 'main',
      });
      const approval = repos.approvals.create({
        taskRunId: task.id,
        agentId: manager!.id,
        actionKind: 'git_push',
        payload: { command: 'git push origin main' },
      });

      let step = 0;
      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doStream: async () => {
              step += 1;
              if (step === 1) {
                return {
                  rawCall: { rawPrompt: null, rawSettings: {} },
                  stream: simulateReadableStream({
                    chunks: [
                      {
                        type: 'tool-call',
                        toolCallType: 'function',
                        toolCallId: 'tc-1',
                        toolName: 'read_status',
                        args: '{}',
                      },
                      {
                        type: 'finish',
                        finishReason: 'tool-calls',
                        usage: { promptTokens: 250, completionTokens: 20 },
                        providerMetadata: {
                          anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 500 },
                        },
                      },
                    ],
                    initialDelayInMs: null,
                    chunkDelayInMs: null,
                  }),
                };
              }
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-2',
                      toolName: 'git_push',
                      args: '{}',
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 350, completionTokens: 15 },
                      providerMetadata: {
                        anthropic: { cacheCreationInputTokens: 0, cacheReadInputTokens: 500 },
                      },
                    },
                  ],
                  initialDelayInMs: null,
                  chunkDelayInMs: null,
                }),
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const events: LlmStreamEvent[] = [];
      for await (const ev of gateway.streamTurn({
        agentId: manager!.id,
        projectId: project.id,
        taskRunId: task.id,
        maxSteps: 3,
        prompt: 'Push now',
        tools: {
          read_status: tool({
            description: 'Read status',
            parameters: z.object({}),
            execute: async () => ({ ok: true }),
          }),
          git_push: tool({
            description: 'Push branch',
            parameters: z.object({}),
            execute: async (): Promise<unknown> => {
              throw new ApprovalRequiredError(approval);
            },
          }),
        },
      })) {
        events.push(ev);
      }

      const errorEvent = events.find(
        (e): e is Extract<LlmStreamEvent, { type: 'error' }> => e.type === 'error',
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent!.error).toBeInstanceOf(ApprovalRequiredError);
      expect((errorEvent!.error as ApprovalRequiredError).approvalRequest.id).toBe(approval.id);
      expect(events.some((e) => e.type === 'finish')).toBe(false);

      const ledgerEntries = repos.ledger.listByTask(task.id);
      expect(ledgerEntries).toHaveLength(1);
      // Step 1: 250 + 500 = 750 in, 500 cached, 20 out; Step 2: 350 + 500 = 850 in, 500 cached, 15 out
      expect(ledgerEntries[0]?.inputTokens).toBe(1600);
      expect(ledgerEntries[0]?.cachedInputTokens).toBe(1000);
      expect(ledgerEntries[0]?.outputTokens).toBe(35);
      expect(ledgerEntries[0]?.costUsd).toBeGreaterThan(0);
    });
  });

  describe('EmbeddingService', () => {
    it('computes deterministic L2-normalized 256-dim offline embeddings when no external provider is configured', async () => {
      const service = new EmbeddingService();
      expect(service.isUsingFallback()).toBe(true);

      const v1 = await service.embedOne('store payment amount_cents integer in sqlite');
      const v1Again = await service.embedOne('store payment amount_cents integer in sqlite');
      const vRelated = await service.embedOne('payment amount_cents column in sqlite database');
      const vUnrelated = await service.embedOne('css tailwind button hover animation color');

      expect(v1).toBeInstanceOf(Float32Array);
      expect(v1.length).toBe(DETERMINISTIC_EMBEDDING_DIMS);
      expect(Array.from(v1)).toEqual(Array.from(v1Again));

      const norm = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
      expect(norm).toBeCloseTo(1, 5);

      const dot = (a: Float32Array, b: Float32Array) =>
        a.reduce((sum, val, idx) => sum + val * b[idx]!, 0);
      expect(dot(v1, vRelated)).toBeGreaterThan(dot(v1, vUnrelated));

      // Empty text yields zero vector
      const vEmpty = computeDeterministicEmbedding('   ', 256);
      expect(vEmpty.every((x) => x === 0)).toBe(true);
    });

    it('uses configured AI SDK embedding model via embedMany when ModelRegistry resolves one', async () => {
      const doEmbedSpy = vi.fn(async ({ values }: { values: string[] }) => ({
        embeddings: values.map((_, i) => [i + 1, 0, 0]),
        usage: { tokens: values.length * 4 },
      }));

      const registry = new ModelRegistry({
        customEmbeddingModelFactory: () =>
          new MockEmbeddingModelV1({
            provider: 'openai.embedding',
            modelId: 'text-embedding-3-small',
            maxEmbeddingsPerCall: 100,
            doEmbed: doEmbedSpy,
          }),
      });

      const service = new EmbeddingService({
        modelRegistry: registry,
        preferredProvider: 'openai',
      });
      expect(service.isUsingFallback()).toBe(false);

      const vectors = await service.embed(['alpha', 'beta']);
      expect(doEmbedSpy).toHaveBeenCalledTimes(1);
      expect(vectors).toHaveLength(2);
      expect(Array.from(vectors[0]!)).toEqual([1, 0, 0]);
      expect(Array.from(vectors[1]!)).toEqual([2, 0, 0]);
    });

    it('falls back cleanly to computeDeterministicEmbedding when external embedding API rejects', async () => {
      const registry = new ModelRegistry({
        customEmbeddingModelFactory: () =>
          new MockEmbeddingModelV1({
            provider: 'openai.embedding',
            modelId: 'text-embedding-3-small',
            maxEmbeddingsPerCall: 100,
            doEmbed: async () => {
              throw new Error('429 rate limited');
            },
          }),
      });

      const service = new EmbeddingService({
        modelRegistry: registry,
        preferredProvider: 'openai',
      });

      const fallbackVecs = await service.embed(['post-merge summary', 'second chunk']);
      expect(fallbackVecs).toHaveLength(2);
      expect(Array.from(fallbackVecs[0]!)).toEqual(
        Array.from(computeDeterministicEmbedding('post-merge summary')),
      );
      expect(Array.from(fallbackVecs[1]!)).toEqual(
        Array.from(computeDeterministicEmbedding('second chunk')),
      );
    });
  });

  describe('Audit Minor Hardening (Layer 1 Cache Guard & CLI Ledger Metadata)', () => {
    it('never caches dynamic Layer 2/3 text on Anthropic when params.systemMessages is passed directly with empty Layer 1', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'Layer1Guard', rootPath: 'C:/repos/l1' });
      const [_, manager] = repos.agents.seedDefaultAgents();

      const capturedPrompts: LanguageModelV1Prompt[] = [];
      const registry = new ModelRegistry({
        customLanguageModelFactory: (agent) =>
          new MockLanguageModelV1({
            provider: `${agent.provider}.messages`,
            modelId: agent.model,
            doGenerate: async (options) => {
              capturedPrompts.push(options.prompt);
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                finishReason: 'stop',
                usage: { promptTokens: 50, completionTokens: 10 },
                text: 'ok',
              };
            },
          }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      // Case A: systemMessages passed with explicit empty staticSystemPrefix
      await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        staticSystemPrefix: '',
        systemMessages: [{ role: 'system', content: 'Dynamic context only' }],
        prompt: 'Go',
      });
      expect(capturedPrompts[0]?.[0]?.providerMetadata?.anthropic).toBeUndefined();

      // Case B: systemMessages[0] is ContextAssembler dynamic Layer 2/3 block (no cacheControl)
      await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        systemMessages: [
          {
            role: 'system',
            content: '## Active Task Working State\n- Goal: Fix bug',
          },
        ],
        prompt: 'Go',
      });
      expect(capturedPrompts[1]?.[0]?.providerMetadata?.anthropic).toBeUndefined();

      // Case C: systemMessages[0] is empty string and systemMessages[1] is dynamic
      await gateway.generateTurn({
        agentId: manager!.id,
        projectId: project.id,
        systemMessages: [
          { role: 'system', content: '   ' },
          { role: 'system', content: 'Dynamic second message' },
        ],
        prompt: 'Go',
      });
      expect(capturedPrompts[2]?.[0]?.providerMetadata?.anthropic).toBeUndefined();
      expect(capturedPrompts[2]?.[1]?.providerMetadata?.anthropic).toBeUndefined();
    });

    it('logs cliConfig.subModel || agent.model and preserves cachedInputTokens from cliResult.usage in generateTurn and streamTurn', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'CliLedgerMeta', rootPath: 'C:/repos/climeta' });
      const agent = repos.agents.create({
        slug: '@cli-submodel',
        name: 'CLI SubModel',
        roleKind: 'specialist',
        systemPrompt: 'Work carefully',
        provider: 'cli_agent',
        model: 'claude-default-alias',
        cliConfig: {
          backend: 'claude',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: true,
          subModel: 'claude-sonnet-4-5',
        },
      });

      const runner = new CliAgentRunner({
        processRunner: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            session_id: 'cli-cache-sess',
            result: 'Done with cache.',
            usage: {
              input_tokens: 900,
              output_tokens: 60,
              cached_input_tokens: 320,
            },
          }),
        }),
      });

      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: new ModelRegistry({ cliAgentRunner: runner }),
      });

      const genRes = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: 'task-cli-meta-1',
        prompt: 'Inspect',
      });

      expect(genRes.ledgerEntry.model).toBe('claude-sonnet-4-5');
      expect(genRes.ledgerEntry.inputTokens).toBe(900);
      expect(genRes.ledgerEntry.cachedInputTokens).toBe(320);
      expect(genRes.usage.cachedInputTokens).toBe(320);
      expect(genRes.ledgerEntry.costUsd).toBe(0);

      let streamFinish: Extract<LlmStreamEvent, { type: 'finish' }> | undefined;
      for await (const ev of gateway.streamTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: 'task-cli-meta-2',
        prompt: 'Stream inspect',
      })) {
        if (ev.type === 'finish') {
          streamFinish = ev;
        }
      }

      expect(streamFinish).toBeDefined();
      expect(streamFinish!.result.ledgerEntry.model).toBe('claude-sonnet-4-5');
      expect(streamFinish!.result.ledgerEntry.cachedInputTokens).toBe(320);
      expect(streamFinish!.result.usage.cachedInputTokens).toBe(320);
    });
  });
});
