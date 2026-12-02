import { spawn } from 'node:child_process';
import path from 'node:path';
import type { ApprovalRequest } from '@myaioffice/shared';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ApprovalRepo } from '../db/index.js';
import { PolicyGate, SecretRedactor } from '../security/index.js';
import { enforcePolicyDecision, filterToolsByAllowList } from './errors.js';

export interface BuiltinShellToolsOptions {
  worktreePath: string;
  currentBranch?: string;
  protectedBranches?: readonly string[];
  policyGate: PolicyGate;
  approvalRepo: ApprovalRepo;
  taskRunId: string;
  subtaskId?: string | null;
  agentId: string;
  dbPath?: string;
  secretRedactor?: SecretRedactor;
  allowedTools?: readonly string[];
  defaultTimeoutMs?: number;
  maxOutputChars?: number;
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
}

export interface RunCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function executeShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  maxOutputChars: number,
  abortSignal?: AbortSignal,
): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const hardCap = maxOutputChars * 2;

    const appendBounded = (buf: string, chunk: Buffer): string => {
      if (buf.length >= hardCap) {
        return buf;
      }
      return (buf + chunk.toString('utf8')).slice(0, hardCap);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already exited child.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => {
      killChild();
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        killChild();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout: stdout.slice(0, maxOutputChars),
        stderr: stderr.slice(0, maxOutputChars),
        timedOut,
      });
    });
  });
}

/**
 * Creates the `run_command` builtin shell tool, gated by PolicyGate + ShellTokenizer
 * and scrubbed through SecretRedactor.
 */
export function createBuiltinShellTools(options: BuiltinShellToolsOptions): ToolSet {
  const redactor = options.secretRedactor ?? new SecretRedactor();
  const rootPath = path.resolve(options.worktreePath);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  const maxOutputChars = options.maxOutputChars ?? 16_000;

  const tools: ToolSet = {
    run_command: tool({
      description: 'Execute a shell command inside the assigned worktree directory.',
      parameters: z.object({
        command: z.string().min(1).describe('Shell command to execute inside the worktree'),
        timeoutMs: z.number().int().min(100).max(300_000).optional(),
      }),
      execute: async ({ command, timeoutMs }, execOpts) => {
        const decision = options.policyGate.evaluate({
          kind: 'shell',
          command,
          worktreeRoot: rootPath,
          currentBranch: options.currentBranch,
          protectedBranches: options.protectedBranches,
          dbPath: options.dbPath,
        });

        await enforcePolicyDecision({
          decision,
          approvalRepo: options.approvalRepo,
          taskRunId: options.taskRunId,
          subtaskId: options.subtaskId,
          agentId: options.agentId,
          defaultActionKind: 'destructive_cmd',
          payload: {
            command,
            reason: decision.reason,
            matchedRule: decision.matchedRule,
            subcommands: decision.subcommands,
          },
          onApprovalCreated: options.onApprovalCreated,
        });

        const result = await executeShellCommand(
          command,
          rootPath,
          timeoutMs ?? defaultTimeoutMs,
          maxOutputChars,
          execOpts.abortSignal,
        );

        return {
          exitCode: result.exitCode,
          stdout: redactor.redact(result.stdout),
          stderr: redactor.redact(result.stderr),
          timedOut: result.timedOut,
        };
      },
    }),
  };

  return filterToolsByAllowList(tools, options.allowedTools) as ToolSet;
}
