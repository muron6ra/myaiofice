import type { CliAgentConfig } from '@myaioffice/shared';
import { describe, expect, it } from 'vitest';
import { buildCliInvocation } from '../../src/llm/index.js';

const cfg: CliAgentConfig = {
  backend: 'agy',
  executionMode: 'hybrid',
  reuseSession: true,
} as CliAgentConfig;

describe('chat mode CLI invocation', () => {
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
      baseEnv: { OPENAI_API_KEY: 'k', GH_TOKEN: 't', MYAIOFFICE_X: '1', TELEGRAM_BOT_TOKEN: 'z', PATH: 'p' },
    });
    expect(inv.env.OPENAI_API_KEY).toBeUndefined();
    expect(inv.env.GH_TOKEN).toBeUndefined();
    expect(inv.env.MYAIOFFICE_X).toBeUndefined();
    expect(inv.env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(inv.env.GIT_SSH_COMMAND).toBe('false');
    expect(inv.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(inv.env.PATH).toBe('p');
  });
});
