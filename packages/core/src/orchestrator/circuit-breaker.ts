import { createHash } from 'node:crypto';
import type { CircuitBreakerConfig, SubtaskNode, TaskRun } from '@myaioffice/shared';
import type { TaskRepo } from '../db/index.js';

export interface CircuitBreakerDeps {
  taskRepo: TaskRepo;
}

export type PreTurnEvaluation =
  | { tripped: false }
  | { tripped: true; reason: 'budget_exceeded' | 'max_turns_exceeded'; message: string };

export interface RecordFailureResult {
  tripped: boolean;
  identicalFailureCount: number;
  errorHash: string;
}

/**
 * Normalizes an error or test failure string by stripping timestamps, UUIDs,
 * file URLs, absolute/worktree paths, line/column numbers, and hex addresses,
 * then hashes the canonical signature with SHA-256.
 */
export function normalizeErrorSignature(rawError: string): string {
  const normalized = rawError
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/file:\/\/\/(?:[a-zA-Z]:[\\/])?(?:[^\s:'")]+[\\/])*[^\s:'")]+(?::\d+(?::\d+)?)?/gi, '<path>')
    .replace(/[a-zA-Z]:[\\/](?:[^\s:'")]+[\\/])*[^\s:'")]+(?::\d+(?::\d+)?)?/g, '<path>')
    .replace(/(?:^|(?<=[\s(['"=]))\/(?:[\w.-]+\/)+[\w.-]+(?::\d+(?::\d+)?)?/g, '<path>')
    .replace(/(?:<path>|[\w.-]+\.[a-z0-9]+):\d+(?::\d+)?/gi, '<path>')
    .replace(/:\d+(?::\d+)?/g, '')
    .replace(/\bline\s+\d+\b/gi, 'line <n>')
    .replace(/\bcol(?:umn)?\s+\d+\b/gi, 'col <n>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b\d{10,13}\b/g, '<epoch>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Evaluates pre-turn budget/turn caps, tracks identical test/runtime failure signatures,
 * and enforces discussion round limits. All guardrails respect `cbConfig.mode === 'disabled'`.
 */
export class CircuitBreaker {
  private readonly taskRepo: TaskRepo;

  constructor(deps: CircuitBreakerDeps) {
    this.taskRepo = deps.taskRepo;
  }

  normalizeErrorSignature(rawError: string): string {
    return normalizeErrorSignature(rawError);
  }

  evaluatePreTurn(taskRun: TaskRun): PreTurnEvaluation {
    if (taskRun.cbConfig.mode === 'disabled') {
      return { tripped: false };
    }

    if (taskRun.spentUsd >= taskRun.cbConfig.maxBudgetUsd) {
      return {
        tripped: true,
        reason: 'budget_exceeded',
        message: `Task budget exceeded ($${taskRun.spentUsd.toFixed(4)} >= $${taskRun.cbConfig.maxBudgetUsd.toFixed(4)})`,
      };
    }

    if (taskRun.turnCount >= taskRun.cbConfig.maxTurns) {
      return {
        tripped: true,
        reason: 'max_turns_exceeded',
        message: `Task turn limit exceeded (${taskRun.turnCount} >= ${taskRun.cbConfig.maxTurns})`,
      };
    }

    return { tripped: false };
  }

  recordTestOrTurnFailure(
    subtaskId: string,
    rawError: string,
    cbConfig: CircuitBreakerConfig,
  ): RecordFailureResult {
    const subtask = this.taskRepo.getSubtask(subtaskId);
    if (!subtask) {
      throw new Error(`Subtask "${subtaskId}" not found`);
    }

    const errorHash = this.normalizeErrorSignature(rawError);
    const identicalFailureCount =
      subtask.lastErrorHash === errorHash ? subtask.identicalFailureCount + 1 : 1;

    this.taskRepo.updateSubtask(subtaskId, {
      lastErrorHash: errorHash,
      identicalFailureCount,
    });

    const tripped =
      cbConfig.mode === 'enabled' && identicalFailureCount >= cbConfig.maxIdenticalFailures;

    return {
      tripped,
      identicalFailureCount,
      errorHash,
    };
  }

  isDiscussionLimitReached(cbConfig: CircuitBreakerConfig, currentRounds: number): boolean {
    if (cbConfig.mode === 'disabled') {
      return false;
    }
    return currentRounds >= cbConfig.maxDiscussionRounds;
  }

  checkDiscussionLimit(
    taskRunOrConfig: TaskRun | CircuitBreakerConfig,
    currentRounds: number,
  ): boolean {
    const cbConfig =
      'cbConfig' in taskRunOrConfig ? taskRunOrConfig.cbConfig : taskRunOrConfig;
    return this.isDiscussionLimitReached(cbConfig, currentRounds);
  }

  /**
   * Returns `true` if a previously `CIRCUIT_BROKEN` task still violates its current `cbConfig`.
   */
  isTaskStillTripped(
    taskRun: TaskRun,
    subtasks: readonly SubtaskNode[],
    discussionRounds: number = 0,
  ): boolean {
    if (taskRun.cbConfig.mode === 'disabled') {
      return false;
    }
    if (this.evaluatePreTurn(taskRun).tripped) {
      return true;
    }
    if (
      taskRun.workingState.discussionLimitTripped === true &&
      this.isDiscussionLimitReached(taskRun.cbConfig, discussionRounds)
    ) {
      return true;
    }
    return subtasks.some(
      (s) =>
        s.status !== 'COMPLETED' &&
        s.identicalFailureCount >= taskRun.cbConfig.maxIdenticalFailures,
    );
  }
}
