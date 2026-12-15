import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile } from '@myaioffice/shared';
import type { LanguageModelV1CallOptions } from '@ai-sdk/provider';
import { MockLanguageModelV1 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import { EmbeddingService, LlmGateway, ModelRegistry } from '../../src/llm/index.js';
import { OfficeOrchestrator } from '../../src/orchestrator/index.js';

describe('Local-only mode enforcement', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  function makeHarness(
    onModelCall: (agent: AgentProfile, options: LanguageModelV1CallOptions) => Promise<any>,
  ) {
    const db = new OfficeDatabase(':memory:');
    openDbs.push(db);
    const repos = createRepositories(db);
    const rootPath = mkdtempSync(join(tmpdir(), 'myaioffice-local-only-'));
    tempDirs.push(rootPath);
    writeFileSync(join(rootPath, 'README.md'), '# Local Only Test\n', 'utf8');

    const registry = new ModelRegistry({
      customLanguageModelFactory: (agent) =>
        new MockLanguageModelV1({
          provider: `${agent.provider}.mock`,
          modelId: agent.model,
          doGenerate: async (options) => onModelCall(agent, options),
        }),
    });
    const llmGateway = new LlmGateway({
      agentRepo: repos.agents,
      ledgerRepo: repos.ledger,
      modelRegistry: registry,
    });
    const orchestrator = new OfficeOrchestrator({
      db,
      repos,
      llmGateway,
      embeddingService: new EmbeddingService(),
    });

    const project = repos.projects.create({ name: 'LocalOnlyProj', rootPath });
    const thread = repos.threads.create({ projectId: project.id, title: 'Main' });

    return { db, repos, orchestrator, project, thread };
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('rejects cloud-only projects when localOnly is true', async () => {
    const { repos, orchestrator, project, thread } = makeHarness(async () => {
      throw new Error('Should not invoke any cloud model');
    });

    repos.agents.seedDefaultAgents(project.id);

    await expect(
      orchestrator.handleUserMessage({
        projectId: project.id,
        threadId: thread.id,
        content: 'Merhaba',
        localOnly: true,
      }),
    ).rejects.toThrow(
      'Basit Mod için en az bir yerel ajan (Ollama veya Yerel CLI) tanımlı olmalıdır.',
    );
  });

  it('rejects explicit @cloud-agent mention and targetAgentSlug when localOnly is true', async () => {
    const { repos, orchestrator, project, thread } = makeHarness(async () => {
      throw new Error('Should not invoke cloud model');
    });

    repos.agents.create({
      projectId: project.id,
      slug: '@cloud-backend',
      name: 'Cloud Backend',
      roleKind: 'specialist',
      systemPrompt: 'Cloud agent',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
    });
    repos.agents.create({
      projectId: project.id,
      slug: '@local-coder',
      name: 'Local Coder',
      roleKind: 'specialist',
      systemPrompt: 'Local Ollama agent',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    });

    await expect(
      orchestrator.handleUserMessage({
        projectId: project.id,
        threadId: thread.id,
        content: '@cloud-backend selam',
        localOnly: true,
      }),
    ).rejects.toThrow(
      'Basit Mod yalnızca yerel (Ollama veya Yerel CLI) ajanlarla çalışır. "@cloud-backend" bulut sağlayıcı (anthropic) kullanıyor.',
    );

    await expect(
      orchestrator.handleUserMessage({
        projectId: project.id,
        threadId: thread.id,
        content: 'selam',
        targetAgentSlug: '@cloud-backend',
        localOnly: true,
      }),
    ).rejects.toThrow(
      'Basit Mod yalnızca yerel (Ollama veya Yerel CLI) ajanlarla çalışır. "@cloud-backend" bulut sağlayıcı (anthropic) kullanıyor.',
    );
  });

  it('routes and chats using only local ollama and cli_agent agents when localOnly is true', async () => {
    const calledAgents: string[] = [];
    const { repos, orchestrator, project, thread } = makeHarness(async (agent, options) => {
      calledAgents.push(`${agent.slug}:${agent.provider}`);
      if (agent.provider !== 'ollama' && agent.provider !== 'cli_agent') {
        throw new Error(`Cloud agent ${agent.slug} should never be called in localOnly mode`);
      }
      if (agent.roleKind === 'router') {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 10 },
          text: JSON.stringify({
            route: 'ASSIGN_SPECIALIST',
            targetAgentSlug: '@cloud-backend',
            reason: 'Try cloud',
          }),
        };
      }
      if (
        agent.roleKind === 'manager' &&
        JSON.stringify(options.prompt).includes('Decompose the user goal')
      ) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 20 },
          text: JSON.stringify({
            subtasks: [
              {
                key: 'step-1',
                assignedAgentSlug: '@cloud-backend',
                title: 'Local fallback step',
                acceptanceCriteria: 'Complete locally',
                dependsOnKeys: [],
              },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { promptTokens: 15, completionTokens: 12 },
        text: `Yerel cevap from ${agent.slug}`,
      };
    });

    repos.agents.create({
      projectId: project.id,
      slug: '@cloud-router',
      name: 'Cloud Router',
      roleKind: 'router',
      systemPrompt: 'Cloud router',
      provider: 'openai',
      model: 'gpt-4o-mini',
    });
    repos.agents.create({
      projectId: project.id,
      slug: '@cloud-backend',
      name: 'Cloud Backend',
      roleKind: 'specialist',
      systemPrompt: 'Cloud specialist',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
    });
    const localOllama = repos.agents.create({
      projectId: project.id,
      slug: '@local-ollama',
      name: 'Local Ollama',
      roleKind: 'specialist',
      systemPrompt: 'Local Ollama specialist',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    });
    const localCli = repos.agents.create({
      projectId: project.id,
      slug: '@local-cli',
      name: 'Local CLI',
      roleKind: 'manager',
      systemPrompt: 'Local CLI manager',
      provider: 'cli_agent',
      model: 'claude-cli',
      cliConfig: {
        backend: 'claude',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
      },
    });

    // Normal chat routes to local manager (ignoring cloud router/specialist)
    const chatRes = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: 'Merhaba yerel ekip',
      localOnly: true,
    });
    expect(chatRes.taskRun).toBeUndefined();
    expect(chatRes.directReplyMessage?.senderAgentId).toBe(localCli.id);
    expect(chatRes.directReplyMessage?.content).toBe('Yerel cevap from @local-cli');

    // Explicit mention of local ollama specialist
    const ollamaRes = await orchestrator.handleUserMessage({
      projectId: project.id,
      threadId: thread.id,
      content: '@local-ollama nasılsın?',
      localOnly: true,
    });
    expect(ollamaRes.directReplyMessage?.senderAgentId).toBe(localOllama.id);
    expect(ollamaRes.directReplyMessage?.content).toBe('Yerel cevap from @local-ollama');

    // ManagerPlanner with localOnly: true must never pick @cloud-backend even if LLM suggests it
    const taskRun = repos.tasks.createTask({
      projectId: project.id,
      threadId: thread.id,
      goal: 'Plan locally',
      baseBranch: 'local',
    });
    const planned = await orchestrator.getManagerPlanner().createPlan({
      project,
      threadId: thread.id,
      taskRun,
      userGoal: 'Plan locally',
      localOnly: true,
    });
    expect(planned).toHaveLength(1);
    expect(planned[0]?.assignedAgentSlug).toBe('@local-ollama');

    expect(calledAgents.every((a) => a.endsWith(':ollama') || a.endsWith(':cli_agent'))).toBe(true);
  });
});
