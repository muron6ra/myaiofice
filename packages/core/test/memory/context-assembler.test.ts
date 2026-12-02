import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import { EmbeddingService, ModelRegistry } from '../../src/llm/index.js';
import { MockEmbeddingModelV1 } from 'ai/test';
import {
  ContextAssembler,
  HybridRrfStore,
  ProjectDigestBuilder,
  RRF_K,
  RollingSummarizer,
  estimateTokens,
} from '../../src/memory/index.js';

describe('@myaioffice/core 3-Tier Hybrid Memory & ContextAssembler', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  function makeDb() {
    const officeDb = new OfficeDatabase(':memory:');
    openDbs.push(officeDb);
    return { officeDb, repos: createRepositories(officeDb) };
  }

  function makeTempDir(prefix = 'myaioffice-mem-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  function initTempGitRepo(): string {
    const dir = makeTempDir('myaioffice-git-digest-');
    git(dir, 'init');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test User');

    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify(
        {
          name: 'sample-app',
          scripts: { test: 'vitest run', build: 'tsc -p tsconfig.json' },
          dependencies: { zod: '^3.24.0' },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'payments.ts'),
      'export interface RefundResult { refundId: string; amountCents: number }\nexport function createRefund(amountCents: number): RefundResult { return { refundId: "r1", amountCents }; }\n',
    );
    // Ignored node_modules should never pollute digest
    mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'export const ignored = 1;\n');
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');

    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'initial commit');
    return dir;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('ProjectDigestBuilder', () => {
    it('builds digest from git-tracked files, caches by git HEAD SHA, and invalidates when HEAD changes', async () => {
      const repoDir = initTempGitRepo();
      const firstSha = git(repoDir, 'rev-parse', 'HEAD');
      const { repos } = makeDb();

      const project = repos.projects.create({
        name: 'SampleApp',
        rootPath: repoDir,
      });

      const builder = new ProjectDigestBuilder(repos.projects);
      const digest1 = await builder.ensureDigest(project.id);

      expect(digest1).toContain('SampleApp');
      expect(digest1).toContain('sample-app');
      expect(digest1).toContain('src/payments.ts');
      expect(digest1).toContain('createRefund');
      expect(digest1).not.toContain('node_modules');
      expect(estimateTokens(digest1)).toBeLessThanOrEqual(1500);

      const stored1 = repos.projects.getById(project.id)!;
      expect(stored1.digestCommitSha).toBe(firstSha);
      expect(stored1.projectDigest).toBe(digest1);

      // Mutate stored digest sentinel while keeping same SHA -> ensureDigest MUST return cached value without rescanning
      repos.projects.updateDigest(project.id, 'CACHED_SENTINEL_DIGEST', firstSha);
      const cached = await builder.ensureDigest(project.id);
      expect(cached).toBe('CACHED_SENTINEL_DIGEST');

      // Now make a new commit changing HEAD SHA
      writeFileSync(
        join(repoDir, 'src', 'invoices.ts'),
        'export function generateInvoiceNumber(): string { return "INV-001"; }\n',
      );
      git(repoDir, 'add', 'src/invoices.ts');
      git(repoDir, 'commit', '-m', 'add invoices module');
      const secondSha = git(repoDir, 'rev-parse', 'HEAD');
      expect(secondSha).not.toBe(firstSha);

      const digest2 = await builder.ensureDigest(project.id);
      expect(digest2).not.toBe('CACHED_SENTINEL_DIGEST');
      expect(digest2).toContain('src/invoices.ts');
      expect(digest2).toContain('generateInvoiceNumber');
      expect(repos.projects.getById(project.id)?.digestCommitSha).toBe(secondSha);
    });

    it('gracefully handles non-git directories without throwing', async () => {
      const plainDir = makeTempDir('myaioffice-nongit-');
      writeFileSync(join(plainDir, 'README.md'), '# Plain Folder\n');
      writeFileSync(join(plainDir, 'index.ts'), 'export const hello = "world";\n');

      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'Plain', rootPath: plainDir });
      const builder = new ProjectDigestBuilder(repos.projects);

      const digest = await builder.ensureDigest(project.id);
      expect(digest).toContain('Plain');
      expect(digest).toContain('index.ts');
      expect(repos.projects.getById(project.id)?.digestCommitSha).toBeNull();
    });
  });

  describe('HybridRrfStore', () => {
    it('combines FTS5 BM25 and Float32Array cosine similarity via RRF (k=60) and isolates projects strictly', async () => {
      const { repos } = makeDb();
      const pA = repos.projects.create({ name: 'Project A', rootPath: 'C:/repos/proj-a' });
      const pB = repos.projects.create({ name: 'Project B', rootPath: 'C:/repos/proj-b' });

      // Deterministic controllable embeddings so we can verify exact RRF math
      const vecMap = new Map<string, number[]>([
        ['query-payments', [1, 0, 0]],
        ['chunk-both', [0.95, 0.05, 0]], // strong cosine + keyword match
        ['chunk-vec-only', [0.8, 0.2, 0]], // semantic match without keyword
        ['chunk-bm25-only', [0, 1, 0]], // keyword match, orthogonal vector (cos=0)
        ['chunk-project-b', [1, 0, 0]], // exact match in projectB -> MUST NEVER leak to projectA
      ]);

      const registry = new ModelRegistry({
        customEmbeddingModelFactory: () =>
          new MockEmbeddingModelV1({
            provider: 'mock.embedding',
            modelId: 'mock-embed',
            doEmbed: async ({ values }) => ({
              embeddings: values.map((v) => {
                for (const [key, vec] of vecMap) {
                  if (v.includes(key)) return vec;
                }
                return [0, 0, 1];
              }),
            }),
          }),
      });

      const store = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService: new EmbeddingService({
          modelRegistry: registry,
          preferredProvider: 'openai',
        }),
      });

      const cBoth = await store.ingestMemory({
        projectId: pA.id,
        sourceType: 'decision',
        content: 'chunk-both: Store payments refund ledger in integer cents',
      });
      const cVecOnly = await store.ingestMemory({
        projectId: pA.id,
        sourceType: 'architecture_note',
        content: 'chunk-vec-only: Financial settlement architecture uses integer currency units',
      });
      const cBm25Only = await store.ingestMemory({
        projectId: pA.id,
        sourceType: 'decision',
        content: 'chunk-bm25-only: payments webhook retry schedule',
      });
      await store.ingestMemory({
        projectId: pB.id,
        sourceType: 'decision',
        content: 'chunk-project-b: payments secret strategy for project B',
      });

      const results = await store.search(pA.id, 'query-payments payments', 4);

      expect(results.length).toBe(3);
      expect(results.every((r) => r.chunk.projectId === pA.id)).toBe(true);
      // chunk-both has both BM25 rank 1 or 2 AND vector rank 1, so it MUST rank #1 with combined RRF score
      expect(results[0]!.chunk.id).toBe(cBoth.id);
      expect(results[0]!.bm25Rank).not.toBeNull();
      expect(results[0]!.vectorRank).toBe(1);
      const expectedTopScore =
        1 / (RRF_K + results[0]!.bm25Rank!) + 1 / (RRF_K + results[0]!.vectorRank!);
      expect(results[0]!.rrfScore).toBeCloseTo(expectedTopScore, 10);

      // Semantic-only match (cVecOnly) and keyword-only match (cBm25Only) are both retrieved via RRF
      const ids = results.map((r) => r.chunk.id);
      expect(ids).toContain(cVecOnly.id);
      expect(ids).toContain(cBm25Only.id);

      // Searching projectB only returns projectB chunks
      const resultsB = await store.search(pB.id, 'query-payments payments', 4);
      expect(resultsB).toHaveLength(1);
      expect(resultsB[0]!.chunk.projectId).toBe(pB.id);
    });
  });

  describe('RollingSummarizer & ContextAssembler 100-message token cap', () => {
    it('compresses 100-message thread into rolling_summary + keeps K=6 recent messages + enforces maxContextTokens', async () => {
      const repoDir = initTempGitRepo();
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'BigSession', rootPath: repoDir });
      const thread = repos.threads.create({ projectId: project.id, title: '100-msg Thread' });

      const backend = repos.agents.create({
        projectId: project.id,
        slug: '@backend',
        name: 'Backend',
        roleKind: 'specialist',
        systemPrompt: 'You are the Backend Specialist. Follow project conventions.',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        maxContextTokens: 2200,
      });

      const taskRun = repos.tasks.createTask({
        projectId: project.id,
        threadId: thread.id,
        goal: 'Implement refund endpoint with idempotency keys',
        status: 'RUNNING',
        baseBranch: 'main',
        workingState: {
          goal: 'Implement refund endpoint with idempotency keys',
          decisions: ['Use amount_cents integer column', 'Require Idempotency-Key header'],
          changedFiles: ['src/payments.ts'],
          lastTestStatus: 'PASS (12/12)',
          openBlockers: [],
        },
      });

      // Seed 100 main_chat messages plus internal_discussion messages that must not pollute main chat window
      for (let i = 1; i <= 100; i += 1) {
        repos.messages.append({
          id: `msg-${String(i).padStart(3, '0')}`,
          threadId: thread.id,
          taskRunId: taskRun.id,
          senderType: i % 2 === 1 ? 'user' : 'agent',
          senderAgentId: i % 2 === 1 ? null : backend.id,
          visibility: 'main_chat',
          content: `Message #${i}: Discussing refund validation, database schema, and test coverage details.`,
          createdAt: 1_000_000 + i * 10,
        });
      }
      repos.messages.append({
        id: 'msg-internal-noise',
        threadId: thread.id,
        taskRunId: taskRun.id,
        senderType: 'agent',
        senderAgentId: backend.id,
        visibility: 'internal_discussion',
        content: 'INTERNAL DISCUSSION NOISE THAT MUST STAY OUT OF MAIN CHAT WINDOW',
        createdAt: 2_000_000,
      });

      const summarizer = new RollingSummarizer({
        threadRepo: repos.threads,
        messageRepo: repos.messages,
      });

      const summarySpy = vi.fn(async (oldMsgs, prevSummary) => {
        expect(oldMsgs).toHaveLength(94); // 100 - 6 = 94
        expect(prevSummary).toBe('');
        return 'Earlier discussion established integer amount_cents storage and idempotent refund API design.';
      });

      const rollingSummary = await summarizer.maybeSummarizeThread(thread.id, {
        keepRecentCount: 6,
        summarizerFn: summarySpy,
      });
      expect(summarySpy).toHaveBeenCalledTimes(1);
      expect(rollingSummary).toContain('amount_cents');

      const updatedThread = repos.threads.getById(thread.id)!;
      expect(updatedThread.summarizedUpToMsgId).toBe('msg-094');

      // Calling again with no new messages is a no-op
      const secondRun = await summarizer.maybeSummarizeThread(thread.id, {
        keepRecentCount: 6,
        summarizerFn: summarySpy,
      });
      expect(secondRun).toBe(rollingSummary);
      expect(summarySpy).toHaveBeenCalledTimes(1);

      const embeddingService = new EmbeddingService();
      const hybridRrfStore = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService,
      });
      await hybridRrfStore.ingestMemory({
        projectId: project.id,
        sourceType: 'decision',
        content: 'Refund endpoint requires Idempotency-Key and stores amount_cents as integer.',
      });
      await hybridRrfStore.ingestMemory({
        projectId: project.id,
        sourceType: 'architecture_note',
        content: 'SQLite WAL mode enabled with foreign_keys ON.',
      });

      const digestBuilder = new ProjectDigestBuilder(repos.projects);
      const assembler = new ContextAssembler({
        projectDigestBuilder: digestBuilder,
        threadRepo: repos.threads,
        messageRepo: repos.messages,
        hybridRrfStore,
        agentRepo: repos.agents,
      });

      const assembled = await assembler.assemble({
        projectId: project.id,
        agent: backend,
        threadId: thread.id,
        taskRun,
        currentQuery: 'Add idempotency key test for refund endpoint',
      });

      // Layer 1: Static prompt + digest (with Anthropic cache marker)
      expect(assembled.staticSystemPrefix).toContain('Backend Specialist');
      expect(assembled.staticSystemPrefix).toContain('src/payments.ts');
      expect(assembled.systemMessagesForLlm[0]?.providerOptions).toEqual({
        anthropic: { cacheControl: { type: 'ephemeral' } },
      });

      // Layer 2: Structured working state + rolling summary + ONLY last K=6 main_chat messages
      expect(assembled.workingMemoryBlock).toContain('Implement refund endpoint');
      expect(assembled.workingMemoryBlock).toContain('amount_cents');
      expect(assembled.recentMessages).toHaveLength(6);
      expect(assembled.recentMessages.map((m) => m.id)).toEqual([
        'msg-095',
        'msg-096',
        'msg-097',
        'msg-098',
        'msg-099',
        'msg-100',
      ]);
      expect(assembled.recentMessages.some((m) => m.content.includes('INTERNAL DISCUSSION NOISE'))).toBe(false);

      // Layer 3: RRF retrieved memories
      expect(assembled.retrievedMemories.length).toBeGreaterThanOrEqual(1);
      expect(assembled.retrievedMemories[0]!.chunk.content).toContain('Idempotency-Key');

      // Token cap strictly enforced
      expect(assembled.estimatedTokens).toBeLessThanOrEqual(backend.maxContextTokens);
      // 6 recent messages + 1 currentQuery = 7 chat messages (NEVER 100!)
      expect(assembled.chatMessagesForLlm).toHaveLength(7);
    });

    it('trims Layer 3 first, then older working memory and recent messages when maxContextTokens is tight', async () => {
      const repoDir = initTempGitRepo();
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'TightBudget', rootPath: repoDir });
      const thread = repos.threads.create({
        projectId: project.id,
        title: 'Tight Thread',
        rollingSummary: 'Long rolling summary: ' + 'previous context detail '.repeat(40),
      });

      const tightAgent = repos.agents.create({
        projectId: project.id,
        slug: '@tight',
        name: 'TightAgent',
        roleKind: 'specialist',
        systemPrompt: 'Short role prompt.',
        provider: 'openai',
        model: 'gpt-4o-mini',
        maxContextTokens: 450,
      });

      for (let i = 1; i <= 6; i += 1) {
        repos.messages.append({
          threadId: thread.id,
          senderType: 'user',
          visibility: 'main_chat',
          content: `Recent message ${i}: ` + 'x'.repeat(240),
          createdAt: 1000 + i,
        });
      }

      const store = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService: new EmbeddingService(),
      });
      for (let i = 1; i <= 4; i += 1) {
        await store.ingestMemory({
          projectId: project.id,
          sourceType: 'architecture_note',
          content: `Memory chunk ${i} about database schema and endpoints ` + 'detail '.repeat(35),
        });
      }

      const assembler = new ContextAssembler({
        projectDigestBuilder: new ProjectDigestBuilder(repos.projects),
        threadRepo: repos.threads,
        messageRepo: repos.messages,
        hybridRrfStore: store,
      });

      const assembled = await assembler.assemble({
        projectId: project.id,
        agent: tightAgent,
        threadId: thread.id,
        currentQuery: 'database schema endpoints',
      });

      expect(assembled.estimatedTokens).toBeLessThanOrEqual(450);
      expect(assembled.truncatedSections.length).toBeGreaterThan(0);
      expect(assembled.truncatedSections[0]).toBe('retrievedMemories');
      expect(assembled.retrievedMemories).toHaveLength(0);
    });

    it('truncates oversized currentQuery BEFORE wiping non-empty staticSystemPrefix to empty string', async () => {
      const repoDir = initTempGitRepo();
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'QueryTrunc', rootPath: repoDir });
      const thread = repos.threads.create({ projectId: project.id, title: 'Query Trunc Thread' });
      const agent = repos.agents.create({
        projectId: project.id,
        slug: '@spec',
        name: 'Specialist',
        roleKind: 'specialist',
        systemPrompt: 'Essential specialist system instructions.',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        maxContextTokens: 280,
      });

      const store = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService: new EmbeddingService(),
      });

      const assembler = new ContextAssembler({
        projectDigestBuilder: new ProjectDigestBuilder(repos.projects),
        threadRepo: repos.threads,
        messageRepo: repos.messages,
        hybridRrfStore: store,
      });

      const hugeQuery = 'Please inspect this huge payload: ' + 'token '.repeat(600);
      const assembled = await assembler.assemble({
        projectId: project.id,
        agent,
        threadId: thread.id,
        currentQuery: hugeQuery,
      });

      expect(assembled.estimatedTokens).toBeLessThanOrEqual(280);
      expect(assembled.staticSystemPrefix.length).toBeGreaterThan(0);
      expect(assembled.staticSystemPrefix).toContain('Essential specialist');
      expect(assembled.truncatedSections).toContain('currentQuery');
    });

    it('never attaches Anthropic cacheControl to dynamic workingMemoryBlock when staticSystemPrefix is empty', async () => {
      const emptyDir = makeTempDir('myaioffice-empty-');
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'EmptyDigestProj', rootPath: emptyDir });
      // Force cached empty digest so staticSystemPrefix resolves to '' when agent.systemPrompt is ''
      repos.projects.updateDigest(project.id, '   ', null);

      const thread = repos.threads.create({
        projectId: project.id,
        title: 'Empty Static Thread',
        rollingSummary: 'Dynamic rolling summary content',
      });
      const agent = repos.agents.create({
        projectId: project.id,
        slug: '@empty-sys',
        name: 'EmptySys',
        roleKind: 'specialist',
        systemPrompt: '',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        maxContextTokens: 8000,
      });

      const store = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService: new EmbeddingService(),
      });
      const fakeDigestBuilder = {
        ensureDigest: async () => '',
      } as unknown as ProjectDigestBuilder;

      const assembler = new ContextAssembler({
        projectDigestBuilder: fakeDigestBuilder,
        threadRepo: repos.threads,
        messageRepo: repos.messages,
        hybridRrfStore: store,
      });

      const assembled = await assembler.assemble({
        projectId: project.id,
        agent,
        threadId: thread.id,
        currentQuery: 'Hello',
      });

      expect(assembled.staticSystemPrefix).toBe('');
      expect(assembled.systemMessagesForLlm).toHaveLength(1);
      expect(assembled.systemMessagesForLlm[0]?.content).toContain('Dynamic rolling summary content');
      expect(assembled.systemMessagesForLlm[0]?.providerOptions).toBeUndefined();
    });

    it('uses ultra-compact profile (~800-1200 tokens max) with agent roster summary for router role', async () => {
      const repoDir = initTempGitRepo();
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'RouterProj', rootPath: repoDir });
      const seeded = repos.agents.seedDefaultAgents(project.id);
      const router = seeded.find((a) => a.roleKind === 'router')!;
      const thread = repos.threads.create({ projectId: project.id, title: 'Router Thread' });

      const store = new HybridRrfStore({
        memoryRepo: repos.memory,
        embeddingService: new EmbeddingService(),
      });
      for (let i = 1; i <= 4; i += 1) {
        await store.ingestMemory({
          projectId: project.id,
          sourceType: 'decision',
          content: `Router memory hit ${i} on payments architecture ` + 'word '.repeat(30),
        });
      }

      const assembler = new ContextAssembler({
        projectDigestBuilder: new ProjectDigestBuilder(repos.projects),
        threadRepo: repos.threads,
        messageRepo: repos.messages,
        hybridRrfStore: store,
        agentRepo: repos.agents,
      });

      const assembled = await assembler.assemble({
        projectId: project.id,
        agent: router,
        threadId: thread.id,
        currentQuery: 'payments architecture refund',
      });

      expect(assembled.staticSystemPrefix).toContain('@backend');
      expect(assembled.staticSystemPrefix).toContain('@qa');
      expect(assembled.retrievedMemories.length).toBeLessThanOrEqual(2);
      expect(assembled.estimatedTokens).toBeLessThanOrEqual(1200);
    });

    it('supports deterministic RollingSummarizer fallback without LLM callback and incremental advancement', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'DetSum', rootPath: 'C:/repos/detsum' });
      const thread = repos.threads.create({ projectId: project.id, title: 'Deterministic Thread' });

      for (let i = 1; i <= 10; i += 1) {
        repos.messages.append({
          id: `det-msg-${i}`,
          threadId: thread.id,
          senderType: i % 2 === 1 ? 'user' : 'agent',
          visibility: 'main_chat',
          content: `Step ${i} discussion about migration`,
          createdAt: 1000 + i,
        });
      }

      const summarizer = new RollingSummarizer({
        threadRepo: repos.threads,
        messageRepo: repos.messages,
      });

      const firstSummary = await summarizer.maybeSummarizeThread(thread.id, { keepRecentCount: 6 });
      expect(firstSummary).toContain('Step 1');
      expect(firstSummary).toContain('Step 4');
      expect(firstSummary).not.toContain('Step 5');
      expect(repos.threads.getById(thread.id)?.summarizedUpToMsgId).toBe('det-msg-4');

      // Add 2 more messages -> now 8 unsummarized, so det-msg-5 and det-msg-6 get summarized incrementally
      repos.messages.append({
        id: 'det-msg-11',
        threadId: thread.id,
        senderType: 'user',
        visibility: 'main_chat',
        content: 'Step 11 followup',
        createdAt: 2001,
      });
      repos.messages.append({
        id: 'det-msg-12',
        threadId: thread.id,
        senderType: 'agent',
        visibility: 'main_chat',
        content: 'Step 12 reply',
        createdAt: 2002,
      });

      const secondSummary = await summarizer.maybeSummarizeThread(thread.id, { keepRecentCount: 6 });
      expect(secondSummary).toContain('Step 5');
      expect(secondSummary).toContain('Step 6');
      expect(secondSummary).not.toContain('Step 7');
      expect(repos.threads.getById(thread.id)?.summarizedUpToMsgId).toBe('det-msg-6');
    });
  });
});
