import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_WORKSPACE_BRANCH,
  LocalMergeCoordinator,
  WorktreeManager,
  sanitizeGitRefComponent,
} from '../../src/git/index.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('@myaioffice/core Git WorktreeManager & LocalMergeCoordinator', () => {
  const tempDirs: string[] = [];

  async function createTempRepo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'myaioffice-git-test-'));
    tempDirs.push(dir);

    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Test User');
    await git(dir, 'config', 'user.email', 'test@example.com');

    writeFileSync(join(dir, 'README.md'), '# Test Repo\n', 'utf8');
    writeFileSync(join(dir, 'shared.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'initial commit');

    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates task branch without switching root checkout and merges parallel worktrees cleanly', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const mainHeadBefore = await git(repoDir, 'rev-parse', 'main');

    const wm = new WorktreeManager(repoDir);
    const merger = new LocalMergeCoordinator(repoDir);

    const ensured = await wm.ensureTaskBranch('1');
    expect(ensured.taskBranch).toBe('ai-office/task-1');
    expect(ensured.baseBranch).toBe('main');

    // Idempotent re-call
    const ensuredAgain = await wm.ensureTaskBranch('1', 'main');
    expect(ensuredAgain).toEqual(ensured);

    // Root checkout remains on main and clean
    expect(await git(repoDir, 'symbolic-ref', '--short', 'HEAD')).toBe('main');

    const [wt1, wt2] = await Promise.all([
      wm.acquireWorktree('1', 'sub-1'),
      wm.acquireWorktree('1', 'sub-2'),
    ]);

    expect(wt1.subtaskBranch).toBe('ai-office/subtask-sub-1');
    expect(wt2.subtaskBranch).toBe('ai-office/subtask-sub-2');
    expect(existsSync(wt1.worktreePath)).toBe(true);
    expect(existsSync(wt2.worktreePath)).toBe(true);

    // Crash-recovery reuse returns same valid worktree
    const wt1Reused = await wm.acquireWorktree('1', 'sub-1');
    expect(wt1Reused).toEqual(wt1);

    const active = await wm.listActiveWorktrees();
    expect(active.length).toBeGreaterThanOrEqual(3);

    // Parallel edits in separate worktrees
    writeFileSync(join(wt1.worktreePath, 'backend.ts'), 'export const api = 1;\n', 'utf8');
    writeFileSync(join(wt2.worktreePath, 'frontend.ts'), 'export const ui = 2;\n', 'utf8');

    const [res1, res2] = await Promise.all([
      merger.mergeSubtaskToTaskBranch('1', 'sub-1', 'feat: backend api'),
      merger.mergeSubtaskToTaskBranch('1', 'sub-2', 'feat: frontend ui'),
    ]);

    expect(res1.status).toBe('MERGED');
    expect(res2.status).toBe('MERGED');
    if (res1.status === 'MERGED') {
      expect(res1.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(res1.changedFiles).toContain('backend.ts');
    }
    if (res2.status === 'MERGED') {
      expect(res2.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(res2.changedFiles).toContain('frontend.ts');
    }

    // No-changes merge returns NO_CHANGES
    const wt3 = await wm.acquireWorktree('1', 'sub-empty');
    expect(existsSync(wt3.worktreePath)).toBe(true);
    const resEmpty = await merger.mergeSubtaskToTaskBranch('1', 'sub-empty');
    expect(resEmpty).toEqual({ status: 'NO_CHANGES' });

    // main remains completely clean & untouched
    expect(await git(repoDir, 'rev-parse', 'main')).toBe(mainHeadBefore);
    expect(await git(repoDir, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(await git(repoDir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(repoDir, 'backend.ts'))).toBe(false);
    expect(existsSync(join(repoDir, 'frontend.ts'))).toBe(false);

    // getTaskDiff shows changes from both subtasks relative to main
    const diff = await wm.getTaskDiff('1', 'main');
    expect(diff).toContain('backend.ts');
    expect(diff).toContain('frontend.ts');

    // Clean worktree release
    await wm.releaseWorktree('sub-1', { deleteBranch: true });
    await wm.releaseWorktree('sub-2', { deleteBranch: true });
    await wm.releaseWorktree('sub-empty', { deleteBranch: true });
    expect(existsSync(wt1.worktreePath)).toBe(false);
    expect(existsSync(wt2.worktreePath)).toBe(false);

    // Apply approved merge to base branch
    const baseMerge = await merger.applyApprovedMergeToBase('1', 'main');
    expect(baseMerge.status).toBe('MERGED');
    expect(baseMerge.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoDir, 'backend.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'export const api = 1;\n',
    );
    expect(readFileSync(join(repoDir, 'frontend.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'export const ui = 2;\n',
    );
  });

  it('detects line conflicts, aborts merge cleanly, and leaves main and task branch uncorrupted', { timeout: 20_000 }, async () => {
    const repoDir = await createTempRepo();
    const mainHeadBefore = await git(repoDir, 'rev-parse', 'main');

    const wm = new WorktreeManager(repoDir);
    const merger = new LocalMergeCoordinator(wm);

    await wm.ensureTaskBranch('conflict-1', 'main');
    const wtA = await wm.acquireWorktree('conflict-1', 'sub-a');
    const wtB = await wm.acquireWorktree('conflict-1', 'sub-b');

    writeFileSync(join(wtA.worktreePath, 'shared.txt'), 'line 1\nedit from A\nline 3\n', 'utf8');
    writeFileSync(join(wtB.worktreePath, 'shared.txt'), 'line 1\nedit from B\nline 3\n', 'utf8');

    const mergeA = await merger.mergeSubtaskToTaskBranch('conflict-1', 'sub-a');
    expect(mergeA.status).toBe('MERGED');

    const taskHeadAfterA = await git(repoDir, 'rev-parse', 'ai-office/task-conflict-1');

    const mergeB = await merger.mergeSubtaskToTaskBranch('conflict-1', 'sub-b');
    expect(mergeB).toEqual({
      status: 'CONFLICT',
      conflictFiles: ['shared.txt'],
    });

    // Task branch and main remain uncorrupted with no lingering merge state or temp worktree
    expect(await git(repoDir, 'rev-parse', 'ai-office/task-conflict-1')).toBe(taskHeadAfterA);
    expect(await git(repoDir, 'rev-parse', 'main')).toBe(mainHeadBefore);
    expect(await git(repoDir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(repoDir, '.ai-office', 'worktrees', '_merge-conflict-1'))).toBe(false);

    // If main diverges on the same line, applyApprovedMergeToBase aborts cleanly with CONFLICT
    writeFileSync(join(repoDir, 'shared.txt'), 'line 1\nedit on main\nline 3\n', 'utf8');
    await git(repoDir, 'add', 'shared.txt');
    await git(repoDir, 'commit', '-m', 'main diverges');
    const mainHeadDiverged = await git(repoDir, 'rev-parse', 'main');

    const baseConflict = await merger.applyApprovedMergeToBase('conflict-1', 'main');
    expect(baseConflict).toEqual({
      status: 'CONFLICT',
      conflictFiles: ['shared.txt'],
    });
    expect(await git(repoDir, 'rev-parse', 'main')).toBe(mainHeadDiverged);
    expect(await git(repoDir, 'status', '--porcelain')).toBe('');
  });

  it('sanitizes ref components and applies approved merge when .ai-office/ exists without prior exclude', { timeout: 20_000 }, async () => {
    expect(sanitizeGitRefComponent('-flag-like', 'subtaskId')).toBe('flag-like');
    expect(sanitizeGitRefComponent('team/sub-1', 'subtaskId')).toBe('team-sub-1');
    expect(() => sanitizeGitRefComponent('---', 'subtaskId')).toThrow();

    const repoDir = await createTempRepo();
    const wm = new WorktreeManager(repoDir);
    const merger = new LocalMergeCoordinator(repoDir);

    await wm.ensureTaskBranch('excl-1', 'main');
    const wt = await wm.acquireWorktree('excl-1', 'sub-1');
    writeFileSync(join(wt.worktreePath, 'feature.txt'), 'hello\n', 'utf8');
    const merged = await merger.mergeSubtaskToTaskBranch('excl-1', 'sub-1');
    expect(merged.status).toBe('MERGED');

    // Simulate missing exclude entry before applyApprovedMergeToBase runs on a fresh coordinator
    writeFileSync(join(repoDir, '.git', 'info', 'exclude'), '', 'utf8');
    const freshMerger = new LocalMergeCoordinator(repoDir);
    const applied = await freshMerger.applyApprovedMergeToBase('excl-1', 'main');
    expect(applied.status).toBe('MERGED');
  });

  it('supports plain non-git folders in direct workspace mode without deleting rootPath', { timeout: 20_000 }, async () => {
    const plainDir = mkdtempSync(join(tmpdir(), 'myaioffice-nongit-test-'));
    tempDirs.push(plainDir);
    writeFileSync(join(plainDir, 'notes.txt'), 'keep me\n', 'utf8');

    const wm = new WorktreeManager(plainDir);
    const merger = new LocalMergeCoordinator(wm);

    expect(await wm.isGitRepoWithCommits()).toBe(false);

    const ensured = await wm.ensureTaskBranch('task-nongit');
    expect(ensured).toEqual({
      taskBranch: LOCAL_WORKSPACE_BRANCH,
      baseBranch: LOCAL_WORKSPACE_BRANCH,
    });

    const wt = await wm.acquireWorktree('task-nongit', 'sub-1');
    expect(wt).toEqual({
      worktreePath: plainDir,
      subtaskBranch: LOCAL_WORKSPACE_BRANCH,
    });

    expect(await wm.listActiveWorktrees()).toEqual([]);
    expect(await wm.getTaskDiff('task-nongit', LOCAL_WORKSPACE_BRANCH)).toBe('');
    expect(await merger.mergeSubtaskToTaskBranch('task-nongit', 'sub-1')).toEqual({
      status: 'NO_CHANGES',
    });
    expect(await merger.applyApprovedMergeToBase('task-nongit', LOCAL_WORKSPACE_BRANCH)).toEqual({
      status: 'MERGED',
      commitSha: LOCAL_WORKSPACE_BRANCH,
    });

    await wm.releaseWorktree('sub-1', { deleteBranch: true });
    expect(existsSync(plainDir)).toBe(true);
    expect(readFileSync(join(plainDir, 'notes.txt'), 'utf8')).toBe('keep me\n');
    expect(existsSync(join(plainDir, '.git'))).toBe(false);
    expect(existsSync(join(plainDir, '.ai-office', 'worktrees'))).toBe(false);
  });

  it('supports empty git init repos with 0 commits in direct workspace mode', { timeout: 20_000 }, async () => {
    const emptyGitDir = mkdtempSync(join(tmpdir(), 'myaioffice-emptygit-test-'));
    tempDirs.push(emptyGitDir);
    await git(emptyGitDir, 'init');
    writeFileSync(join(emptyGitDir, 'draft.txt'), 'uncommitted\n', 'utf8');

    const wm = new WorktreeManager(emptyGitDir);
    const merger = new LocalMergeCoordinator(wm);

    expect(await wm.isGitRepoWithCommits()).toBe(false);

    const ensured = await wm.ensureTaskBranch('task-emptygit');
    expect(ensured).toEqual({
      taskBranch: LOCAL_WORKSPACE_BRANCH,
      baseBranch: LOCAL_WORKSPACE_BRANCH,
    });

    const wt = await wm.acquireWorktree('task-emptygit', 'sub-2');
    expect(wt).toEqual({
      worktreePath: emptyGitDir,
      subtaskBranch: LOCAL_WORKSPACE_BRANCH,
    });

    expect(await wm.listActiveWorktrees()).toEqual([]);
    expect(await wm.getTaskDiff('task-emptygit', LOCAL_WORKSPACE_BRANCH)).toBe('');
    expect(await merger.mergeSubtaskToTaskBranch('task-emptygit', 'sub-2')).toEqual({
      status: 'NO_CHANGES',
    });
    expect(await merger.applyApprovedMergeToBase('task-emptygit', LOCAL_WORKSPACE_BRANCH)).toEqual({
      status: 'MERGED',
      commitSha: LOCAL_WORKSPACE_BRANCH,
    });

    await wm.releaseWorktree('sub-2', { deleteBranch: true });
    expect(existsSync(emptyGitDir)).toBe(true);
    expect(readFileSync(join(emptyGitDir, 'draft.txt'), 'utf8')).toBe('uncommitted\n');
    const excludePath = join(emptyGitDir, '.git', 'info', 'exclude');
    if (existsSync(excludePath)) {
      expect(readFileSync(excludePath, 'utf8')).not.toContain('.ai-office/');
    }
    expect(existsSync(join(emptyGitDir, '.ai-office', 'worktrees'))).toBe(false);
  });
});
