import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PROTECTED_BRANCHES } from '@myaioffice/shared';
import {
  LOCAL_WORKSPACE_BRANCH,
  WorktreeManager,
  runGit,
  sanitizeGitRefComponent,
  withRepoLock,
} from './worktree-manager.js';

export type MergeResult =
  | { status: 'MERGED'; commitSha: string; changedFiles: string[] }
  | { status: 'NO_CHANGES' }
  | { status: 'CONFLICT'; conflictFiles: string[] };

export interface ApplyApprovedMergeResult {
  status: 'MERGED' | 'CONFLICT';
  commitSha?: string;
  conflictFiles?: string[];
}

export interface LocalMergeCoordinatorOptions {
  protectedBranches?: readonly string[];
}

/**
 * Coordinates merges from isolated subtask branches into task branches using temporary
 * merge worktrees, keeping the project root checkout and protected branches untouched.
 */
export class LocalMergeCoordinator {
  private readonly worktreeManager: WorktreeManager;
  private readonly protectedBranches: ReadonlySet<string>;

  constructor(
    rootPathOrManager: string | WorktreeManager,
    options?: LocalMergeCoordinatorOptions,
  ) {
    this.worktreeManager =
      typeof rootPathOrManager === 'string'
        ? new WorktreeManager(rootPathOrManager)
        : rootPathOrManager;
    this.protectedBranches = new Set(
      options?.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES,
    );
  }

  private withRepoLock<T>(fn: () => Promise<T>): Promise<T> {
    return withRepoLock(this.worktreeManager.rootPath, fn);
  }

  private async getGitIdentityArgs(cwd: string): Promise<string[]> {
    try {
      const { stdout } = await runGit(cwd, ['var', 'GIT_AUTHOR_IDENT']);
      if (stdout.trim()) {
        return [];
      }
    } catch {
      // Fallback identity used below when repository/global user identity is unset.
    }
    return ['-c', 'user.name=AI Office', '-c', 'user.email=ai-office@local'];
  }

  private async commitPendingSubtaskChanges(
    worktreePath: string,
    subtaskId: string,
    expectedBranch: string,
    commitMessage?: string,
  ): Promise<void> {
    const { stdout: statusOut } = await runGit(worktreePath, ['status', '--porcelain']);
    if (!statusOut.trim()) {
      return;
    }

    const currentBranch = await this.worktreeManager.getCurrentBranch(worktreePath);
    if (currentBranch !== expectedBranch) {
      throw new Error(
        `Refusing to commit pending changes in "${worktreePath}": expected branch "${expectedBranch}", found "${currentBranch ?? 'DETACHED'}"`,
      );
    }

    await runGit(worktreePath, ['add', '-A']);
    const identityArgs = await this.getGitIdentityArgs(worktreePath);
    const message = commitMessage?.trim() || `ai-office: subtask ${subtaskId}`;
    await runGit(worktreePath, [...identityArgs, 'commit', '-m', message]);
  }

  private async removeTempWorktree(mergeWorktreePath: string): Promise<void> {
    try {
      await runGit(this.worktreeManager.rootPath, [
        'worktree',
        'remove',
        '--force',
        mergeWorktreePath,
      ]);
    } catch {
      // Best-effort removal followed by rm + prune.
    }
    if (existsSync(mergeWorktreePath)) {
      await rm(mergeWorktreePath, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 50,
      });
    }
    await runGit(this.worktreeManager.rootPath, ['worktree', 'prune']);
  }

  private async mergeInWorktree(
    mergeCwd: string,
    sourceBranch: string,
    commitMessage: string,
  ): Promise<{ status: 'MERGED'; commitSha: string; changedFiles: string[] } | { status: 'CONFLICT'; conflictFiles: string[] }> {
    const { stdout: preHeadOut } = await runGit(mergeCwd, ['rev-parse', 'HEAD']);
    const preMergeSha = preHeadOut.trim();
    const identityArgs = await this.getGitIdentityArgs(mergeCwd);

    try {
      await runGit(mergeCwd, [
        ...identityArgs,
        'merge',
        '--no-ff',
        '-m',
        commitMessage,
        '--',
        sourceBranch,
      ]);
    } catch (error) {
      const { stdout: conflictOut } = await runGit(mergeCwd, [
        'diff',
        '--name-only',
        '--diff-filter=U',
      ]);
      const conflictFiles = conflictOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      if (conflictFiles.length > 0) {
        try {
          await runGit(mergeCwd, ['merge', '--abort']);
        } catch {
          await runGit(mergeCwd, ['reset', '--hard', preMergeSha]);
        }
        return { status: 'CONFLICT', conflictFiles };
      }

      throw error;
    }

    const { stdout: postHeadOut } = await runGit(mergeCwd, ['rev-parse', 'HEAD']);
    const commitSha = postHeadOut.trim();
    const { stdout: diffNamesOut } = await runGit(mergeCwd, [
      'diff',
      '--name-only',
      preMergeSha,
      commitSha,
    ]);
    const changedFiles = diffNamesOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    return { status: 'MERGED', commitSha, changedFiles };
  }

  async mergeSubtaskToTaskBranch(
    taskId: string,
    subtaskId: string,
    commitMessage?: string,
  ): Promise<MergeResult> {
    const safeTaskId = sanitizeGitRefComponent(taskId, 'taskId');
    const safeSubtaskId = sanitizeGitRefComponent(subtaskId, 'subtaskId');

    return this.withRepoLock(async () => {
      if (!(await this.worktreeManager.isGitRepoWithCommits())) {
        return { status: 'NO_CHANGES' };
      }

      await this.worktreeManager.ensureWorktreeExclude();
      const taskBranch = this.worktreeManager.getTaskBranchName(safeTaskId);
      const subtaskBranch = this.worktreeManager.getSubtaskBranchName(safeSubtaskId);
      const subtaskWorktreePath = this.worktreeManager.getWorktreePath(safeSubtaskId);

      if (this.protectedBranches.has(taskBranch)) {
        throw new Error(`Refusing to merge subtask into protected branch "${taskBranch}"`);
      }
      if (!(await this.worktreeManager.refExists(`refs/heads/${taskBranch}`))) {
        throw new Error(`Task branch "${taskBranch}" does not exist`);
      }

      if (existsSync(subtaskWorktreePath)) {
        await this.commitPendingSubtaskChanges(
          subtaskWorktreePath,
          safeSubtaskId,
          subtaskBranch,
          commitMessage,
        );
      }

      const { stdout: aheadOut } = await runGit(this.worktreeManager.rootPath, [
        'rev-list',
        '--count',
        `${taskBranch}..${subtaskBranch}`,
      ]);
      if (Number.parseInt(aheadOut.trim(), 10) === 0) {
        return { status: 'NO_CHANGES' };
      }

      const mergeWorktreePath = path.join(
        this.worktreeManager.getWorktreesRoot(),
        `_merge-${safeTaskId}`,
      );
      if (existsSync(mergeWorktreePath)) {
        await this.removeTempWorktree(mergeWorktreePath);
      }
      mkdirSync(this.worktreeManager.getWorktreesRoot(), { recursive: true });

      try {
        await runGit(this.worktreeManager.rootPath, [
          'worktree',
          'add',
          '--',
          mergeWorktreePath,
          taskBranch,
        ]);
        const msg = commitMessage?.trim() || `Merge ${subtaskBranch} into ${taskBranch}`;
        return await this.mergeInWorktree(mergeWorktreePath, subtaskBranch, msg);
      } finally {
        await this.removeTempWorktree(mergeWorktreePath);
      }
    });
  }

  /**
   * Applies a user-approved task branch merge onto `baseBranch`.
   * Must ONLY be called after explicit PolicyGate / ApprovalRequest approval.
   */
  async applyApprovedMergeToBase(
    taskId: string,
    baseBranch: string,
  ): Promise<ApplyApprovedMergeResult> {
    const safeTaskId = sanitizeGitRefComponent(taskId, 'taskId');
    const resolvedBase = baseBranch.trim();
    if (!resolvedBase || resolvedBase.startsWith('-')) {
      throw new Error('baseBranch must be a non-empty branch name');
    }

    return this.withRepoLock(async () => {
      if (!(await this.worktreeManager.isGitRepoWithCommits())) {
        return { status: 'MERGED', commitSha: LOCAL_WORKSPACE_BRANCH };
      }

      await this.worktreeManager.ensureWorktreeExclude();
      const taskBranch = this.worktreeManager.getTaskBranchName(safeTaskId);
      if (!(await this.worktreeManager.refExists(`refs/heads/${taskBranch}`))) {
        throw new Error(`Task branch "${taskBranch}" does not exist`);
      }
      if (!(await this.worktreeManager.refExists(`refs/heads/${resolvedBase}`))) {
        throw new Error(`Base branch "${resolvedBase}" does not exist`);
      }

      const activeWorktrees = await this.worktreeManager.listActiveWorktrees();
      const checkedOutBase = activeWorktrees.find((wt) => wt.branch === resolvedBase);
      const msg = `Merge approved task branch ${taskBranch} into ${resolvedBase}`;

      if (checkedOutBase) {
        if (path.resolve(checkedOutBase.path) !== path.resolve(this.worktreeManager.rootPath)) {
          throw new Error(
            `Base branch "${resolvedBase}" is checked out in another worktree: ${checkedOutBase.path}`,
          );
        }
        const { stdout: statusOut } = await runGit(this.worktreeManager.rootPath, [
          'status',
          '--porcelain',
        ]);
        if (statusOut.trim()) {
          throw new Error(
            `Cannot merge "${taskBranch}" into "${resolvedBase}": root working tree has uncommitted changes`,
          );
        }

        const outcome = await this.mergeInWorktree(this.worktreeManager.rootPath, taskBranch, msg);
        return outcome.status === 'MERGED'
          ? { status: 'MERGED', commitSha: outcome.commitSha }
          : { status: 'CONFLICT', conflictFiles: outcome.conflictFiles };
      }

      const mergeWorktreePath = path.join(
        this.worktreeManager.getWorktreesRoot(),
        `_merge-base-${safeTaskId}`,
      );
      if (existsSync(mergeWorktreePath)) {
        await this.removeTempWorktree(mergeWorktreePath);
      }
      mkdirSync(this.worktreeManager.getWorktreesRoot(), { recursive: true });

      try {
        await runGit(this.worktreeManager.rootPath, [
          'worktree',
          'add',
          '--',
          mergeWorktreePath,
          resolvedBase,
        ]);
        const outcome = await this.mergeInWorktree(mergeWorktreePath, taskBranch, msg);
        return outcome.status === 'MERGED'
          ? { status: 'MERGED', commitSha: outcome.commitSha }
          : { status: 'CONFLICT', conflictFiles: outcome.conflictFiles };
      } finally {
        await this.removeTempWorktree(mergeWorktreePath);
      }
    });
  }
}
