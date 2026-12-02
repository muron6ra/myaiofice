export {
  LOCAL_WORKSPACE_BRANCH,
  WorktreeManager,
  runGit,
  sanitizeGitRefComponent,
  withRepoLock,
  type AcquireWorktreeResult,
  type EnsureTaskBranchResult,
  type GitCommandError,
  type ReleaseWorktreeOptions,
  type WorktreeInfo,
} from './worktree-manager.js';
export {
  LocalMergeCoordinator,
  type ApplyApprovedMergeResult,
  type LocalMergeCoordinatorOptions,
  type MergeResult,
} from './local-merge-coordinator.js';
