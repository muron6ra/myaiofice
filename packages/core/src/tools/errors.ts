import type {
  ApprovalActionKind,
  ApprovalPayload,
  ApprovalRequest,
  PolicyDecision,
} from '@myaioffice/shared';
import type { ApprovalRepo } from '../db/index.js';

/**
 * Thrown when PolicyGate intercepts an action requiring explicit user approval.
 * Carries the persisted PENDING ApprovalRequest so the runtime can suspend cleanly.
 */
export class ApprovalRequiredError extends Error {
  readonly approvalRequest: ApprovalRequest;

  constructor(approvalRequest: ApprovalRequest, message?: string) {
    super(
      message ??
        `Approval required (${approvalRequest.actionKind}) [id=${approvalRequest.id}]`,
    );
    this.name = 'ApprovalRequiredError';
    this.approvalRequest = approvalRequest;
  }
}

/**
 * Thrown when PolicyGate deterministically denies a tool invocation.
 */
export class PolicyDeniedError extends Error {
  readonly decision: PolicyDecision;

  constructor(decision: PolicyDecision, message?: string) {
    super(message ?? `Policy denied: ${decision.reason}`);
    this.name = 'PolicyDeniedError';
    this.decision = decision;
  }
}

export interface EnforcePolicyDecisionParams {
  decision: PolicyDecision;
  approvalRepo: ApprovalRepo;
  taskRunId: string;
  subtaskId?: string | null;
  agentId: string;
  payload: ApprovalPayload;
  defaultActionKind?: ApprovalActionKind;
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
}

/**
 * Enforces a PolicyGate decision before executing any tool side effect.
 * Throws PolicyDeniedError on DENY, or persists an ApprovalRequest and throws
 * ApprovalRequiredError on REQUIRE_APPROVAL.
 */
export async function enforcePolicyDecision(
  params: EnforcePolicyDecisionParams,
): Promise<void> {
  const { decision } = params;

  if (decision.verdict === 'DENY') {
    throw new PolicyDeniedError(decision);
  }

  if (decision.verdict === 'REQUIRE_APPROVAL') {
    const approval = params.approvalRepo.create({
      taskRunId: params.taskRunId,
      subtaskId: params.subtaskId ?? null,
      agentId: params.agentId,
      actionKind: decision.actionKind ?? params.defaultActionKind ?? 'destructive_cmd',
      payload: params.payload,
      status: 'PENDING',
    });

    if (params.onApprovalCreated) {
      await params.onApprovalCreated(approval);
    }

    throw new ApprovalRequiredError(approval, decision.reason);
  }
}

/**
 * Filters a tool record against an optional allow-list (e.g. `agent.builtinTools`).
 */
export function filterToolsByAllowList<T extends Record<string, unknown>>(
  tools: T,
  allowedTools?: readonly string[],
): Partial<T> {
  if (!allowedTools) {
    return { ...tools };
  }
  const allowSet = new Set(allowedTools);
  const filtered: Partial<T> = {};
  for (const [name, entry] of Object.entries(tools)) {
    if (allowSet.has(name)) {
      (filtered as Record<string, unknown>)[name] = entry;
    }
  }
  return filtered;
}
