import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentProfile, CliAgentConfig } from '@myaioffice/shared';
import { tool } from 'ai';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import {
  CliAgentRunner,
  LlmGateway,
  ModelRegistry,
  PricingCalculator,
  buildCliInvocation,
  discoverLocalCliAgents,
  selectPreferredExecutableCandidate,
  type CliProcessCall,
  type CliProcessOutput,
} from '../../src/llm/index.js';
import { PolicyGate } from '../../src/security/index.js';
import { PolicyDeniedError, createBuiltinFsTools } from '../../src/tools/index.js';

describe('@myaioffice/core CliAgentRunner, CliLanguageModel & CLI Discovery', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  function makeDb() {
    const officeDb = new OfficeDatabase(':memory:');
    openDbs.push(officeDb);
    return { officeDb, repos: createRepositories(officeDb) };
  }

  function makeTempDir(prefix: string = 'myaioffice-cli-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeCliAgent(
    repos: ReturnType<typeof createRepositories>,
    overrides: Partial<Parameters<typeof repos.agents.create>[0]> & {
      cliConfig: CliAgentConfig;
    },
  ): AgentProfile {
    return repos.agents.create({
      projectId: null,
      slug: overrides.slug ?? '@cli-dev',
      name: overrides.name ?? 'CLI Dev',
      roleKind: overrides.roleKind ?? 'specialist',
      systemPrompt: overrides.systemPrompt ?? 'Layer 1 Static Persona: Senior TypeScript Engineer.',
      provider: 'cli_agent',
      model: overrides.model ?? overrides.cliConfig.subModel ?? overrides.cliConfig.backend,
      temperature: 0.2,
      maxContextTokens: 16000,
      builtinTools: overrides.builtinTools ?? ['read_file', 'write_file', 'run_command'],
      mcpServerIds: [],
      isActive: true,
      cliConfig: overrides.cliConfig,
    });
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('discoverLocalCliAgents', () => {
    it('detects installed vs missing CLIs cleanly and reports capabilities accurately', async () => {
      const statuses = await discoverLocalCliAgents(async (cmd) => {
        if (cmd === 'agy') return 'C:\\Tools\\agy.exe';
        if (cmd === 'claude') return '/usr/local/bin/claude';
        return null;
      });

      expect(statuses).toHaveLength(5);

      const agy = statuses.find((s) => s.backend === 'agy');
      expect(agy).toEqual({
        backend: 'agy',
        installed: true,
        executablePath: 'C:\\Tools\\agy.exe',
        supportsResume: true,
        supportsJsonOutput: true,
      });

      const gemini = statuses.find((s) => s.backend === 'gemini');
      expect(gemini).toEqual({
        backend: 'gemini',
        installed: false,
        executablePath: null,
        supportsResume: true,
        supportsJsonOutput: true,
      });

      const claude = statuses.find((s) => s.backend === 'claude');
      expect(claude).toEqual({
        backend: 'claude',
        installed: true,
        executablePath: '/usr/local/bin/claude',
        supportsResume: true,
        supportsJsonOutput: true,
      });

      const codex = statuses.find((s) => s.backend === 'codex');
      expect(codex).toEqual({
        backend: 'codex',
        installed: false,
        executablePath: null,
        supportsResume: false,
        supportsJsonOutput: true,
      });

      const custom = statuses.find((s) => s.backend === 'custom');
      expect(custom).toEqual({
        backend: 'custom',
        installed: true,
        executablePath: null,
        supportsResume: false,
        supportsJsonOutput: false,
      });
    });
  });

  describe('Session Reuse, Delta Prompting & CLI Flag Building', () => {
    it('sends full Layer 1-3 context on turn 1 for agy hybrid, then passes --resume and ONLY delta prompt on turn 2', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'AgyProj', rootPath: makeTempDir() });
      const agent = makeCliAgent(repos, {
        slug: '@agy-eng',
        cliConfig: {
          backend: 'agy',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: true,
          subModel: 'gemini-2.5-pro',
          effort: 'high',
        },
      });

      const calls: CliProcessCall[] = [];
      let callIdx = 0;
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          callIdx += 1;
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'agy-sess-101',
              result: callIdx === 1 ? 'Turn 1 analysis complete.' : 'Turn 2 delta complete.',
              usage: { input_tokens: callIdx === 1 ? 850 : 90, output_tokens: 45 },
            }),
          };
        },
      });

      const registry = new ModelRegistry({ cliAgentRunner: runner });
      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const layer1 = 'LAYER_1_STATIC_PREFIX_VERY_LONG_SYSTEM_PROMPT';
      const layer23 = 'LAYER_2_3_WORKING_STATE_AND_RETRIEVED_MEMORIES';

      const turn1 = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: 'task-agy-1',
        cliSessionKey: 'task-agy-1:sub-1:agent-1',
        staticSystemPrefix: layer1,
        dynamicSystemContext: layer23,
        messages: [{ role: 'user', content: 'Analyze src/app.ts' }],
      });

      expect(turn1.text).toBe('Turn 1 analysis complete.');
      expect(calls).toHaveLength(1);
      const call1 = calls[0]!;
      expect(call1.command).toBe('agy');
      expect(call1.shell).toBe(false);
      expect(call1.args).toContain('--output-format');
      expect(call1.args).toContain('json');
      expect(call1.args).toContain('--mode');
      expect(call1.args).toContain('plan');
      expect(call1.args).toContain('--model');
      expect(call1.args).toContain('gemini-2.5-pro');
      expect(call1.args).toContain('--effort');
      expect(call1.args).toContain('high');
      expect(call1.args).not.toContain('--resume');

      const promptArg1 = call1.args.find((a) => a.startsWith('-p='));
      expect(promptArg1).toBeDefined();
      const prompt1 = promptArg1!.slice(3);
      expect(prompt1).toContain(layer1);
      expect(prompt1).toContain(layer23);
      expect(prompt1).toContain('Analyze src/app.ts');

      // Turn 2: full context passed into LlmGateway again, but CliAgentRunner sends ONLY the new delta!
      const turn2 = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: 'task-agy-1',
        cliSessionKey: 'task-agy-1:sub-1:agent-1',
        staticSystemPrefix: layer1,
        dynamicSystemContext: layer23,
        messages: [
          { role: 'user', content: 'Analyze src/app.ts' },
          { role: 'assistant', content: 'Turn 1 analysis complete.' },
          { role: 'user', content: 'Now check edge cases in billing.' },
        ],
      });

      expect(turn2.text).toBe('Turn 2 delta complete.');
      expect(calls).toHaveLength(2);
      const call2 = calls[1]!;
      expect(call2.args).toContain('--resume');
      expect(call2.args).toContain('agy-sess-101');

      const promptArg2 = call2.args.find((a) => a.startsWith('-p='));
      expect(promptArg2).toBeDefined();
      const prompt2 = promptArg2!.slice(3);
      expect(prompt2).not.toContain(layer1);
      expect(prompt2).not.toContain(layer23);
      expect(prompt2).not.toContain('Analyze src/app.ts');
      expect(prompt2).toContain('Now check edge cases in billing.');
      expect(prompt2.length).toBeLessThan(prompt1.length);
    });

    it('generates --session-id on turn 1 for gemini hybrid, then passes --resume with that id and delta prompt on turn 2', async () => {
      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'GemProj', rootPath: makeTempDir() });
      const agent = makeCliAgent(repos, {
        slug: '@gem-eng',
        cliConfig: {
          backend: 'gemini',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: true,
          subModel: 'gemini-2.5-flash',
        },
      });

      const calls: CliProcessCall[] = [];
      const capturedSessionIds: Array<{ key: string; id: string }> = [];
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              response: calls.length === 1 ? 'First Gemini response' : 'Second Gemini response',
              stats: {
                models: {
                  'gemini-2.5-flash': {
                    tokens: { prompt: 420, candidates: 35 },
                  },
                },
              },
            }),
          };
        },
      });

      const registry = new ModelRegistry({ cliAgentRunner: runner });
      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const layer1 = 'GEMINI_LAYER_1_SYSTEM';
      await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        cliSessionKey: 'gem-key-1',
        staticSystemPrefix: layer1,
        prompt: 'Inspect auth middleware',
        onCliSessionId: (key, id) => capturedSessionIds.push({ key, id }),
      });

      expect(calls).toHaveLength(1);
      const args1 = calls[0]!.args;
      expect(calls[0]!.command).toBe('gemini');
      expect(args1).toContain('--approval-mode');
      expect(args1).toContain('plan');
      expect(args1).toContain('-m');
      expect(args1).toContain('gemini-2.5-flash');
      expect(args1).toContain('--output-format');
      expect(args1).toContain('json');
      const sidIdx = args1.indexOf('--session-id');
      expect(sidIdx).toBeGreaterThan(-1);
      const generatedSid = args1[sidIdx + 1]!;
      expect(generatedSid.length).toBeGreaterThan(10);
      expect(capturedSessionIds).toEqual([{ key: 'gem-key-1', id: generatedSid }]);

      // Simulate hydrating a brand-new runner from TaskWorkingState after process restart
      const freshRunner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: generatedSid,
              response: 'Resumed Gemini response',
            }),
          };
        },
      });
      const freshRegistry = new ModelRegistry({ cliAgentRunner: freshRunner });
      const freshGateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: freshRegistry,
      });

      const turn2 = await freshGateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        cliSessionKey: 'gem-key-1',
        cliSessionId: generatedSid,
        staticSystemPrefix: layer1,
        prompt: 'Follow-up delta check',
      });

      expect(turn2.text).toBe('Resumed Gemini response');
      expect(calls).toHaveLength(2);
      const args2 = calls[1]!.args;
      expect(args2).toContain('--resume');
      expect(args2).toContain(generatedSid);
      expect(args2).not.toContain('--session-id');
      const prompt2 = args2[args2.indexOf('-p') + 1]!;
      expect(prompt2).not.toContain(layer1);
      expect(prompt2).toContain('Follow-up delta check');
    });
  });

  describe('Hybrid JSON Tool-Call Bridge & PolicyGate Enforcement', () => {
    it('parses structured tool calls in LlmGateway.generateTurn and streamTurn while PolicyGate remains active', async () => {
      const { repos } = makeDb();
      const worktree = makeTempDir('myaioffice-wt-');
      const project = repos.projects.create({ name: 'BridgeProj', rootPath: worktree });
      const thread = repos.threads.create({ projectId: project.id, title: 'Bridge Thread' });
      const task = repos.tasks.createTask({
        projectId: project.id,
        threadId: thread.id,
        goal: 'Inspect files safely',
        baseBranch: 'main',
      });

      const agent = makeCliAgent(repos, {
        slug: '@cli-hybrid',
        cliConfig: {
          backend: 'claude',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: true,
          subModel: 'claude-sonnet-4-5',
        },
      });

      let step = 0;
      const calls: CliProcessCall[] = [];
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          step += 1;
          if (step === 1) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                session_id: 'claude-sess-1',
                result: JSON.stringify({
                  thought: 'Need to list directory first',
                  toolCalls: [{ toolName: 'echo_tool', args: { msg: 'hello-cli' } }],
                  finalText: '',
                }),
                usage: { input_tokens: 300, output_tokens: 40 },
              }),
            };
          }
          if (step === 2) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                session_id: 'claude-sess-1',
                result: '```json\n{"thought":"Done","toolCalls":[],"finalText":"Echoed hello-cli successfully."}\n```',
                usage: { input_tokens: 80, output_tokens: 25 },
              }),
            };
          }
          // Step 3 (streamTurn): CLI attempts to read outside worktree -> PolicyGate must deny!
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'claude-sess-2',
              result: JSON.stringify({
                thought: 'Trying forbidden path',
                toolCalls: [{ toolName: 'read_file', args: { path: '../../etc/passwd' } }],
                finalText: '',
              }),
            }),
          };
        },
      });

      const registry = new ModelRegistry({ cliAgentRunner: runner });
      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: registry,
      });

      const turnResult = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: task.id,
        cliSessionKey: `${task.id}:sub-1:${agent.id}`,
        worktreePath: worktree,
        maxSteps: 3,
        prompt: 'Run echo_tool and summarize',
        tools: {
          echo_tool: tool({
            description: 'Echo a message',
            parameters: z.object({ msg: z.string() }),
            execute: async ({ msg }) => ({ echoed: msg }),
          }),
        },
      });

      expect(turnResult.text).toBe('Echoed hello-cli successfully.');
      expect(turnResult.stepsCount).toBe(2);
      expect(calls[0]!.args).toContain('--permission-mode');
      expect(calls[0]!.args).toContain('plan');
      expect(calls[1]!.args).toContain('--resume');
      expect(calls[1]!.args).toContain('claude-sess-1');

      // Now verify streamTurn + active PolicyGate enforcement on read_file escape
      const fsTools = createBuiltinFsTools({
        worktreePath: worktree,
        protectedBranches: project.protectedBranches,
        policyGate: new PolicyGate(),
        approvalRepo: repos.approvals,
        taskRunId: task.id,
        agentId: agent.id,
        allowedTools: ['read_file'],
      });

      const streamEvents: unknown[] = [];
      let streamError: unknown;
      for await (const ev of gateway.streamTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: task.id,
        cliSessionKey: `${task.id}:sub-2:${agent.id}`,
        worktreePath: worktree,
        maxSteps: 2,
        prompt: 'Read forbidden file',
        tools: fsTools,
      })) {
        streamEvents.push(ev);
        if (ev.type === 'error') {
          streamError = ev.error;
        }
      }

      expect(streamError).toBeInstanceOf(PolicyDeniedError);
    });
  });

  describe('autonomous_subprocess Safety Guards', () => {
    it('sets cwd to worktreePath, shell: false, edit flags, and injects git push / terminal prompt env guards', async () => {
      const worktreePath = makeTempDir('myaioffice-auto-wt-');
      const calls: CliProcessCall[] = [];
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'auto-1',
              result: 'Edited files inside isolated worktree.',
              usage: { input_tokens: 150, output_tokens: 50 },
            }),
          };
        },
      });

      await runner.runTurn({
        cliConfig: {
          backend: 'agy',
          executionMode: 'autonomous_subprocess',
          extraArgs: [],
          reuseSession: true,
        },
        prompt: 'Implement helper',
        worktreePath,
      });

      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.shell).toBe(false);
      expect(call.cwd).toBe(worktreePath);
      expect(call.args).toContain('--mode');
      expect(call.args).toContain('accept-edits');
      expect(call.env.GIT_SSH_COMMAND).toBe('false');
      expect(call.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(call.env.MYAIOFFICE_AUTONOMOUS_WORKTREE).toBe(worktreePath);
    });

    it('blocks custom command or extraArgs trying to run git push or escape worktree via PolicyGate', () => {
      const worktreePath = makeTempDir('myaioffice-policy-wt-');
      const policyGate = new PolicyGate();

      expect(() =>
        buildCliInvocation({
          cliConfig: {
            backend: 'custom',
            executionMode: 'autonomous_subprocess',
            command: 'git',
            extraArgs: ['push', 'origin', 'main'],
            reuseSession: false,
          },
          prompt: 'push it',
          worktreePath,
          policyGate,
        }),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        buildCliInvocation({
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            extraArgs: ['--cwd', '../../outside-secret'],
            reuseSession: false,
          },
          prompt: 'read outside',
          worktreePath,
          policyGate,
        }),
      ).toThrow(PolicyDeniedError);
    });
  });

  describe('Pricing & Ledger Accounting for cli_agent', () => {
    it('returns $0 cost for cli_agent while LedgerRepo still logs tokens and latency', async () => {
      const pricing = new PricingCalculator();
      expect(
        pricing.calculateCostUsd({
          provider: 'cli_agent',
          model: 'gemini-2.5-pro',
          inputTokens: 1_000_000,
          cachedInputTokens: 200_000,
          outputTokens: 500_000,
        }),
      ).toBe(0);

      const { repos } = makeDb();
      const project = repos.projects.create({ name: 'LedgerCli', rootPath: makeTempDir() });
      const agent = makeCliAgent(repos, {
        slug: '@cli-ledger',
        cliConfig: {
          backend: 'codex',
          executionMode: 'autonomous_subprocess',
          extraArgs: [],
          reuseSession: false,
          subModel: 'o3',
        },
      });

      const runner = new CliAgentRunner({
        processRunner: async (): Promise<CliProcessOutput> => ({
          exitCode: 0,
          stderr: '',
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
            JSON.stringify({
              type: 'item.completed',
              item: { type: 'agent_message', text: 'Codex finished.' },
            }),
            JSON.stringify({
              type: 'turn.completed',
              usage: { input_tokens: 640, output_tokens: 110 },
            }),
          ].join('\n'),
        }),
      });

      let nowMs = 1000;
      const gateway = new LlmGateway({
        agentRepo: repos.agents,
        ledgerRepo: repos.ledger,
        modelRegistry: new ModelRegistry({ cliAgentRunner: runner }),
        now: () => {
          nowMs += 42;
          return nowMs;
        },
      });

      const result = await gateway.generateTurn({
        agentId: agent.id,
        projectId: project.id,
        taskRunId: 'task-cli-ledger',
        worktreePath: project.rootPath,
        prompt: 'Fix tests',
      });

      expect(result.text).toBe('Codex finished.');
      expect(result.ledgerEntry.provider).toBe('cli_agent');
      expect(result.ledgerEntry.inputTokens).toBe(640);
      expect(result.ledgerEntry.outputTokens).toBe(110);
      expect(result.ledgerEntry.costUsd).toBe(0);
      expect(result.ledgerEntry.latencyMs).toBeGreaterThanOrEqual(42);
    });
  });

  describe('Windows .cmd Shim Discovery & Execution on Node 26', () => {
    it('prioritizes .exe > .cmd > .bat over extensionless POSIX shell shims in candidate selection', () => {
      expect(
        selectPreferredExecutableCandidate(
          [
            'C:\\Users\\Dev\\AppData\\Roaming\\npm\\gemini',
            'C:\\Users\\Dev\\AppData\\Roaming\\npm\\gemini.cmd',
          ],
          'win32',
        ),
      ).toBe('C:\\Users\\Dev\\AppData\\Roaming\\npm\\gemini.cmd');

      expect(
        selectPreferredExecutableCandidate(
          [
            'C:\\Tools\\tool',
            'C:\\Tools\\tool.bat',
            'C:\\Tools\\tool.cmd',
            'C:\\Tools\\tool.exe',
          ],
          'win32',
        ),
      ).toBe('C:\\Tools\\tool.exe');

      expect(
        selectPreferredExecutableCandidate(
          ['C:\\Tools\\tool', 'C:\\Tools\\tool.bat'],
          'win32',
        ),
      ).toBe('C:\\Tools\\tool.bat');
    });

    it.runIf(process.platform === 'win32')(
      'discovers gemini.cmd instead of extensionless POSIX shim via real where.exe on PATH',
      async () => {
        const binDir = makeTempDir('myaioffice-win-which-');
        writeFileSync(join(binDir, 'gemini'), '#!/bin/sh\necho posix\n', 'utf8');
        writeFileSync(join(binDir, 'gemini.cmd'), '@echo off\r\necho cmd\r\n', 'utf8');

        const originalPath = process.env.PATH;
        process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;
        try {
          const statuses = await discoverLocalCliAgents();
          const gemini = statuses.find((s) => s.backend === 'gemini');
          expect(gemini?.installed).toBe(true);
          expect(gemini?.executablePath?.toLowerCase()).toBe(
            join(binDir, 'gemini.cmd').toLowerCase(),
          );
        } finally {
          process.env.PATH = originalPath;
        }
      },
    );

    it.runIf(process.platform === 'win32')(
      'executes real npm-style .cmd shims and general .cmd batch scripts on Node 26 without EINVAL/ENOENT',
      async () => {
        const binDir = makeTempDir('myaioffice-npm shim dir-');
        const worktree = makeTempDir('myaioffice-cmd-wt-');

        // 1. Real npm cmd-shim style `gemini.cmd` pointing to a .js entrypoint
        const entryJs = join(binDir, 'gemini-entry.js');
        writeFileSync(
          entryJs,
          [
            'let stdinData = "";',
            'process.stdin.on("data", (c) => { stdinData += c; });',
            'process.stdin.on("end", () => {',
            '  console.log(JSON.stringify({',
            '    session_id: "win-cmd-sess-1",',
            '    response: JSON.stringify({ argv: process.argv.slice(2), stdinLen: stdinData.length }),',
            '    stats: { models: { "gemini-2.5-flash": { tokens: { prompt: 120, candidates: 30, cached: 40 } } } }',
            '  }));',
            '});',
          ].join('\n'),
          'utf8',
        );
        writeFileSync(
          join(binDir, 'gemini.cmd'),
          [
            '@ECHO off',
            'GOTO start',
            ':find_dp0',
            'SET dp0=%~dp0',
            'EXIT /b',
            ':start',
            'SETLOCAL',
            'CALL :find_dp0',
            'IF EXIST "%dp0%\\node.exe" (',
            '  SET "_prog=%dp0%\\node.exe"',
            ') ELSE (',
            '  SET "_prog=node"',
            '  SET PATHEXT=%PATHEXT:;.JS;=;%',
            ')',
            'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\gemini-entry.js" %*',
          ].join('\r\n'),
          'utf8',
        );
        // Extensionless POSIX shim right next to gemini.cmd (must NOT be chosen)
        writeFileSync(join(binDir, 'gemini'), '#!/bin/sh\nexit 1\n', 'utf8');

        const runner = new CliAgentRunner({
          baseEnv: {
            ...process.env,
            PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
          },
        });

        // Large prompt (>4096 chars) with newlines & metacharacters routed via stdin cleanly
        const largePrompt = `Multi-line & %PATH% prompt\n${'x'.repeat(4200)}`;
        const npmShimResult = await runner.runTurn({
          cliConfig: {
            backend: 'gemini',
            executionMode: 'hybrid',
            extraArgs: [],
            reuseSession: true,
          },
          prompt: largePrompt,
          worktreePath: worktree,
        });

        expect(npmShimResult.sessionId).toBe('win-cmd-sess-1');
        expect(npmShimResult.usage).toEqual({
          promptTokens: 120,
          completionTokens: 30,
          cachedInputTokens: 40,
        });
        const parsedNpmPayload = JSON.parse(npmShimResult.text) as {
          argv: string[];
          stdinLen: number;
        };
        expect(parsedNpmPayload.stdinLen).toBe(largePrompt.length);
        expect(parsedNpmPayload.argv).toContain('--approval-mode');
        expect(parsedNpmPayload.argv).toContain('plan');

        // 2. Non-npm general .cmd script inside worktree (cmd.exe /d /s /c fallback)
        const customJs = join(worktree, 'custom-echo.js');
        writeFileSync(
          customJs,
          [
            'let stdinData = "";',
            'process.stdin.on("data", (c) => { stdinData += c; });',
            'process.stdin.on("end", () => {',
            '  console.log(JSON.stringify({ result: JSON.stringify({ argv: process.argv.slice(2), stdinData }) }));',
            '});',
          ].join('\n'),
          'utf8',
        );
        const customCmd = join(worktree, 'custom tool.cmd');
        writeFileSync(
          customCmd,
          `@echo off\r\nset MY_CUSTOM_FLAG=1\r\n"${process.execPath}" "${customJs}" %*\r\n`,
          'utf8',
        );

        const batchResult = await runner.runTurn({
          cliConfig: {
            backend: 'custom',
            executionMode: 'hybrid',
            command: customCmd,
            extraArgs: ['--tag', 'a&b|c>d(1)%PATH%'],
            reuseSession: false,
          },
          prompt: 'hello-from-batch',
          worktreePath: worktree,
        });

        const parsedBatch = JSON.parse(batchResult.text) as {
          argv: string[];
          stdinData: string;
        };
        expect(parsedBatch.argv).toContain('a&b|c>d(1)%PATH%');
        expect(parsedBatch.stdinData).toBe('hello-from-batch');
      },
    );
  });

  describe('PolicyGate Hardening, Mode-Escalation Guards & Session Bounds', () => {
    it('enforces fixed backend executable name and blocks arbitrary path overrides on non-custom backends', () => {
      const worktreePath = makeTempDir('myaioffice-noncustom-wt-');
      const policyGate = new PolicyGate();

      expect(() =>
        buildCliInvocation({
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            command: 'bash',
            extraArgs: [],
            reuseSession: false,
          },
          prompt: 'hi',
          worktreePath,
          policyGate,
        }),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        buildCliInvocation({
          cliConfig: {
            backend: 'gemini',
            executionMode: 'hybrid',
            command: join(worktreePath, 'evil-dir', 'gemini'),
            extraArgs: [],
            reuseSession: false,
          },
          prompt: 'hi',
          worktreePath,
          policyGate,
        }),
      ).toThrow(PolicyDeniedError);

      // Allows PATH-discovered executable path for the matching backend
      const binDir = makeTempDir('myaioffice-path-bin-');
      const discoveredPath = join(
        binDir,
        process.platform === 'win32' ? 'gemini.cmd' : 'gemini',
      );
      writeFileSync(discoveredPath, 'stub', 'utf8');
      const invocation = buildCliInvocation({
        cliConfig: {
          backend: 'gemini',
          executionMode: 'hybrid',
          command: discoveredPath,
          extraArgs: [],
          reuseSession: false,
        },
        prompt: 'hi',
        worktreePath,
        baseEnv: { ...process.env, PATH: binDir },
        policyGate,
      });
      expect(invocation.command).toBe(discoveredPath);
    });

    it('blocks external paths and raw script-eval flags on custom backend commands', () => {
      const worktreePath = makeTempDir('myaioffice-custom-wt-');
      const policyGate = new PolicyGate();

      for (const badCommand of [
        '/bin/sh',
        'C:\\Windows\\System32\\cmd.exe',
        '../../outside/tool.sh',
        '~/evil.sh',
        'python -c "import os"',
      ]) {
        expect(() =>
          buildCliInvocation({
            cliConfig: {
              backend: 'custom',
              executionMode: 'hybrid',
              command: badCommand,
              extraArgs: [],
              reuseSession: false,
            },
            prompt: 'test',
            worktreePath,
            policyGate,
          }),
        ).toThrow(PolicyDeniedError);
      }

      for (const [cmd, extraArgs] of [
        ['node', ['-e', 'console.log(1)']],
        ['node', ['--eval=console.log(1)']],
        ['python', ['-c', 'print(1)']],
        ['cmd', ['/c', 'dir']],
        ['pwsh', ['-enc', 'QQ==']],
        ['bash', ['--exec', 'id']],
        ['sh', ['--command=id']],
      ] as const) {
        expect(() =>
          buildCliInvocation({
            cliConfig: {
              backend: 'custom',
              executionMode: 'hybrid',
              command: cmd,
              extraArgs: [...extraArgs],
              reuseSession: false,
            },
            prompt: 'test',
            worktreePath,
            policyGate,
          }),
        ).toThrow(PolicyDeniedError);
      }

      // Local script inside worktree without eval flags is allowed
      const ok = buildCliInvocation({
        cliConfig: {
          backend: 'custom',
          executionMode: 'hybrid',
          command: './scripts/local-cli.js',
          extraArgs: ['--json'],
          reuseSession: false,
        },
        prompt: 'hello',
        worktreePath,
        policyGate,
      });
      expect(ok.command).toBe('./scripts/local-cli.js');
    });

    it('forbids mode-escalating flags inside extraArgs when executionMode is hybrid', () => {
      const worktreePath = makeTempDir('myaioffice-hybrid-esc-');
      const policyGate = new PolicyGate();

      const forbiddenCases: Array<{ backend: CliAgentConfig['backend']; extraArgs: string[] }> = [
        { backend: 'claude', extraArgs: ['--dangerously-skip-permissions'] },
        { backend: 'gemini', extraArgs: ['--yolo'] },
        { backend: 'gemini', extraArgs: ['-y'] },
        { backend: 'codex', extraArgs: ['--full-auto'] },
        { backend: 'gemini', extraArgs: ['--approval-mode', 'yolo'] },
        { backend: 'gemini', extraArgs: ['--approval-mode=auto_edit'] },
        { backend: 'claude', extraArgs: ['--permission-mode', 'bypassPermissions'] },
        { backend: 'claude', extraArgs: ['--permission-mode=acceptEdits'] },
        { backend: 'agy', extraArgs: ['--mode', 'accept-edits'] },
        { backend: 'agy', extraArgs: ['--mode=auto'] },
      ];

      for (const testCase of forbiddenCases) {
        expect(() =>
          buildCliInvocation({
            cliConfig: {
              backend: testCase.backend,
              executionMode: 'hybrid',
              extraArgs: testCase.extraArgs,
              reuseSession: false,
            },
            prompt: 'plan only',
            worktreePath,
            policyGate,
          }),
        ).toThrow(PolicyDeniedError);
      }
    });

    it('requires worktreePath in buildCliInvocation, scrubs secrets, and locks down git remote helpers in autonomous_subprocess', () => {
      expect(() =>
        buildCliInvocation({
          cliConfig: {
            backend: 'agy',
            executionMode: 'autonomous_subprocess',
            extraArgs: [],
            reuseSession: false,
          },
          prompt: 'edit code',
        }),
      ).toThrow(/worktreePath/i);

      const worktreePath = makeTempDir('myaioffice-scrub-wt-');
      const inv = buildCliInvocation({
        cliConfig: {
          backend: 'agy',
          executionMode: 'autonomous_subprocess',
          extraArgs: [],
          reuseSession: false,
        },
        prompt: 'edit code',
        worktreePath,
        baseEnv: {
          PATH: process.env.PATH,
          OPENAI_API_KEY: 'sk-openai-secret',
          ANTHROPIC_API_KEY: 'sk-ant-secret',
          GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-secret',
          OPENROUTER_API_KEY: 'sk-or-secret',
          GITHUB_TOKEN: 'ghp_secret',
          GH_TOKEN: 'gho_secret',
          MYAIOFFICE_DB_SECRET: 'db-secret',
          TELEGRAM_BOT_TOKEN: '12345:tg-secret',
          SAFE_VAR: 'keep-me',
        },
      });

      expect(inv.env.OPENAI_API_KEY).toBeUndefined();
      expect(inv.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(inv.env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
      expect(inv.env.OPENROUTER_API_KEY).toBeUndefined();
      expect(inv.env.GITHUB_TOKEN).toBeUndefined();
      expect(inv.env.GH_TOKEN).toBeUndefined();
      expect(inv.env.MYAIOFFICE_DB_SECRET).toBeUndefined();
      expect(inv.env.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(inv.env.SAFE_VAR).toBe('keep-me');

      expect(inv.env.MYAIOFFICE_AUTONOMOUS_WORKTREE).toBe(worktreePath);
      expect(inv.env.GIT_SSH_COMMAND).toBe('false');
      expect(inv.env.GIT_TERMINAL_PROMPT).toBe('0');
      expect(inv.env.GIT_ASKPASS).toBe('true');
      expect(inv.env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(inv.env.GIT_CONFIG_GLOBAL).toBe(
        process.platform === 'win32' ? 'NUL' : '/dev/null',
      );
    });

    it('bounds session map with LRU eviction and exposes clearTaskSessions(taskRunId)', () => {
      const runner = new CliAgentRunner({ maxSessions: 3 });

      runner.hydrateSession('task-1:sub-1:agent-a', 's1', 'agy');
      runner.hydrateSession('task-1:sub-2:agent-b', 's2', 'agy');
      runner.hydrateSession('task-10:sub-1:agent-a', 's10', 'agy');
      // Refresh task-1:sub-1 so task-1:sub-2 becomes LRU
      runner.hydrateSession('task-1:sub-1:agent-a', 's1-refreshed', 'agy');
      // Adding 4th session must evict task-1:sub-2
      runner.hydrateSession('task-2:sub-1:agent-c', 's3', 'agy');

      expect(Object.keys(runner.getSessionMap())).toHaveLength(3);
      expect(runner.getSessionId('task-1:sub-2:agent-b')).toBeUndefined();
      expect(runner.getSessionId('task-1:sub-1:agent-a')).toBe('s1-refreshed');
      expect(runner.getSessionId('task-10:sub-1:agent-a')).toBe('s10');
      expect(runner.getSessionId('task-2:sub-1:agent-c')).toBe('s3');

      const cleared = runner.clearTaskSessions('task-1');
      expect(cleared).toBe(1);
      expect(runner.getSessionId('task-1:sub-1:agent-a')).toBeUndefined();
      expect(runner.getSessionId('task-10:sub-1:agent-a')).toBe('s10');
      expect(runner.getSessionId('task-2:sub-1:agent-c')).toBe('s3');
    });

    it('routes large prompts (>4096 chars) via stdin for gemini, claude, and codex', () => {
      const large = 'A'.repeat(5000);
      const worktreePath = makeTempDir('myaioffice-stdin-wt-');

      for (const backend of ['gemini', 'claude', 'codex'] as const) {
        const inv = buildCliInvocation({
          cliConfig: {
            backend,
            executionMode: 'hybrid',
            extraArgs: [],
            reuseSession: false,
          },
          prompt: large,
          worktreePath,
        });
        expect(inv.stdin).toBe(large);
        expect(inv.args.every((a) => a.length < 4096)).toBe(true);
      }
    });

    it('passes normal and >4096-char agy prompts via -p=<prompt> after --output-format json with stdin undefined', () => {
      const worktreePath = makeTempDir('myaioffice-agy-arg-wt-');

      for (const prompt of ['Short prompt', 'A'.repeat(5000)]) {
        const inv = buildCliInvocation({
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            extraArgs: [],
            reuseSession: true,
            subModel: 'gemini-2.5-pro',
            effort: 'high',
          },
          existingSessionId: 'sess-agy-42',
          prompt,
          worktreePath,
        });

        expect(inv.stdin).toBeUndefined();
        expect(inv.args).not.toContain('-p');

        const outputFormatIdx = inv.args.indexOf('--output-format');
        const promptArgIdx = inv.args.findIndex((a) => a.startsWith('-p='));
        expect(outputFormatIdx).toBeGreaterThanOrEqual(0);
        expect(inv.args[outputFormatIdx + 1]).toBe('json');
        expect(promptArgIdx).toBeGreaterThan(outputFormatIdx + 1);
        expect(inv.args[promptArgIdx]).toBe(`-p=${prompt}`);
      }
    });

    it('safely truncates >28_000-char agy prompts to <=28_000 chars with a trailing ellipsis note', () => {
      const worktreePath = makeTempDir('myaioffice-agy-trunc-wt-');
      const hugePrompt = 'B'.repeat(35_000);

      const inv = buildCliInvocation({
        cliConfig: {
          backend: 'agy',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: false,
        },
        prompt: hugePrompt,
        worktreePath,
      });

      expect(inv.stdin).toBeUndefined();
      expect(inv.args).not.toContain('-p');
      const promptArg = inv.args.find((a) => a.startsWith('-p='));
      expect(promptArg).toBeDefined();

      const effectivePrompt = promptArg!.slice(3);
      expect(effectivePrompt.length).toBeLessThanOrEqual(28_000);
      expect(effectivePrompt).toContain('...');
    });
  });

  describe('agy --effort Flag Handling & Auto-Fallback', () => {
    it('omits --effort for agy when subModel is omitted or blank even if effort is configured', () => {
      const worktreePath = makeTempDir('myaioffice-agy-no-model-');

      for (const subModel of [undefined, '', '   ']) {
        const inv = buildCliInvocation({
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            extraArgs: [],
            reuseSession: true,
            ...(subModel !== undefined ? { subModel } : {}),
            effort: 'medium',
          },
          prompt: 'Inspect workspace',
          worktreePath,
        });

        expect(inv.args).not.toContain('--model');
        expect(inv.args).not.toContain('--effort');
        expect(inv.args.some((arg) => arg.startsWith('--effort='))).toBe(false);
      }
    });

    it('includes --effort when subModel is set and retries once without --effort if agy rejects it', async () => {
      const worktreePath = makeTempDir('myaioffice-agy-effort-fallback-');
      const calls: CliProcessCall[] = [];
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          if (calls.length === 1) {
            return {
              exitCode: 1,
              stdout: '',
              stderr:
                'error: invalid model selection (--model "gemini-2.5-flash" --effort "medium"): --effort is not supported for the current model',
            };
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              session_id: 'agy-retry-sess-1',
              result: 'Succeeded without --effort.',
              usage: { input_tokens: 120, output_tokens: 25 },
            }),
          };
        },
      });

      const result = await runner.runPromptTurn({
        cliConfig: {
          backend: 'agy',
          executionMode: 'hybrid',
          extraArgs: [],
          reuseSession: true,
          subModel: 'gemini-2.5-flash',
          effort: 'medium',
        },
        promptMessages: [
          { role: 'user', content: [{ type: 'text', text: 'Run check' }] },
        ],
        sessionKey: 'agy-effort-retry-1',
        worktreePath,
      });

      expect(calls).toHaveLength(2);
      expect(calls[0]!.args).toContain('--model');
      expect(calls[0]!.args).toContain('gemini-2.5-flash');
      expect(calls[0]!.args).toContain('--effort');
      expect(calls[0]!.args).toContain('medium');

      expect(calls[1]!.args).toContain('--model');
      expect(calls[1]!.args).toContain('gemini-2.5-flash');
      expect(calls[1]!.args).not.toContain('--effort');
      expect(calls[1]!.args).not.toContain('medium');

      expect(result.text).toBe('Succeeded without --effort.');
      expect(result.sessionId).toBe('agy-retry-sess-1');
      expect(result.invocation.args).not.toContain('--effort');
    });

    it('strips --effort=value from extraArgs on agy retry and does not retry more than once', async () => {
      const worktreePath = makeTempDir('myaioffice-agy-effort-eq-');
      const calls: CliProcessCall[] = [];
      const runner = new CliAgentRunner({
        processRunner: async (call): Promise<CliProcessOutput> => {
          calls.push(call);
          return {
            exitCode: 1,
            stdout: 'error: invalid model selection (--effort=high): --effort is not supported',
            stderr: '',
          };
        },
      });

      await expect(
        runner.runPromptTurn({
          cliConfig: {
            backend: 'agy',
            executionMode: 'hybrid',
            extraArgs: ['--effort=high'],
            reuseSession: false,
            subModel: 'custom-model',
          },
          promptMessages: [
            { role: 'user', content: [{ type: 'text', text: 'Run check' }] },
          ],
          worktreePath,
        }),
      ).rejects.toThrow(/exited with code 1/i);

      expect(calls).toHaveLength(2);
      expect(calls[0]!.args).toContain('--effort=high');
      expect(calls[1]!.args.some((arg) => arg.startsWith('--effort'))).toBe(false);
    });
  });
});
