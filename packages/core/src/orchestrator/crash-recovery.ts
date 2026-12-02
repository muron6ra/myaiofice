import { existsSync } from 'node:fs';
import type { ProjectConfig, TaskRun } from '@myaioffice/shared';
import type { Repositories } from '../db/index.js';
import type { WorktreeManager } from '../git/index.js';
import type { ManagerPlanner } from './manager-planner.js';
import { TaskLedgerTracker, safeEmitEvent, type OrchestratorEventHandler } from './shared.js';

export interface CrashRecoveryDeps {
  repos: Repositories;
  managerPlanner: ManagerPlanner;
  getWorktreeManager: (project: ProjectConfig) => WorktreeManager;
  scheduleTaskRun: (taskRunId: string) => Promise<TaskRun>;
  ledgerTracker?: TaskLedgerTracker;
  onEvent?: OrchestratorEventHandler;
}

const INTERRUPTED_STATUSES = ['RUNNING', 'PLANNING', 'DISCUSSING', 'ROUTING'] as const;

/**
 * Recovers interrupted `TaskRun` records (`RUNNING`, `PLANNING`, `DISCUSSING`, `ROUTING`)
 * on daemon startup: validates worktree paths on disk, resets interrupted `RUNNING` subtasks
 * back to `READY`, ensures task branches exist, and resumes execution cleanly.
 */
export class CrashRecoveryService {
  private readonly repos: Repositories;
  private readonly managerPlanner: ManagerPlanner;
  private readonly getWorktreeManager: (project: ProjectConfig) => WorktreeManager;
  private readonly scheduleTaskRun: (taskRunId: string) => Promise<TaskRun>;
  private readonly ledgerTracker?: TaskLedgerTracker;
  private readonly onEvent?: OrchestratorEventHandler;

  constructor(deps: CrashRecoveryDeps) {
    this.repos = deps.repos;
    this.managerPlanner = deps.managerPlanner;
    this.getWorktreeManager = deps.getWorktreeManager;
    this.scheduleTaskRun = deps.scheduleTaskRun;
    this.ledgerTracker = deps.ledgerTracker;
    this.onEvent = deps.onEvent;
  }

  async recoverInterruptedRuns(): Promise<TaskRun[]> {
    const interrupted = this.repos.tasks.listByStatus([...INTERRUPTED_STATUSES]);
    const recovered: TaskRun[] = [];

    for (const taskRun of interrupted) {
      const project = this.repos.projects.getById(taskRun.projectId);
      if (!project || !existsSync(project.rootPath)) {
        this.markRecoveryFailed(
          taskRun,
          taskRun.projectId,
          project
            ? `Crash recovery aborted: project root "${project.rootPath}" does not exist on disk.`
            : `Crash recovery aborted: project "${taskRun.projectId}" not found.`,
        );
        continue;
      }

      try {
        this.ledgerTracker?.seedExisting(taskRun.id);
        const worktreeManager = this.getWorktreeManager(project);
        await worktreeManager.ensureTaskBranch(taskRun.id, taskRun.baseBranch);

        let subtasks = this.repos.tasks.listSubtasks(taskRun.id);

        // If crash happened before subtasks were created, re-plan cleanly.
        if (subtasks.length === 0) {
          const planningTask =
            taskRun.status === 'PLANNING'
              ? taskRun
              : (this.repos.tasks.updateTaskStatus(taskRun.id, 'PLANNING') ?? taskRun);
          await this.managerPlanner.createPlan({
            project,
            threadId: planningTask.threadId,
            taskRun: planningTask,
            userGoal: planningTask.goal,
          });
          subtasks = this.repos.tasks.listSubtasks(taskRun.id);
        }

        for (const sub of subtasks) {
          if (sub.status === 'RUNNING') {
            const validWorktree =
              sub.worktreePath && existsSync(sub.worktreePath) ? sub.worktreePath : null;
            const reset = this.repos.tasks.updateSubtask(sub.id, {
              status: 'READY',
              worktreePath: validWorktree,
            });
            if (reset) {
              safeEmitEvent(this.onEvent, {
                type: 'subtask_updated',
                projectId: project.id,
                subtask: reset,
              });
            }
          }
        }

        const runningTask =
          taskRun.status === 'RUNNING'
            ? taskRun
            : (this.repos.tasks.updateTaskStatus(taskRun.id, 'RUNNING') ?? taskRun);

        safeEmitEvent(this.onEvent, {
          type: 'task_state_changed',
          projectId: project.id,
          taskRun: runningTask,
        });

        // Kick off background scheduler execution (tracked by orchestrator activeRuns).
        void this.scheduleTaskRun(runningTask.id);
        recovered.push(runningTask);
      } catch (error) {
        this.markRecoveryFailed(
          taskRun,
          project.id,
          `Crash recovery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return recovered;
  }

  private markRecoveryFailed(taskRun: TaskRun, projectId: string, reason: string): void {
    const failed = this.repos.tasks.updateTaskStatus(taskRun.id, 'FAILED');
    if (failed) {
      safeEmitEvent(this.onEvent, {
        type: 'task_state_changed',
        projectId,
        taskRun: failed,
      });
    }
    const msg = this.repos.messages.append({
      threadId: taskRun.threadId,
      taskRunId: taskRun.id,
      senderType: 'system',
      visibility: 'main_chat',
      content: reason,
    });
    safeEmitEvent(this.onEvent, {
      type: 'message_created',
      projectId,
      threadId: taskRun.threadId,
      message: msg,
    });
  }
}
