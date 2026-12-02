import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ApprovalRequest } from '@myaioffice/shared';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ApprovalRepo } from '../db/index.js';
import { PolicyGate, SecretRedactor, resolveRealPathOrNearestParent } from '../security/index.js';
import { PolicyDeniedError, enforcePolicyDecision, filterToolsByAllowList } from './errors.js';

export interface BuiltinFsToolsOptions {
  worktreePath: string;
  protectedBranches?: readonly string[];
  policyGate: PolicyGate;
  approvalRepo: ApprovalRepo;
  taskRunId: string;
  subtaskId?: string | null;
  agentId: string;
  dbPath?: string;
  secretRedactor?: SecretRedactor;
  allowedTools?: readonly string[];
  approvedPaths?: readonly string[];
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
}

const IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', '.ai-office']);
const MAX_READ_BYTES = 512 * 1024;

function normalizeApprovedTarget(rootPath: string, rawTarget: string): string {
  const resolved = path.resolve(rootPath, rawTarget);
  const rel = path.relative(rootPath, resolved).replace(/\\/g, '/');
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

function resolveInsideWorktree(rootPath: string, targetPath: string): string {
  let realTarget: string;
  try {
    realTarget = resolveRealPathOrNearestParent(path.resolve(rootPath, targetPath));
  } catch {
    throw new PolicyDeniedError({
      verdict: 'DENY',
      reason: `Path "${targetPath}" could not be safely resolved inside worktree`,
      matchedRule: 'path_outside_worktree',
    });
  }
  const rel = path.relative(
    process.platform === 'win32' ? rootPath.toLowerCase() : rootPath,
    process.platform === 'win32' ? realTarget.toLowerCase() : realTarget,
  );
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PolicyDeniedError({
      verdict: 'DENY',
      reason: `Path "${targetPath}" resolves outside the assigned worktree root`,
      matchedRule: 'path_outside_worktree',
    });
  }
  return realTarget;
}

/**
 * Creates sandboxed filesystem builtin tools (`read_file`, `write_file`, `edit_file`,
 * `list_dir`, `search_files`) guarded by PolicyGate and SecretRedactor.
 */
export function createBuiltinFsTools(options: BuiltinFsToolsOptions): ToolSet {
  const redactor = options.secretRedactor ?? new SecretRedactor();
  const rootPath = resolveRealPathOrNearestParent(options.worktreePath);
  const approvedPathSet = new Set(
    (options.approvedPaths ?? []).map((p) => normalizeApprovedTarget(rootPath, p)),
  );

  const checkPathPolicy = async (
    operation: 'read' | 'write' | 'edit' | 'list' | 'search',
    targetPath: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const decision = options.policyGate.evaluate({
      kind: 'fs',
      operation,
      targetPath,
      worktreeRoot: rootPath,
      protectedBranches: options.protectedBranches,
      dbPath: options.dbPath,
    });

    if (
      decision.verdict === 'REQUIRE_APPROVAL' &&
      decision.actionKind === 'env_access' &&
      approvedPathSet.has(normalizeApprovedTarget(rootPath, targetPath))
    ) {
      return resolveInsideWorktree(rootPath, targetPath);
    }

    await enforcePolicyDecision({
      decision,
      approvalRepo: options.approvalRepo,
      taskRunId: options.taskRunId,
      subtaskId: options.subtaskId,
      agentId: options.agentId,
      defaultActionKind: 'env_access',
      payload: {
        toolName,
        args,
        reason: decision.reason,
      },
      onApprovalCreated: options.onApprovalCreated,
    });

    return resolveInsideWorktree(rootPath, targetPath);
  };

  const allTools: ToolSet = {
    read_file: tool({
      description: 'Read a UTF-8 text file inside the assigned worktree, optionally by line range.',
      parameters: z.object({
        path: z.string().min(1).describe('Relative path within the worktree'),
        startLine: z.number().int().positive().optional(),
        endLine: z.number().int().positive().optional(),
      }),
      execute: async ({ path: targetPath, startLine, endLine }) => {
        const resolved = await checkPathPolicy('read', targetPath, 'read_file', {
          path: targetPath,
          startLine,
          endLine,
        });
        if (!existsSync(resolved)) {
          throw new Error(`File not found: ${targetPath}`);
        }
        const stat = statSync(resolved);
        if (!stat.isFile()) {
          throw new Error(`Path is not a file: ${targetPath}`);
        }
        if (stat.size > MAX_READ_BYTES) {
          throw new Error(`File exceeds ${MAX_READ_BYTES} byte limit; read by line range or split`);
        }

        const raw = readFileSync(resolved, 'utf8');
        const lines = raw.split(/\r?\n/);
        const start = startLine ? Math.max(1, startLine) : 1;
        const end = endLine ? Math.min(lines.length, endLine) : lines.length;
        const slice = start <= end ? lines.slice(start - 1, end).join('\n') : '';

        return {
          path: targetPath,
          startLine: start,
          endLine: end,
          totalLines: lines.length,
          content: redactor.redact(slice),
        };
      },
    }),

    write_file: tool({
      description: 'Create or overwrite a file inside the assigned worktree.',
      parameters: z.object({
        path: z.string().min(1).describe('Relative path within the worktree'),
        content: z.string(),
      }),
      execute: async ({ path: targetPath, content }) => {
        const resolved = await checkPathPolicy('write', targetPath, 'write_file', {
          path: targetPath,
        });
        mkdirSync(path.dirname(resolved), { recursive: true });
        writeFileSync(resolved, content, 'utf8');
        return {
          path: targetPath,
          bytesWritten: Buffer.byteLength(content, 'utf8'),
        };
      },
    }),

    edit_file: tool({
      description: 'Replace an exact text match inside an existing file in the assigned worktree.',
      parameters: z.object({
        path: z.string().min(1),
        target: z.string().min(1),
        replacement: z.string(),
        replaceAll: z.boolean().optional(),
      }),
      execute: async ({ path: targetPath, target, replacement, replaceAll }) => {
        const resolved = await checkPathPolicy('edit', targetPath, 'edit_file', {
          path: targetPath,
        });
        if (!existsSync(resolved)) {
          throw new Error(`File not found: ${targetPath}`);
        }
        const original = readFileSync(resolved, 'utf8');
        if (!original.includes(target)) {
          throw new Error(`Target snippet not found in "${targetPath}"`);
        }

        let updated: string;
        let replacements = 0;
        if (replaceAll) {
          const parts = original.split(target);
          replacements = parts.length - 1;
          updated = parts.join(replacement);
        } else {
          const firstIdx = original.indexOf(target);
          const secondIdx = original.indexOf(target, firstIdx + target.length);
          if (secondIdx !== -1) {
            throw new Error(
              `Target snippet matched multiple times in "${targetPath}"; provide more context or set replaceAll=true`,
            );
          }
          updated =
            original.slice(0, firstIdx) +
            replacement +
            original.slice(firstIdx + target.length);
          replacements = 1;
        }

        writeFileSync(resolved, updated, 'utf8');
        return { path: targetPath, replacements };
      },
    }),

    list_dir: tool({
      description: 'List files and subdirectories inside the assigned worktree.',
      parameters: z.object({
        path: z.string().optional().default('.'),
        maxDepth: z.number().int().min(1).max(6).optional().default(2),
      }),
      execute: async ({ path: targetPath = '.', maxDepth = 2 }) => {
        const resolved = await checkPathPolicy('list', targetPath, 'list_dir', {
          path: targetPath,
          maxDepth,
        });
        if (!existsSync(resolved)) {
          throw new Error(`Directory not found: ${targetPath}`);
        }

        const entries: Array<{ path: string; type: 'file' | 'directory' }> = [];
        const walk = (dir: string, depth: number) => {
          if (depth > maxDepth) {
            return;
          }
          const dirItems = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const item of dirItems) {
            if (IGNORED_SEARCH_DIRS.has(item.name)) {
              continue;
            }
            const abs = path.join(dir, item.name);
            const rel = path.relative(rootPath, abs).replace(/\\/g, '/');
            if (item.isDirectory()) {
              entries.push({ path: rel, type: 'directory' });
              walk(abs, depth + 1);
            } else if (item.isFile()) {
              entries.push({ path: rel, type: 'file' });
            }
          }
        };

        walk(resolved, 1);
        return { path: targetPath, entries };
      },
    }),

    search_files: tool({
      description: 'Search text or regex matches across files inside the assigned worktree.',
      parameters: z.object({
        query: z.string().min(1),
        path: z.string().optional().default('.'),
        isRegex: z.boolean().optional().default(false),
        maxResults: z.number().int().min(1).max(200).optional().default(50),
      }),
      execute: async ({ query, path: targetPath = '.', isRegex = false, maxResults = 50 }) => {
        const resolved = await checkPathPolicy('search', targetPath, 'search_files', {
          query,
          path: targetPath,
        });
        if (!existsSync(resolved)) {
          throw new Error(`Search path not found: ${targetPath}`);
        }

        const matcher = isRegex ? new RegExp(query, 'i') : null;
        const lowerQuery = query.toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];

        const scanFile = (absFile: string) => {
          if (matches.length >= maxResults) {
            return;
          }
          const rel = path.relative(rootPath, absFile).replace(/\\/g, '/');
          // Skip sensitive files (e.g. .env*, *.key) unless explicitly permitted
          const readDecision = options.policyGate.evaluate({
            kind: 'fs',
            operation: 'read',
            targetPath: rel,
            worktreeRoot: rootPath,
            protectedBranches: options.protectedBranches,
            dbPath: options.dbPath,
          });
          if (readDecision.verdict !== 'ALLOW') {
            return;
          }

          const stat = statSync(absFile);
          if (stat.size > MAX_READ_BYTES) {
            return;
          }
          const content = readFileSync(absFile, 'utf8');
          if (content.includes('\u0000')) {
            return;
          }

          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < maxResults; i += 1) {
            const lineText = lines[i]!;
            const hit = matcher
              ? matcher.test(lineText)
              : lineText.toLowerCase().includes(lowerQuery);
            if (hit) {
              matches.push({
                path: rel,
                line: i + 1,
                text: redactor.redact(lineText.slice(0, 400)),
              });
            }
          }
        };

        const walk = (dir: string) => {
          if (matches.length >= maxResults) {
            return;
          }
          const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const item of items) {
            if (matches.length >= maxResults) {
              return;
            }
            if (IGNORED_SEARCH_DIRS.has(item.name)) {
              continue;
            }
            const abs = path.join(dir, item.name);
            if (item.isDirectory()) {
              walk(abs);
            } else if (item.isFile()) {
              scanFile(abs);
            }
          }
        };

        const targetStat = statSync(resolved);
        if (targetStat.isFile()) {
          scanFile(resolved);
        } else {
          walk(resolved);
        }

        return { query, matches };
      },
    }),
  };

  return filterToolsByAllowList(allTools, options.allowedTools) as ToolSet;
}
