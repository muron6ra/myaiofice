import {
  APPROVAL_ACTION_KINDS,
  type ApprovalActionKind,
  type ApprovalRequest,
} from '@myaioffice/shared';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ApprovalRepo } from '../db/index.js';
import type { PolicyGate } from '../security/index.js';
import {
  ApprovalRequiredError,
  PolicyDeniedError,
  filterToolsByAllowList,
} from './errors.js';

export interface ProposedSubtaskDraft {
  title: string;
  acceptanceCriteria: string;
  assignedAgentSlug: string;
  dependsOnTitles?: string[];
}

export interface AskAgentInput {
  targetAgentSlug: string;
  question: string;
  context?: string;
}

export interface ProposePlanUpdateInput {
  reason: string;
  proposedSubtasks: ProposedSubtaskDraft[];
}

export interface ReportBlockerInput {
  reason: string;
  questionForUser: string;
}

export interface CompleteSubtaskInput {
  summary: string;
  testsPassed: boolean;
  testOutputSummary: string;
}

export interface RequestExternalActionInput {
  actionKind: ApprovalActionKind;
  summary: string;
  commandOrPayload: string | Record<string, unknown>;
}

export interface OfficeCommCallbacks {
  askAgent?: (input: AskAgentInput) => Promise<unknown> | unknown;
  proposePlanUpdate?: (input: ProposePlanUpdateInput) => Promise<unknown> | unknown;
  reportBlocker?: (input: ReportBlockerInput) => Promise<unknown> | unknown;
  completeSubtask?: (input: CompleteSubtaskInput) => Promise<unknown> | unknown;
  requestExternalAction?: (input: RequestExternalActionInput) => Promise<unknown> | unknown;
}

export interface BuiltinOfficeCommOptions {
  allowedTools?: readonly string[];
  approvalRepo?: ApprovalRepo;
  taskRunId?: string;
  subtaskId?: string | null;
  agentId?: string;
  policyGate?: PolicyGate;
  worktreePath?: string;
  currentBranch?: string;
  protectedBranches?: readonly string[];
  dbPath?: string;
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
}

/**
 * Creates inter-agent office communication and task lifecycle tools:
 * `ask_agent`, `propose_plan_update`, `report_blocker`, `complete_subtask`,
 * and `request_external_action`.
 */
export function createBuiltinOfficeCommTools(
  callbacks: OfficeCommCallbacks,
  options?: BuiltinOfficeCommOptions,
): ToolSet {
  const allTools: ToolSet = {
    ask_agent: tool({
      description: 'Ask another AI office colleague a concise technical question in the internal discussion room.',
      parameters: z.object({
        targetAgentSlug: z.string().min(1),
        question: z.string().min(1),
        context: z.string().optional(),
      }),
      execute: async (input) => {
        if (!callbacks.askAgent) {
          throw new Error('ask_agent callback is not configured for this execution context');
        }
        return await callbacks.askAgent(input);
      },
    }),

    propose_plan_update: tool({
      description: 'Propose an updated subtask DAG plan for the current task.',
      parameters: z.object({
        reason: z.string().min(1),
        proposedSubtasks: z.array(
          z.object({
            title: z.string().min(1),
            acceptanceCriteria: z.string().min(1),
            assignedAgentSlug: z.string().min(1),
            dependsOnTitles: z.array(z.string()).optional(),
          }),
        ),
      }),
      execute: async (input) => {
        if (!callbacks.proposePlanUpdate) {
          throw new Error('propose_plan_update callback is not configured for this execution context');
        }
        return await callbacks.proposePlanUpdate(input);
      },
    }),

    report_blocker: tool({
      description: 'Escalate a blocker that requires user clarification before work can proceed.',
      parameters: z.object({
        reason: z.string().min(1),
        questionForUser: z.string().min(1),
      }),
      execute: async (input) => {
        if (!callbacks.reportBlocker) {
          throw new Error('report_blocker callback is not configured for this execution context');
        }
        return await callbacks.reportBlocker(input);
      },
    }),

    complete_subtask: tool({
      description: 'Mark the assigned subtask as completed with verification summary.',
      parameters: z.object({
        summary: z.string().min(1),
        testsPassed: z.boolean(),
        testOutputSummary: z.string(),
      }),
      execute: async (input) => {
        if (!callbacks.completeSubtask) {
          throw new Error('complete_subtask callback is not configured for this execution context');
        }
        return await callbacks.completeSubtask(input);
      },
    }),

    request_external_action: tool({
      description: 'Explicitly queue an ApprovalRequest for a user-approved external side effect.',
      parameters: z.object({
        actionKind: z.enum(APPROVAL_ACTION_KINDS),
        summary: z.string().min(1),
        commandOrPayload: z.union([z.string(), z.record(z.string(), z.unknown())]),
      }),
      execute: async (input) => {
        if (options?.policyGate && options.worktreePath) {
          const cmd =
            typeof input.commandOrPayload === 'string'
              ? input.commandOrPayload
              : typeof input.commandOrPayload.command === 'string'
                ? input.commandOrPayload.command
                : null;
          if (cmd && cmd.trim().length > 0) {
            const decision = options.policyGate.evaluate({
              kind: 'shell',
              command: cmd,
              worktreeRoot: options.worktreePath,
              currentBranch: options.currentBranch,
              protectedBranches: options.protectedBranches,
              dbPath: options.dbPath,
            });
            if (decision.verdict === 'DENY') {
              throw new PolicyDeniedError(decision);
            }
          }
        }
        if (callbacks.requestExternalAction) {
          return await callbacks.requestExternalAction(input);
        }
        if (options?.approvalRepo && options.taskRunId && options.agentId) {
          const payload =
            typeof input.commandOrPayload === 'string'
              ? { command: input.commandOrPayload, reason: input.summary }
              : { ...input.commandOrPayload, reason: input.summary };

          const approval = options.approvalRepo.create({
            taskRunId: options.taskRunId,
            subtaskId: options.subtaskId ?? null,
            agentId: options.agentId,
            actionKind: input.actionKind,
            payload,
            status: 'PENDING',
          });
          if (options.onApprovalCreated) {
            await options.onApprovalCreated(approval);
          }
          throw new ApprovalRequiredError(approval, input.summary);
        }
        throw new Error(
          'request_external_action callback or approvalRepo context is not configured',
        );
      },
    }),
  };

  return filterToolsByAllowList(allTools, options?.allowedTools) as ToolSet;
}
