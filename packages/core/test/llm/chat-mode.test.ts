import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliAgentConfig } from '@myaioffice/shared';
import { tool, type LanguageModelV1CallOptions } from 'ai';
import { MockLanguageModelV1 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OfficeDatabase, createRepositories } from '../../src/db/index.js';
import {
  CliAgentRunner,
  LlmGateway,
  ModelRegistry,
  buildCliInvocation,
  type CliProcessCall,
  type CliProcessOutput,
} from '../../src/llm/index.js';
import { isTaskRequest, stripTaskCommand } from '../../src/orchestrator/index.js';

const cfg: CliAgentConfig = {
  backend: 'agy',
  executionMode: 'hybrid',
  extraArgs: [],
  reuseSession: true,
};

describe('chat mode CLI invocation', () => {
  const openDbs: OfficeDatabase[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('agy turn 1 has no -c; turn 2 uses -c and never --resume', () => {
    const t1 = buildCliInvocation({ cliConfig: cfg, prompt: 'merhaba', chatMode: true, worktreePath: process.cwd(), baseEnv: {} });
    expect(t1.args).not.toContain('-c');
    const t2 = buildCliInvocation({
      cliConfig: cfg,
      prompt: 'devam',
      chatMode: true,
      continueSession: true,
      existingSessionId: 'sess-1',
      worktreePath: process.cwd(),
      baseEnv: {},
    });
    expect(t2.args).toContain('-c');
    expect(t2.args).not.toContain('--resume');
    expect(t2.args.at(-1)).toBe('-p=devam');
    expect(t2.args.indexOf('-c')).toBeLessThan(t2.args.indexOf('-p=devam'));
    expect(t2.args[t2.args.indexOf('--mode') + 1]).toBe('auto');
    expect(t2.cwd).toBe(process.cwd());
  });

  it('chat mode scrubs secrets and hardens git env', () => {
    const inv = buildCliInvocation({
      cliConfig: cfg,
      prompt: 'x',
      chatMode: true,
      worktreePath: process.cwd(),
      baseEnv: {
        OPENAI_API_KEY: 'k',
        ANTHROPIC_API_KEY: 'a',
        GOOGLE_GENERATIVE_AI_API_KEY: 'g',
        OPENROUTER_API_KEY: 'o',
        GITHUB_TOKEN: 'gt',
        GH_TOKEN: 't',
        MYAIOFFICE_X: '1',
        TELEGRAM_BOT_TOKEN: 'z',
        PATH: 'p',
      },
    });
    expect(inv.env.OPENAI_API_KEY).toBeUndefined();
    expect(inv.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(inv.env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(inv.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(inv.env.GITHUB_TOKEN).toBeUndefined();
    expect(inv.env.GH_TOKEN).toBeUndefined();
    expect(inv.env.MYAIOFFICE_X).toBeUndefined();
    expect(inv.env.MYAIOFFICE_AUTONOMOUS_WORKTREE).toBeUndefined();
    expect(inv.env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(inv.env.GIT_SSH_COMMAND).toBe('false');
    expect(inv.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(inv.env.GIT_ASKPASS).toBe('true');
    expect(inv.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(inv.env.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
    expect(inv.env.PATH).toBe('p');
  });

  it('chat mode omits plan flags for gemini/claude and supports claude --continue on turn 2 without session_id', async () => {
    const rootPath = mkdtempSync(join(tmpdir(), 'myaioffice-chat-cli-'));
    tempDirs.push(rootPath);

    const gemInv = buildCliInvocation({
      cliConfig: { backend: 'gemini', executionMode: 'hybrid', extraArgs: [], reuseSession: false },
      prompt: 'selam',
      chatMode: true,
      worktreePath: rootPath,
      baseEnv: {},
    });
    expect(gemInv.args).not.toContain('plan');

    const calls: CliProcessCall[] = [];
    const runner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        calls.push(call);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({ response: `cevap-${calls.length}` }),
        };
      },
    });
    const claudeCfg: CliAgentConfig = {
      backend: 'claude',
      executionMode: 'hybrid',
      extraArgs: [],
      reuseSession: true,
    };

    const r1 = await runner.runPromptTurn({
      chatMode: true,
      cliConfig: claudeCfg,
      promptMessages: [{ role: 'user', content: [{ type: 'text', text: 'ilk mesaj' }] }],
      sessionKey: 'chat:t1:claude',
      worktreePath: rootPath,
    });
    expect(r1.text).toBe('cevap-1');
    expect(calls[0]!.args).not.toContain('plan');
    expect(calls[0]!.args).not.toContain('--continue');

    const r2 = await runner.runPromptTurn({
      chatMode: true,
      cliConfig: claudeCfg,
      promptMessages: [{ role: 'user', content: [{ type: 'text', text: 'ikinci mesaj' }] }],
      sessionKey: 'chat:t1:claude',
      worktreePath: rootPath,
    });
    expect(r2.text).toBe('cevap-2');
    expect(calls[1]!.args).toContain('--continue');
    expect(calls[1]!.args).not.toContain('--resume');
    expect(calls[1]!.args).not.toContain('plan');
  });

  it('LlmGateway chatMode strips system prompts, tools, and supports prompt fallback', async () => {
    const db = new OfficeDatabase(':memory:');
    openDbs.push(db);
    const repos = createRepositories(db);
    const project = repos.projects.create({ name: 'GatewayChatProj', rootPath: process.cwd() });
    const agent = repos.agents.create({
      slug: '@chat-api',
      name: 'Chat API',
      roleKind: 'specialist',
      systemPrompt: 'SHOULD_NOT_BE_SENT',
      provider: 'openai',
      model: 'gpt-4o-mini',
    });

    const captured: LanguageModelV1CallOptions[] = [];
    const registry = new ModelRegistry({
      customLanguageModelFactory: (a) =>
        new MockLanguageModelV1({
          provider: `${a.provider}.mock`,
          modelId: a.model,
          doGenerate: async (opts) => {
            captured.push(opts);
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              finishReason: 'stop',
              usage: { promptTokens: 4, completionTokens: 2 },
              text: 'selam',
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
      agentId: agent.id,
      projectId: project.id,
      chatMode: true,
      staticSystemPrefix: 'STATIC_SYSTEM_SHOULD_NOT_SEND',
      dynamicSystemContext: 'DYNAMIC_CONTEXT_SHOULD_NOT_SEND',
      systemMessages: [{ role: 'system', content: 'EXPLICIT_SYSTEM_SHOULD_NOT_SEND' }],
      prompt: 'merhaba',
      tools: {
        write_file: tool({
          description: 'Write file',
          parameters: z.object({ path: z.string() }),
          execute: async () => 'no',
        }),
      },
    });

    expect(res.text).toBe('selam');
    expect(captured).toHaveLength(1);
    const opts = captured[0]!;
    expect(opts.prompt).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'merhaba' }] },
    ]);
    expect(opts.mode.type === 'regular' ? opts.mode.tools : []).toBeUndefined();
  });

  it('CliAgentRunner chatMode parses agy JSON response as-is and passes -c on turn 2 even without session_id', async () => {
    const rootPath = mkdtempSync(join(tmpdir(), 'myaioffice-agy-chat-'));
    tempDirs.push(rootPath);
    const calls: CliProcessCall[] = [];
    const runner = new CliAgentRunner({
      processRunner: async (call): Promise<CliProcessOutput> => {
        calls.push(call);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            response: calls.length === 1 ? 'Merhaba!\nSatir 2' : 'Devam ediyorum.',
          }),
        };
      },
    });

    const agyCfg: CliAgentConfig = {
      backend: 'agy',
      executionMode: 'hybrid',
      extraArgs: [],
      reuseSession: true,
      effort: 'high',
    };

    const t1 = await runner.runPromptTurn({
      chatMode: true,
      cliConfig: agyCfg,
      promptMessages: [
        { role: 'system', content: 'IGNORED' },
        { role: 'user', content: [{ type: 'text', text: '@agy merhaba' }] },
      ],
      toolsInstruction: 'IGNORED_TOOLS',
      sessionKey: 'chat:t1:agy',
      worktreePath: rootPath,
    });
    expect(t1.text).toBe('Merhaba!\nSatir 2');
    expect(t1.sentPrompt).toBe('@agy merhaba');
    expect(calls[0]!.cwd).toBe(rootPath);
    expect(calls[0]!.args).not.toContain('-c');
    expect(calls[0]!.args).not.toContain('--effort');
    expect(calls[0]!.args).toContain('auto');
    expect(calls[0]!.args).not.toContain('plan');
    expect(calls[0]!.args.at(-1)).toBe('-p=@agy merhaba');

    const t2 = await runner.runPromptTurn({
      chatMode: true,
      cliConfig: agyCfg,
      promptMessages: [{ role: 'user', content: [{ type: 'text', text: 'nasil gidiyor?' }] }],
      sessionKey: 'chat:t1:agy',
      worktreePath: rootPath,
    });
    expect(t2.text).toBe('Devam ediyorum.');
    expect(calls[1]!.args).toContain('-c');
    expect(calls[1]!.args).not.toContain('--resume');
    expect(calls[1]!.args.at(-1)).toBe('-p=nasil gidiyor?');
  });

  it('isTaskRequest and stripTaskCommand distinguish chat vs /gorev or /task commands', () => {
    expect(isTaskRequest('@agy merhaba')).toBe(false);
    expect(isTaskRequest('merhaba')).toBe(false);
    expect(isTaskRequest('selam /gorev degil')).toBe(false);
    expect(isTaskRequest('/gorev fix bug')).toBe(true);
    expect(isTaskRequest('/task fix bug')).toBe(true);
    expect(isTaskRequest('@qa /gorev verify')).toBe(true);
    expect(isTaskRequest('/gorev @qa verify')).toBe(true);

    expect(stripTaskCommand('/gorev fix bug')).toBe('fix bug');
    expect(stripTaskCommand('/task fix bug')).toBe('fix bug');
    expect(stripTaskCommand('@qa /gorev verify')).toBe('@qa verify');
    expect(stripTaskCommand('/gorev @qa verify')).toBe('@qa verify');
  });
});

