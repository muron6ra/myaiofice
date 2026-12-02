import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OfficeDatabase,
  createRepositories,
} from '../../src/db/index.js';

describe('@myaioffice/core SQLite database & repositories', () => {
  const tempDirs: string[] = [];

  function makeTempDbPath(filename = 'nested/office.db'): string {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-db-test-'));
    tempDirs.push(dir);
    return join(dir, filename);
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('OfficeDatabase lifecycle, WAL, foreign keys, and transactions', () => {
    it('creates parent directories, enables WAL and foreign keys, and re-opens idempotently', () => {
      const dbPath = makeTempDbPath('data/sub/ai-office.db');
      const officeDb = new OfficeDatabase(dbPath);
      try {
        const journalRow = officeDb.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        const fkRow = officeDb.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
        expect(journalRow.journal_mode.toLowerCase()).toBe('wal');
        expect(fkRow.foreign_keys).toBe(1);

        const repos = createRepositories(officeDb);
        repos.projects.create({ name: 'Persistent Project', rootPath: 'C:/repos/persist' });
      } finally {
        officeDb.close();
      }

      const reopened = new OfficeDatabase(dbPath);
      try {
        const repos = createRepositories(reopened);
        const projects = repos.projects.list();
        expect(projects).toHaveLength(1);
        expect(projects[0]?.name).toBe('Persistent Project');
      } finally {
        reopened.close();
      }
    });

    it('rolls back failed transactions and supports nested savepoints', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const project = repos.projects.create({ name: 'Tx Project', rootPath: 'C:/repos/tx' });

        expect(() =>
          officeDb.transaction(() => {
            repos.threads.create({ projectId: project.id, title: 'Should Rollback' });
            throw new Error('simulated failure');
          }),
        ).toThrow('simulated failure');

        expect(repos.threads.listByProject(project.id)).toHaveLength(0);

        officeDb.transaction(() => {
          repos.threads.create({ projectId: project.id, title: 'Outer Committed' });
          expect(() =>
            officeDb.transaction(() => {
              repos.threads.create({ projectId: project.id, title: 'Inner Rolled Back' });
              throw new Error('inner fail');
            }),
          ).toThrow('inner fail');
        });

        const threads = repos.threads.listByProject(project.id);
        expect(threads.map((t) => t.title)).toEqual(['Outer Committed']);
      } finally {
        officeDb.close();
      }
    });

    it('auto-migrates legacy agents table missing cli_config_json and cli_agent provider check', () => {
      const dbPath = makeTempDbPath('legacy/ai-office.db');
      mkdirSync(dirname(dbPath), { recursive: true });
      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            root_path TEXT NOT NULL UNIQUE,
            protected_branches_json TEXT NOT NULL DEFAULT '["main","master","develop"]',
            project_digest TEXT NOT NULL DEFAULT '',
            digest_commit_sha TEXT,
            default_cb_config_json TEXT NOT NULL,
            telegram_chat_id TEXT,
            created_at INTEGER NOT NULL
          );
          CREATE TABLE agents (
            id TEXT PRIMARY KEY,
            project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
            slug TEXT NOT NULL,
            name TEXT NOT NULL,
            role_kind TEXT NOT NULL CHECK (role_kind IN ('router', 'manager', 'specialist')),
            system_prompt TEXT NOT NULL,
            provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'google', 'openrouter', 'ollama')),
            model TEXT NOT NULL,
            temperature REAL NOT NULL DEFAULT 0.2,
            max_context_tokens INTEGER NOT NULL DEFAULT 16000,
            builtin_tools_json TEXT NOT NULL DEFAULT '[]',
            mcp_server_ids_json TEXT NOT NULL DEFAULT '[]',
            is_active INTEGER NOT NULL DEFAULT 1
          );
          CREATE TABLE token_ledger (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            task_run_id TEXT,
            agent_id TEXT NOT NULL,
            provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'google', 'openrouter', 'ollama')),
            model TEXT NOT NULL,
            input_tokens INTEGER NOT NULL,
            cached_input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL,
            cost_usd REAL NOT NULL,
            latency_ms INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          INSERT INTO projects (id, name, root_path, default_cb_config_json, created_at)
          VALUES ('proj-legacy', 'Legacy', 'C:/repos/legacy', '{"mode":"enabled","maxBudgetUsd":2,"maxTurns":40,"maxDiscussionRounds":6,"maxIdenticalFailures":3}', 1700000000000);
          INSERT INTO agents (id, project_id, slug, name, role_kind, system_prompt, provider, model)
          VALUES ('agent-legacy', 'proj-legacy', '@backend', 'Legacy Backend', 'specialist', 'Prompt', 'openai', 'gpt-4o');
        `);
      } finally {
        legacyDb.close();
      }

      const migratedDb = new OfficeDatabase(dbPath);
      try {
        const columns = migratedDb.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
        expect(columns.some((col) => col.name === 'cli_config_json')).toBe(true);

        const repos = createRepositories(migratedDb);
        const existingAgent = repos.agents.getById('agent-legacy');
        expect(existingAgent).not.toBeNull();
        expect(existingAgent?.cliConfig).toBeNull();

        const createdCli = repos.agents.create({
          projectId: 'proj-legacy',
          slug: '@cli-helper',
          name: 'CLI Helper',
          roleKind: 'specialist',
          systemPrompt: 'Use local CLI',
          provider: 'cli_agent',
          model: 'claude',
          cliConfig: {
            backend: 'claude',
            executionMode: 'autonomous_subprocess',
            extraArgs: ['--dangerously-skip-permissions'],
            reuseSession: true,
            effort: 'high',
          },
        });
        expect(createdCli.provider).toBe('cli_agent');
        expect(createdCli.cliConfig).toEqual({
          backend: 'claude',
          executionMode: 'autonomous_subprocess',
          extraArgs: ['--dangerously-skip-permissions'],
          reuseSession: true,
          effort: 'high',
        });

        const ledger = repos.ledger.record({
          projectId: 'proj-legacy',
          agentId: createdCli.id,
          provider: 'cli_agent',
          model: 'claude',
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0,
          latencyMs: 1200,
        });
        expect(ledger.provider).toBe('cli_agent');
      } finally {
        migratedDb.close();
      }
    });
  });

  describe('ProjectRepo & multi-project isolation', () => {
    it('isolates threads, tasks, memory chunks, MCP servers, and agents by project_id', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const p1 = repos.projects.create({
          name: 'Alpha',
          rootPath: 'C:/repos/alpha',
          defaultCbConfig: { maxBudgetUsd: 5.5 },
        });
        const p2 = repos.projects.create({
          name: 'Beta',
          rootPath: 'C:/repos/beta',
        });

        expect(p1.defaultCbConfig).toEqual({
          mode: 'enabled',
          maxBudgetUsd: 5.5,
          maxTurns: 40,
          maxDiscussionRounds: 6,
          maxIdenticalFailures: 3,
        });
        expect(repos.projects.getByRootPath('C:/repos/alpha')?.id).toBe(p1.id);

        const updatedDigest = repos.projects.updateDigest(p1.id, 'Alpha digest', 'abc1234');
        expect(updatedDigest?.projectDigest).toBe('Alpha digest');
        expect(updatedDigest?.digestCommitSha).toBe('abc1234');

        const updatedProject = repos.projects.update(p1.id, {
          defaultCbConfig: { mode: 'disabled' },
          telegramChatId: 'chat-999',
        });
        expect(updatedProject?.defaultCbConfig.mode).toBe('disabled');
        expect(updatedProject?.defaultCbConfig.maxBudgetUsd).toBe(5.5);
        expect(updatedProject?.telegramChatId).toBe('chat-999');

        const t1 = repos.threads.create({ projectId: p1.id, title: 'Alpha Thread' });
        const t2 = repos.threads.create({ projectId: p2.id, title: 'Beta Thread' });
        expect(repos.threads.listByProject(p1.id).map((t) => t.id)).toEqual([t1.id]);
        expect(repos.threads.listByProject(p2.id).map((t) => t.id)).toEqual([t2.id]);

        const task1 = repos.tasks.createTask({
          projectId: p1.id,
          threadId: t1.id,
          goal: 'Alpha task',
          baseBranch: 'main',
        });
        const task2 = repos.tasks.createTask({
          projectId: p2.id,
          threadId: t2.id,
          goal: 'Beta task',
          baseBranch: 'main',
        });
        expect(repos.tasks.listByProject(p1.id).map((t) => t.id)).toEqual([task1.id]);
        expect(repos.tasks.listByProject(p2.id).map((t) => t.id)).toEqual([task2.id]);

        const globalAgent = repos.agents.create({
          projectId: null,
          slug: '@shared-helper',
          name: 'Shared Helper',
          roleKind: 'specialist',
          systemPrompt: 'Shared',
          provider: 'openai',
          model: 'gpt-4o-mini',
        });
        const p1Agent = repos.agents.create({
          projectId: p1.id,
          slug: '@alpha-only',
          name: 'Alpha Only',
          roleKind: 'specialist',
          systemPrompt: 'Alpha',
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
        });
        const p2Agent = repos.agents.create({
          projectId: p2.id,
          slug: '@beta-only',
          name: 'Beta Only',
          roleKind: 'specialist',
          systemPrompt: 'Beta',
          provider: 'google',
          model: 'gemini-2.5-flash',
        });

        expect(repos.agents.listForProject(p1.id).map((a) => a.id)).toContain(globalAgent.id);
        expect(repos.agents.listForProject(p1.id).map((a) => a.id)).toContain(p1Agent.id);
        expect(repos.agents.listForProject(p1.id).map((a) => a.id)).not.toContain(p2Agent.id);

        const globalMcp = repos.mcp.create({
          projectId: null,
          name: 'GitHub Read',
          transport: 'stdio',
          commandOrUrl: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          toolPolicies: { search_code: 'read_only' },
        });
        const p1Mcp = repos.mcp.create({
          projectId: p1.id,
          name: 'Alpha DB',
          transport: 'streamable_http',
          commandOrUrl: 'http://127.0.0.1:9001/mcp',
          toolPolicies: { query_ro: 'read_only', run_migration: 'external_approval' },
        });
        expect(repos.mcp.listForProject(p2.id).map((m) => m.id)).toEqual([globalMcp.id]);
        expect(repos.mcp.listForProject(p1.id).map((m) => m.id)).toEqual([p1Mcp.id, globalMcp.id]);

        const updatedMcp = repos.mcp.update(p1Mcp.id, { enabled: false });
        expect(updatedMcp?.enabled).toBe(false);
        expect(updatedMcp?.toolPolicies).toEqual({
          query_ro: 'read_only',
          run_migration: 'external_approval',
        });
        expect(repos.mcp.listForProject(p1.id, { enabledOnly: true }).map((m) => m.id)).toEqual([
          globalMcp.id,
        ]);
        expect(repos.mcp.delete(globalMcp.id)).toBe(true);
        expect(repos.mcp.getById(globalMcp.id)).toBeNull();

        const p2Chunk = repos.memory.addChunk(
          {
            projectId: p2.id,
            sourceType: 'decision',
            content: 'Beta isolated memory chunk',
          },
          new Float32Array([1, 2, 3]),
        );
        expect(repos.memory.searchFts(p2.id, 'isolated', 5).map((m) => m.chunk.id)).toEqual([
          p2Chunk.id,
        ]);

        const deleted = repos.projects.delete(p2.id);
        expect(deleted).toBe(true);
        expect(repos.projects.getById(p2.id)).toBeNull();
        expect(repos.threads.getById(t2.id)).toBeNull();
        expect(repos.tasks.getTask(task2.id)).toBeNull();
        expect(repos.agents.getById(p2Agent.id)).toBeNull();
        expect(repos.memory.getChunkById(p2Chunk.id)).toBeNull();
        expect(repos.memory.searchFts(p2.id, 'isolated', 5)).toEqual([]);
        expect(repos.memory.listEmbeddings(p2.id)).toEqual([]);
      } finally {
        officeDb.close();
      }
    });
  });

  describe('AgentRepo default seeding and live hot-swap', () => {
    it('seeds @router, @manager, @backend, @frontend, @qa idempotently and supports partial hot-swap', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const project = repos.projects.create({ name: 'Office', rootPath: 'C:/repos/office' });

        const firstSeed = repos.agents.seedDefaultAgents();
        const secondSeed = repos.agents.seedDefaultAgents();
        expect(firstSeed).toHaveLength(5);
        expect(secondSeed).toHaveLength(5);
        expect(firstSeed.map((a) => a.slug)).toEqual([
          '@router',
          '@manager',
          '@backend',
          '@frontend',
          '@qa',
        ]);

        const projectBackend = repos.agents.create({
          projectId: project.id,
          slug: '@backend',
          name: 'Project Backend Override',
          roleKind: 'specialist',
          systemPrompt: 'Custom backend prompt',
          provider: 'ollama',
          model: 'qwen2.5-coder:14b',
          temperature: 0.15,
          maxContextTokens: 24000,
          builtinTools: ['read_file', 'write_file'],
          mcpServerIds: ['mcp-1'],
        });

        expect(repos.agents.getBySlug(project.id, '@backend')?.id).toBe(projectBackend.id);
        expect(repos.agents.getBySlug(project.id, '@qa')?.projectId).toBeNull();

        const hotSwapped = repos.agents.update(projectBackend.id, {
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          maxContextTokens: 64000,
        });

        expect(hotSwapped).toEqual({
          id: projectBackend.id,
          projectId: project.id,
          slug: '@backend',
          name: 'Project Backend Override',
          roleKind: 'specialist',
          systemPrompt: 'Custom backend prompt',
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          temperature: 0.15,
          maxContextTokens: 64000,
          builtinTools: ['read_file', 'write_file'],
          mcpServerIds: ['mcp-1'],
          isActive: true,
          cliConfig: null,
        });

        expect(repos.agents.delete(projectBackend.id)).toBe(true);
        expect(repos.agents.getById(projectBackend.id)).toBeNull();
      } finally {
        officeDb.close();
      }
    });

    it('persists, updates, and clears cliConfig for cli_agent profiles', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const project = repos.projects.create({ name: 'CLI Office', rootPath: 'C:/repos/cli-office' });

        const cliAgent = repos.agents.create({
          projectId: project.id,
          slug: '@codex',
          name: 'Codex Specialist',
          roleKind: 'specialist',
          systemPrompt: 'Run codex CLI tasks.',
          provider: 'cli_agent',
          model: 'codex',
          cliConfig: {
            backend: 'codex',
            executionMode: 'hybrid',
            extraArgs: ['--sandbox', 'workspace-write'],
            reuseSession: true,
            subModel: 'gpt-5-codex',
            effort: 'xhigh',
          },
        });

        expect(cliAgent.cliConfig).toEqual({
          backend: 'codex',
          executionMode: 'hybrid',
          extraArgs: ['--sandbox', 'workspace-write'],
          reuseSession: true,
          subModel: 'gpt-5-codex',
          effort: 'xhigh',
        });

        const fetched = repos.agents.getBySlug(project.id, '@codex');
        expect(fetched?.cliConfig).toEqual(cliAgent.cliConfig);

        const updatedCli = repos.agents.update(cliAgent.id, {
          cliConfig: {
            backend: 'gemini',
            executionMode: 'autonomous_subprocess',
            command: 'gemini.cmd',
            extraArgs: [],
            reuseSession: false,
          },
        });
        expect(updatedCli?.cliConfig).toEqual({
          backend: 'gemini',
          executionMode: 'autonomous_subprocess',
          command: 'gemini.cmd',
          extraArgs: [],
          reuseSession: false,
        });

        const clearedCli = repos.agents.update(cliAgent.id, {
          provider: 'openai',
          model: 'gpt-4o',
          cliConfig: null,
        });
        expect(clearedCli?.provider).toBe('openai');
        expect(clearedCli?.cliConfig).toBeNull();
        expect(repos.agents.getById(cliAgent.id)?.cliConfig).toBeNull();
      } finally {
        officeDb.close();
      }
    });
  });

  describe('MessageRepo visibility filtering and recent window ordering', () => {
    it('filters by visibility, paginates with afterMessageId, and preserves chronological order in listRecent', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const project = repos.projects.create({ name: 'Chat', rootPath: 'C:/repos/chat' });
        const [router] = repos.agents.seedDefaultAgents();
        const thread = repos.threads.create({ projectId: project.id, title: 'Main Thread' });

        const m1 = repos.messages.append({
          threadId: thread.id,
          senderType: 'user',
          visibility: 'main_chat',
          content: 'Msg 1 user',
          createdAt: 1000,
        });
        const m2 = repos.messages.append({
          threadId: thread.id,
          senderType: 'agent',
          senderAgentId: router!.id,
          visibility: 'internal_discussion',
          content: 'Msg 2 internal',
          createdAt: 1000,
        });
        const m3 = repos.messages.append({
          threadId: thread.id,
          senderType: 'agent',
          senderAgentId: router!.id,
          visibility: 'tool_trace',
          content: 'Msg 3 tool',
          metadata: { toolName: 'read_file' },
          createdAt: 1000,
        });
        const m4 = repos.messages.append({
          threadId: thread.id,
          senderType: 'agent',
          senderAgentId: router!.id,
          visibility: 'main_chat',
          content: 'Msg 4 reply',
          createdAt: 1001,
        });
        const m5 = repos.messages.append({
          threadId: thread.id,
          senderType: 'user',
          visibility: 'main_chat',
          content: 'Msg 5 followup',
          createdAt: 1002,
        });

        expect(repos.messages.listByThread(thread.id).map((m) => m.id)).toEqual([
          m1.id,
          m2.id,
          m3.id,
          m4.id,
          m5.id,
        ]);
        expect(
          repos.messages.listByThread(thread.id, { visibility: 'main_chat' }).map((m) => m.id),
        ).toEqual([m1.id, m4.id, m5.id]);
        expect(
          repos.messages
            .listByThread(thread.id, { visibility: 'internal_discussion' })
            .map((m) => m.id),
        ).toEqual([m2.id]);
        expect(
          repos.messages.listByThread(thread.id, { visibility: 'tool_trace' }).map((m) => m.id),
        ).toEqual([m3.id]);
        expect(
          repos.messages.listByThread(thread.id, { afterMessageId: m2.id }).map((m) => m.id),
        ).toEqual([m3.id, m4.id, m5.id]);

        expect(repos.messages.listRecent(thread.id, 3).map((m) => m.id)).toEqual([
          m3.id,
          m4.id,
          m5.id,
        ]);
        expect(repos.messages.listRecent(thread.id, 2, 'main_chat').map((m) => m.id)).toEqual([
          m4.id,
          m5.id,
        ]);

        const updatedThread = repos.threads.updateSummary(thread.id, 'User asked & got reply', m4.id);
        expect(updatedThread?.rollingSummary).toBe('User asked & got reply');
        expect(updatedThread?.summarizedUpToMsgId).toBe(m4.id);
      } finally {
        officeDb.close();
      }
    });
  });

  describe('MemoryRepo FTS5 BM25 search and Float32Array BLOB embeddings', () => {
    it('scopes FTS5 queries strictly by projectId, handles punctuation safely, and round-trips Float32Array vectors', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const p1 = repos.projects.create({ name: 'Mem1', rootPath: 'C:/repos/mem1' });
        const p2 = repos.projects.create({ name: 'Mem2', rootPath: 'C:/repos/mem2' });

        const v1 = new Float32Array([0.125, -0.5, 0.875, 1.25]);
        const v2 = new Float32Array([0.99, 0.01, -0.33, 0.42]);

        const c1 = repos.memory.addChunk(
          {
            projectId: p1.id,
            sourceType: 'decision',
            sourceRefId: 'task-1',
            content: 'Decided to store payments in amount_cents integer columns using SQLite WAL mode.',
          },
          v1,
        );
        const c2 = repos.memory.addChunk({
          projectId: p1.id,
          sourceType: 'architecture_note',
          content: 'Frontend uses Zustand store subscribed to daemon WebSocket events.',
        });
        repos.memory.addChunk(
          {
            projectId: p2.id,
            sourceType: 'decision',
            content: 'Decided to store payments in amount_cents decimal strings for project beta.',
          },
          v2,
        );

        const hitsP1 = repos.memory.searchFts(p1.id, 'payments amount_cents SQLite', 5);
        expect(hitsP1).toHaveLength(1);
        expect(hitsP1[0]?.chunk.id).toBe(c1.id);
        expect(hitsP1[0]?.chunk.projectId).toBe(p1.id);
        expect(hitsP1[0]?.rank).toBe(1);
        expect(hitsP1[0]?.score).toBeGreaterThan(0);

        const rankedHits = repos.memory.searchFts(p1.id, 'store payments SQLite', 5);
        expect(rankedHits.map((h) => h.chunk.id)).toEqual([c1.id, c2.id]);
        expect(rankedHits[0]!.score).toBeGreaterThan(rankedHits[1]!.score);
        expect(repos.memory.getChunksByIds(p1.id, [c2.id, c1.id]).map((c) => c.id)).toEqual([
          c2.id,
          c1.id,
        ]);

        const safePunctuationHits = repos.memory.searchFts(p1.id, '@backend amount_cents()?!', 5);
        expect(safePunctuationHits.map((h) => h.chunk.id)).toEqual([c1.id]);

        expect(repos.memory.searchFts(p1.id, '   ---   ', 5)).toEqual([]);

        const p1Embeddings = repos.memory.listEmbeddings(p1.id);
        expect(p1Embeddings).toHaveLength(1);
        expect(p1Embeddings[0]?.chunkId).toBe(c1.id);
        expect(p1Embeddings[0]?.dims).toBe(4);
        expect(p1Embeddings[0]?.vector).toBeInstanceOf(Float32Array);
        expect(Array.from(p1Embeddings[0]!.vector)).toEqual(Array.from(v1));

        const p2Embeddings = repos.memory.listEmbeddings(p2.id);
        expect(p2Embeddings).toHaveLength(1);
        expect(p2Embeddings[0]?.vector[0]).toBeCloseTo(0.99, 6);
        expect(p2Embeddings[0]?.vector[2]).toBeCloseTo(-0.33, 6);

        const deletedCount = repos.memory.deleteByProject(p1.id);
        expect(deletedCount).toBe(2);
        expect(repos.memory.searchFts(p1.id, 'payments', 5)).toEqual([]);
        expect(repos.memory.listEmbeddings(p1.id)).toEqual([]);
        expect(repos.memory.searchFts(p2.id, 'payments', 5)).toHaveLength(1);
      } finally {
        officeDb.close();
      }
    });
  });

  describe('TaskRepo, ApprovalRepo, and LedgerRepo lifecycles', () => {
    it('tracks tasks, subtasks, approval resolution, and token/cost/cache aggregations', () => {
      const officeDb = new OfficeDatabase(':memory:');
      try {
        const repos = createRepositories(officeDb);
        const project = repos.projects.create({ name: 'Workflow', rootPath: 'C:/repos/workflow' });
        const seeded = repos.agents.seedDefaultAgents();
        const backend = seeded.find((a) => a.slug === '@backend')!;
        const qa = seeded.find((a) => a.slug === '@qa')!;
        const thread = repos.threads.create({ projectId: project.id, title: 'Feature Thread' });

        const task = repos.tasks.createTask({
          id: 'task-42',
          projectId: project.id,
          threadId: thread.id,
          goal: 'Add refund endpoint with tests',
          baseBranch: 'main',
          cbConfig: { maxBudgetUsd: 3.0 },
        });
        expect(task.taskBranch).toBe('ai-office/task-task-42');
        expect(task.status).toBe('QUEUED');

        repos.tasks.updateTaskStatus(task.id, 'RUNNING');
        const progressed = repos.tasks.updateTaskProgress(task.id, {
          workingState: {
            goal: task.goal,
            decisions: ['Use amount_cents'],
            changedFiles: ['src/refund.ts'],
          },
          spentUsdDelta: 0.42,
          turnCountDelta: 3,
        });
        expect(progressed?.status).toBe('RUNNING');
        expect(progressed?.spentUsd).toBeCloseTo(0.42);
        expect(progressed?.turnCount).toBe(3);
        expect(repos.tasks.listByStatus('RUNNING').map((t) => t.id)).toEqual([task.id]);

        const cbUpdated = repos.tasks.updateCircuitBreaker(task.id, { mode: 'disabled' });
        expect(cbUpdated?.cbConfig.mode).toBe('disabled');
        expect(cbUpdated?.cbConfig.maxBudgetUsd).toBe(3.0);

        const sub1 = repos.tasks.createSubtask({
          taskRunId: task.id,
          assignedAgentId: backend.id,
          title: 'Implement refund route',
          acceptanceCriteria: 'Returns 200 on valid refund',
        });
        const sub2 = repos.tasks.createSubtask({
          taskRunId: task.id,
          assignedAgentId: qa.id,
          title: 'Write integration tests',
          acceptanceCriteria: 'vitest passes',
          dependsOnIds: [sub1.id],
          status: 'BLOCKED',
        });

        const sub1Done = repos.tasks.updateSubtask(sub1.id, {
          status: 'COMPLETED',
          worktreePath: '.ai-office/worktrees/sub-1',
          resultSummary: 'Implemented and unit tested',
        });
        expect(sub1Done?.status).toBe('COMPLETED');
        expect(repos.tasks.listSubtasks(task.id)).toHaveLength(2);
        expect(repos.tasks.getSubtask(sub2.id)?.dependsOnIds).toEqual([sub1.id]);

        const approval = repos.approvals.create({
          taskRunId: task.id,
          subtaskId: sub1.id,
          agentId: backend.id,
          actionKind: 'git_push',
          payload: { command: 'git push origin ai-office/task-task-42', targetBranch: 'origin/main' },
        });
        expect(approval.status).toBe('PENDING');
        expect(repos.approvals.listPending(project.id).map((a) => a.id)).toEqual([approval.id]);
        expect(repos.approvals.listByTask(task.id)).toHaveLength(1);

        const resolved = repos.approvals.resolve(approval.id, 'APPROVED', 'Looks clean');
        expect(resolved?.status).toBe('APPROVED');
        expect(resolved?.reviewerNote).toBe('Looks clean');
        expect(resolved?.resolvedAt).toBeTypeOf('number');
        expect(repos.approvals.listPending(project.id)).toEqual([]);
        expect(() => repos.approvals.resolve(approval.id, 'REJECTED')).toThrow();

        repos.ledger.record({
          projectId: project.id,
          taskRunId: task.id,
          agentId: backend.id,
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          inputTokens: 1000,
          cachedInputTokens: 600,
          outputTokens: 200,
          costUsd: 0.015,
          latencyMs: 850,
        });
        repos.ledger.record({
          projectId: project.id,
          taskRunId: task.id,
          agentId: qa.id,
          provider: 'google',
          model: 'gemini-2.5-flash',
          inputTokens: 500,
          cachedInputTokens: 150,
          outputTokens: 100,
          costUsd: 0.005,
          latencyMs: 320,
        });
        repos.ledger.record({
          projectId: project.id,
          taskRunId: null,
          agentId: backend.id,
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          inputTokens: 500,
          cachedInputTokens: 250,
          outputTokens: 50,
          costUsd: 0.004,
          latencyMs: 250,
        });

        const taskSummary = repos.ledger.summarizeByTask(task.id);
        expect(taskSummary).not.toBeNull();
        expect(taskSummary?.projectId).toBe(project.id);
        expect(taskSummary?.taskRunId).toBe(task.id);
        expect(taskSummary?.totalInputTokens).toBe(1500);
        expect(taskSummary?.totalCachedInputTokens).toBe(750);
        expect(taskSummary?.totalOutputTokens).toBe(300);
        expect(taskSummary?.totalCostUsd).toBeCloseTo(0.02);
        expect(taskSummary?.cacheHitRatio).toBeCloseTo(0.5);
        expect(taskSummary?.callCount).toBe(2);
        expect(taskSummary?.byAgent).toHaveLength(2);

        const projectSummary = repos.ledger.summarizeByProject(project.id);
        expect(projectSummary.taskRunId).toBeNull();
        expect(projectSummary.totalInputTokens).toBe(2000);
        expect(projectSummary.totalCachedInputTokens).toBe(1000);
        expect(projectSummary.totalOutputTokens).toBe(350);
        expect(projectSummary.totalCostUsd).toBeCloseTo(0.024);
        expect(projectSummary.cacheHitRatio).toBeCloseTo(0.5);
        expect(projectSummary.callCount).toBe(3);
        expect(repos.ledger.summarizeByTask('nonexistent-task')).toBeNull();
      } finally {
        officeDb.close();
      }
    });
  });
});
