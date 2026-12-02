import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const repoLockTails = new Map<string, Promise<void>>();

export const LOCAL_WORKSPACE_BRANCH = 'local-workspace';

function normalizeRepoKey(rootPath: string): string {
  const resolved = path.resolve(rootPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Serializes Git metadata mutations across all WorktreeManager and LocalMergeCoordinator
 * instances operating on the same repository root path.
 */
export function withRepoLock<T>(rootPath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeRepoKey(rootPath);
  const prev = repoLockTails.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  repoLockTails.set(key, tail);
  void tail.finally(() => {
    if (repoLockTails.get(key) === tail) {
      repoLockTails.delete(key);
    }
  });
  return run;
}

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
}

export interface EnsureTaskBranchResult {
  taskBranch: string;
  baseBranch: string;
}

export interface AcquireWorktreeResult {
  worktreePath: string;
  subtaskBranch: string;
}

export interface ReleaseWorktreeOptions {
  deleteBranch?: boolean;
}

export interface GitCommandError extends Error {
  code?: number | string | null;
  stdout?: string;
  stderr?: string;
}

/**
 * Runs a Git command via `execFile` (never shell interpolation) inside `cwd`.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Validates and normalizes an identifier so it is safe to embed in a Git branch name
 * and flat worktree directory name (strips leading `-` and normalizes internal `/`).
 */
export function sanitizeGitRefComponent(id: string, label: string): string {
  const trimmed = id.trim();
  if (
    !trimmed ||
    /[\s\\~^:?*[\]@{}\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock')
  ) {
    throw new Error(`Invalid ${label} for Git ref/worktree: "${id}"`);
  }

  const normalized = trimmed
    .replace(/\/+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, (match) => (trimmed.endsWith('/') ? '' : match));

  if (
    !normalized ||
    normalized.includes('..') ||
    normalized.startsWith('.') ||
    normalized.endsWith('.') ||
    normalized.endsWith('.lock')
  ) {
    throw new Error(`Invalid ${label} for Git ref/worktree: "${id}"`);
  }
  return normalized;
}

/**
 * Manages isolated Git task branches and per-subtask worktrees under `<rootPath>/.ai-office/worktrees/`.
 */
export class WorktreeManager {
  readonly rootPath: string;
  private cachedCommonDir: string | null = null;

  constructor(rootPath: string) {
    this.rootPath = path.resolve(rootPath);
  }

  getWorktreesRoot(): string {
    return path.join(this.rootPath, '.ai-office', 'worktrees');
  }

  getTaskBranchName(taskId: string): string {
    return `ai-office/task-${sanitizeGitRefComponent(taskId, 'taskId')}`;
  }

  getSubtaskBranchName(subtaskId: string): string {
    return `ai-office/subtask-${sanitizeGitRefComponent(subtaskId, 'subtaskId')}`;
  }

  getWorktreePath(subtaskId: string): string {
    return path.join(this.getWorktreesRoot(), sanitizeGitRefComponent(subtaskId, 'subtaskId'));
  }

  /**
   * Serializes git ref/worktree metadata mutations inside this repository to prevent lock races.
   */
  private withRepoLock<T>(fn: () => Promise<T>): Promise<T> {
    return withRepoLock(this.rootPath, fn);
  }

  async isGitRepoWithCommits(): Promise<boolean> {
    try {
      await runGit(this.rootPath, ['rev-parse', '--verify', 'HEAD^{commit}']);
      return true;
    } catch {
      return false;
    }
  }

  async refExists(ref: string): Promise<boolean> {
    try {
      await runGit(this.rootPath, ['show-ref', '--verify', '--quiet', ref]);
      return true;
    } catch (error) {
      const gitErr = error as GitCommandError;
      if (gitErr.code === 1) {
        return false;
      }
      throw error;
    }
  }

  async getCurrentBranch(cwd: string = this.rootPath): Promise<string | null> {
    try {
      const { stdout } = await runGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
      const name = stdout.trim();
      return name.length > 0 ? name : null;
    } catch {
      return null;
    }
  }

  async ensureWorktreeExclude(): Promise<void> {
    if (!this.cachedCommonDir) {
      const { stdout } = await runGit(this.rootPath, ['rev-parse', '--git-common-dir']);
      const commonDirRaw = stdout.trim();
      this.cachedCommonDir = path.isAbsolute(commonDirRaw)
        ? commonDirRaw
        : path.resolve(this.rootPath, commonDirRaw);
    }

    const infoDir = path.join(this.cachedCommonDir, 'info');
    mkdirSync(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, 'exclude');

    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes('.ai-office/') && !lines.includes('.ai-office')) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      writeFileSync(excludePath, `${existing}${prefix}.ai-office/\n`, 'utf8');
    }
  }

  private async ensureTaskBranchUnlocked(
    taskId: string,
    baseBranch?: string,
  ): Promise<EnsureTaskBranchResult> {
    if (!(await this.isGitRepoWithCommits())) {
      return {
        taskBranch: LOCAL_WORKSPACE_BRANCH,
        baseBranch: LOCAL_WORKSPACE_BRANCH,
      };
    }

    const taskBranch = this.getTaskBranchName(taskId);
    const resolvedBase =
      baseBranch?.trim() || (await this.getCurrentBranch(this.rootPath)) || 'HEAD';

    // Ensure the base commit exists before creating a task branch.
    await runGit(this.rootPath, ['rev-parse', '--verify', `${resolvedBase}^{commit}`]);

    if (!(await this.refExists(`refs/heads/${taskBranch}`))) {
      await runGit(this.rootPath, ['branch', taskBranch, resolvedBase]);
    }

    return { taskBranch, baseBranch: resolvedBase };
  }

  async ensureTaskBranch(taskId: string, baseBranch?: string): Promise<EnsureTaskBranchResult> {
    return this.withRepoLock(() => this.ensureTaskBranchUnlocked(taskId, baseBranch));
  }

  private async isWorktreeValid(worktreePath: string, expectedBranch: string): Promise<boolean> {
    if (!existsSync(worktreePath)) {
      return false;
    }
    try {
      const { stdout: insideOut } = await runGit(worktreePath, [
        'rev-parse',
        '--is-inside-work-tree',
      ]);
      if (insideOut.trim() !== 'true') {
        return false;
      }
      const currentBranch = await this.getCurrentBranch(worktreePath);
      return currentBranch === expectedBranch;
    } catch {
      return false;
    }
  }

  async acquireWorktree(taskId: string, subtaskId: string): Promise<AcquireWorktreeResult> {
    return this.withRepoLock(async () => {
      if (!(await this.isGitRepoWithCommits())) {
        return {
          worktreePath: this.rootPath,
          subtaskBranch: LOCAL_WORKSPACE_BRANCH,
        };
      }

      await this.ensureWorktreeExclude();
      const { taskBranch } = await this.ensureTaskBranchUnlocked(taskId);
      const subtaskBranch = this.getSubtaskBranchName(subtaskId);
      const worktreePath = this.getWorktreePath(subtaskId);

      const active = await this.listActiveWorktrees();
      const normalizedTarget = path.resolve(worktreePath);
      const registered = active.find((wt) => path.resolve(wt.path) === normalizedTarget);

      if (registered && (await this.isWorktreeValid(worktreePath, subtaskBranch))) {
        return { worktreePath, subtaskBranch };
      }

      if (registered) {
        try {
          await runGit(this.rootPath, ['worktree', 'remove', '--force', worktreePath]);
        } catch {
          // Will be cleaned up below via rm + prune.
        }
        await runGit(this.rootPath, ['worktree', 'prune']);
      }

      if (existsSync(worktreePath)) {
        await rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        await runGit(this.rootPath, ['worktree', 'prune']);
      }

      mkdirSync(this.getWorktreesRoot(), { recursive: true });

      if (await this.refExists(`refs/heads/${subtaskBranch}`)) {
        await runGit(this.rootPath, ['worktree', 'add', worktreePath, subtaskBranch]);
      } else {
        await runGit(this.rootPath, [
          'worktree',
          'add',
          '-b',
          subtaskBranch,
          worktreePath,
          taskBranch,
        ]);
      }

      return { worktreePath, subtaskBranch };
    });
  }

  async releaseWorktree(subtaskId: string, opts?: ReleaseWorktreeOptions): Promise<void> {
    return this.withRepoLock(async () => {
      const worktreePath = this.getWorktreePath(subtaskId);
      if (path.resolve(worktreePath) === path.resolve(this.rootPath)) {
        return;
      }
      if (!(await this.isGitRepoWithCommits())) {
        return;
      }
      const subtaskBranch = this.getSubtaskBranchName(subtaskId);

      try {
        await runGit(this.rootPath, ['worktree', 'remove', '--force', worktreePath]);
      } catch {
        // Ignore if not registered; force-remove directory and prune below.
      }

      if (existsSync(worktreePath)) {
        await rm(worktreePath, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      }

      await runGit(this.rootPath, ['worktree', 'prune']);

      if (opts?.deleteBranch && (await this.refExists(`refs/heads/${subtaskBranch}`))) {
        await runGit(this.rootPath, ['branch', '-D', subtaskBranch]);
      }
    });
  }

  async listActiveWorktrees(): Promise<WorktreeInfo[]> {
    if (!(await this.isGitRepoWithCommits())) {
      return [];
    }
    const { stdout } = await runGit(this.rootPath, ['worktree', 'list', '--porcelain']);
    const result: WorktreeInfo[] = [];
    let current: WorktreeInfo | null = null;

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) {
        if (current) {
          result.push(current);
          current = null;
        }
        continue;
      }

      if (line.startsWith('worktree ')) {
        if (current) {
          result.push(current);
        }
        current = { path: path.resolve(line.slice('worktree '.length)) };
      } else if (current && line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length);
      } else if (current && line.startsWith('branch ')) {
        const ref = line.slice('branch '.length);
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      }
    }

    if (current) {
      result.push(current);
    }

    return result;
  }

  async getTaskDiff(taskId: string, baseBranch: string): Promise<string> {
    if (!(await this.isGitRepoWithCommits())) {
      return '';
    }
    const taskBranch = this.getTaskBranchName(taskId);
    const { stdout } = await runGit(this.rootPath, ['diff', `${baseBranch}...${taskBranch}`]);
    return stdout;
  }
}
