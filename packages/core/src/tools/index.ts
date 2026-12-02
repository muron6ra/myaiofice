import type {
  AgentProfile,
  ApprovalRequest,
  ProjectConfig,
} from '@myaioffice/shared';
import type { ToolSet } from 'ai';
import type { ApprovalRepo } from '../db/index.js';
import type { McpHub } from '../mcp/mcp-hub.js';
import { PolicyGate, SecretRedactor } from '../security/index.js';
import { createBuiltinFsTools } from './builtin-fs.js';
import {
  createBuiltinOfficeCommTools,
  type OfficeCommCallbacks,
} from './builtin-office-comm.js';
import { createBuiltinShellTools } from './builtin-shell.js';

export {
  ApprovalRequiredError,
  PolicyDeniedError,
  enforcePolicyDecision,
  filterToolsByAllowList,
  type EnforcePolicyDecisionParams,
} from './errors.js';
export {
  createBuiltinFsTools,
  type BuiltinFsToolsOptions,
} from './builtin-fs.js';
export {
  createBuiltinShellTools,
  type BuiltinShellToolsOptions,
  type RunCommandResult,
} from './builtin-shell.js';
export {
  createBuiltinOfficeCommTools,
  type AskAgentInput,
  type BuiltinOfficeCommOptions,
  type CompleteSubtaskInput,
  type OfficeCommCallbacks,
  type ProposePlanUpdateInput,
  type ProposedSubtaskDraft,
  type ReportBlockerInput,
  type RequestExternalActionInput,
} from './builtin-office-comm.js';

export interface AssembleAgentToolSetParams {
  agent: AgentProfile;
  project: ProjectConfig;
  taskRunId: string;
  subtaskId?: string | null;
  worktreePath: string;
  currentBranch?: string;
  dbPath?: string;
  policyGate?: PolicyGate;
  approvalRepo: ApprovalRepo;
  secretRedactor?: SecretRedactor;
  mcpHub?: McpHub;
  commCallbacks?: OfficeCommCallbacks;
  shellTimeoutMs?: number;
  shellMaxOutputChars?: number;
  strictMcpPolicies?: boolean;
  approvedPaths?: readonly string[];
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
}

/**
 * Combines `agent.builtinTools`-filtered filesystem, shell, and office communication
 * tools with project/agent-scoped MCP tools into a single `ai`-compatible ToolSet.
 */
export async function assembleAgentToolSet(
  params: AssembleAgentToolSetParams,
): Promise<ToolSet> {
  const policyGate = params.policyGate ?? new PolicyGate({ dbPath: params.dbPath });
  const secretRedactor = params.secretRedactor ?? new SecretRedactor();
  const allowedTools = params.agent.builtinTools;

  const fsTools = createBuiltinFsTools({
    worktreePath: params.worktreePath,
    protectedBranches: params.project.protectedBranches,
    policyGate,
    approvalRepo: params.approvalRepo,
    taskRunId: params.taskRunId,
    subtaskId: params.subtaskId,
    agentId: params.agent.id,
    dbPath: params.dbPath,
    secretRedactor,
    allowedTools,
    approvedPaths: params.approvedPaths,
    onApprovalCreated: params.onApprovalCreated,
  });

  const shellTools = createBuiltinShellTools({
    worktreePath: params.worktreePath,
    currentBranch: params.currentBranch,
    protectedBranches: params.project.protectedBranches,
    policyGate,
    approvalRepo: params.approvalRepo,
    taskRunId: params.taskRunId,
    subtaskId: params.subtaskId,
    agentId: params.agent.id,
    dbPath: params.dbPath,
    secretRedactor,
    allowedTools,
    defaultTimeoutMs: params.shellTimeoutMs,
    maxOutputChars: params.shellMaxOutputChars,
    onApprovalCreated: params.onApprovalCreated,
  });

  const commTools = createBuiltinOfficeCommTools(params.commCallbacks ?? {}, {
    allowedTools,
    approvalRepo: params.approvalRepo,
    taskRunId: params.taskRunId,
    subtaskId: params.subtaskId,
    agentId: params.agent.id,
    policyGate,
    worktreePath: params.worktreePath,
    currentBranch: params.currentBranch,
    protectedBranches: params.project.protectedBranches,
    dbPath: params.dbPath,
    onApprovalCreated: params.onApprovalCreated,
  });

  const mcpTools: ToolSet = params.mcpHub
    ? await params.mcpHub.getToolsForAgent({
        agent: params.agent,
        project: params.project,
        taskRunId: params.taskRunId,
        subtaskId: params.subtaskId,
        worktreePath: params.worktreePath,
        approvalRepo: params.approvalRepo,
        policyGate,
        strictToolPolicies: params.strictMcpPolicies,
        onApprovalCreated: params.onApprovalCreated,
      })
    : {};

  return {
    ...fsTools,
    ...shellTools,
    ...commTools,
    ...mcpTools,
  };
}
