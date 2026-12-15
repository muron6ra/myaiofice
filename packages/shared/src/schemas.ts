import { z } from 'zod';
import {
  APPROVAL_ACTION_KINDS,
  APPROVAL_STATUSES,
  CIRCUIT_BREAKER_MODES,
  CLI_AGENT_BACKENDS,
  CLI_EFFORT_LEVELS,
  CLI_EXECUTION_MODES,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_PROTECTED_BRANCHES,
  LLM_PROVIDERS,
  LOCAL_LLM_PROVIDERS,
  MCP_TOOL_POLICIES,
  MCP_TRANSPORTS,
  MEMORY_SOURCE_TYPES,
  MESSAGE_SENDER_TYPES,
  MESSAGE_VISIBILITIES,
  POLICY_DECISION_VERDICTS,
  ROLE_KINDS,
  SUBTASK_STATUSES,
  TASK_STATUSES,
  TOOL_TRACE_STATUSES,
  type AgentProfile,
  type ApprovalRequest,
  type CircuitBreakerConfig,
  type CliAgentConfig,
  type CliBackendStatus,
  type McpServerConfig,
  type MemoryChunk,
  type MessageRecord,
  type OllamaDiscoveryResult,
  type OllamaModelInfo,
  type PolicyDecision,
  type ProjectConfig,
  type SubtaskNode,
  type TaskRun,
  type ThreadRecord,
  type TokenLedgerEntry,
} from './types.js';

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/** Reusable field validators shared across domain and API input schemas. */
export const nonEmptyIdSchema = z.string().min(1);
export const nonEmptyTrimmedSchema = z.string().trim().min(1);
export const nonNegativeIntSchema = z.number().int().nonnegative();
export const agentSlugSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^@?[a-z0-9][a-z0-9_-]*$/i, 'Slug must start with alphanumeric (optional @) and contain only [a-z0-9_-]');
export const agentTemperatureSchema = z.number().min(0).max(2);
export const maxContextTokensSchema = z.number().int().positive();

export const RoleKindSchema = z.enum(ROLE_KINDS);
export const LlmProviderSchema = z.enum(LLM_PROVIDERS);
export const LocalLlmProviderSchema = z.enum(LOCAL_LLM_PROVIDERS);
export const CliAgentBackendSchema = z.enum(CLI_AGENT_BACKENDS);
export const CliExecutionModeSchema = z.enum(CLI_EXECUTION_MODES);
export const CliEffortLevelSchema = z.enum(CLI_EFFORT_LEVELS);
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export const SubtaskStatusSchema = z.enum(SUBTASK_STATUSES);
export const MessageVisibilitySchema = z.enum(MESSAGE_VISIBILITIES);
export const MessageSenderTypeSchema = z.enum(MESSAGE_SENDER_TYPES);
export const McpTransportSchema = z.enum(MCP_TRANSPORTS);
export const McpToolPolicySchema = z.enum(MCP_TOOL_POLICIES);
export const ApprovalActionKindSchema = z.enum(APPROVAL_ACTION_KINDS);
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);
export const PolicyDecisionVerdictSchema = z.enum(POLICY_DECISION_VERDICTS);
export const CircuitBreakerModeSchema = z.enum(CIRCUIT_BREAKER_MODES);
export const MemorySourceTypeSchema = z.enum(MEMORY_SOURCE_TYPES);
export const ToolTraceStatusSchema = z.enum(TOOL_TRACE_STATUSES);

const circuitBreakerFields = {
  mode: CircuitBreakerModeSchema,
  maxBudgetUsd: z.number().finite().positive(),
  maxTurns: z.number().int().positive(),
  maxDiscussionRounds: z.number().int().nonnegative(),
  maxIdenticalFailures: z.number().int().positive(),
};

/** Validates circuit breaker thresholds and applies default guardrails. */
export const CircuitBreakerConfigSchema = z.object({
  mode: circuitBreakerFields.mode.default(DEFAULT_CIRCUIT_BREAKER_CONFIG.mode),
  maxBudgetUsd: circuitBreakerFields.maxBudgetUsd.default(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxBudgetUsd),
  maxTurns: circuitBreakerFields.maxTurns.default(DEFAULT_CIRCUIT_BREAKER_CONFIG.maxTurns),
  maxDiscussionRounds: circuitBreakerFields.maxDiscussionRounds.default(
    DEFAULT_CIRCUIT_BREAKER_CONFIG.maxDiscussionRounds,
  ),
  maxIdenticalFailures: circuitBreakerFields.maxIdenticalFailures.default(
    DEFAULT_CIRCUIT_BREAKER_CONFIG.maxIdenticalFailures,
  ),
});

/** Validates partial circuit breaker updates without overwriting omitted limits. */
export const CircuitBreakerConfigPartialSchema = z.object(circuitBreakerFields).partial();

/** Validates persisted ProjectConfig rows. */
export const ProjectConfigSchema = z.object({
  id: nonEmptyIdSchema,
  name: nonEmptyTrimmedSchema,
  rootPath: nonEmptyTrimmedSchema,
  protectedBranches: z.array(nonEmptyTrimmedSchema).default([...DEFAULT_PROTECTED_BRANCHES]),
  projectDigest: z.string().default(''),
  digestCommitSha: z.string().min(1).nullable().default(null),
  defaultCbConfig: CircuitBreakerConfigSchema.default(() => ({ ...DEFAULT_CIRCUIT_BREAKER_CONFIG })),
  telegramChatId: z.string().min(1).nullable().default(null),
  createdAt: nonNegativeIntSchema,
});

/** Validates configuration for local CLI-backed agents and applies defaults. */
export const CliAgentConfigSchema = z.object({
  backend: CliAgentBackendSchema,
  executionMode: CliExecutionModeSchema.default('hybrid'),
  command: nonEmptyTrimmedSchema.optional(),
  extraArgs: z.array(z.string()).default(() => []),
  reuseSession: z.boolean().default(true),
  subModel: nonEmptyTrimmedSchema.optional(),
  effort: CliEffortLevelSchema.optional(),
});

/** Validates local CLI backend installation and capability status payloads. */
export const CliBackendStatusSchema = z.object({
  backend: CliAgentBackendSchema,
  installed: z.boolean(),
  executablePath: z.string().min(1).nullable(),
  supportsResume: z.boolean(),
  supportsJsonOutput: z.boolean(),
});

/** Validates AgentProfile definitions and normalizes default model parameters. */
export const AgentProfileSchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema.nullable().default(null),
  slug: agentSlugSchema,
  name: nonEmptyTrimmedSchema,
  roleKind: RoleKindSchema,
  systemPrompt: z.string(),
  provider: LlmProviderSchema,
  model: nonEmptyTrimmedSchema,
  temperature: agentTemperatureSchema.default(0.2),
  maxContextTokens: maxContextTokensSchema.default(16000),
  builtinTools: z.array(nonEmptyIdSchema).default([]),
  mcpServerIds: z.array(nonEmptyIdSchema).default([]),
  isActive: z.boolean().default(true),
  cliConfig: CliAgentConfigSchema.nullable().default(null) as z.ZodType<
    CliAgentConfig | null | undefined,
    z.ZodTypeDef,
    CliAgentConfig | null | undefined
  >,
});

/** Validates McpServerConfig definitions and tool-level approval policies. */
export const McpServerConfigSchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema.nullable().default(null),
  name: nonEmptyTrimmedSchema,
  transport: McpTransportSchema,
  commandOrUrl: nonEmptyTrimmedSchema,
  args: z.array(z.string()).default([]),
  envKeys: z.array(nonEmptyIdSchema).default([]),
  toolPolicies: z.record(z.string(), McpToolPolicySchema).default({}),
  enabled: z.boolean().default(true),
});

/** Validates ThreadRecord entities. */
export const ThreadRecordSchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema,
  title: nonEmptyTrimmedSchema,
  rollingSummary: z.string().default(''),
  summarizedUpToMsgId: nonEmptyIdSchema.nullable().default(null),
  createdAt: nonNegativeIntSchema,
});

/** Validates structured working memory state for an active task. */
export const TaskWorkingStateSchema = z
  .object({
    goal: z.string().optional(),
    decisions: z.array(z.string()).optional(),
    changedFiles: z.array(z.string()).optional(),
    lastTestStatus: z.string().optional(),
    openBlockers: z.array(z.string()).optional(),
  })
  .catchall(z.unknown());

/** Validates TaskRun entities across all lifecycle states. */
export const TaskRunSchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  goal: nonEmptyTrimmedSchema,
  status: TaskStatusSchema,
  taskBranch: nonEmptyTrimmedSchema,
  baseBranch: nonEmptyTrimmedSchema,
  workingState: TaskWorkingStateSchema.default({}),
  cbConfig: CircuitBreakerConfigSchema.default(() => ({ ...DEFAULT_CIRCUIT_BREAKER_CONFIG })),
  spentUsd: z.number().nonnegative().default(0),
  turnCount: nonNegativeIntSchema.default(0),
  createdAt: nonNegativeIntSchema,
  updatedAt: nonNegativeIntSchema,
});

/** Validates SubtaskNode DAG entries. */
export const SubtaskNodeSchema = z.object({
  id: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema,
  assignedAgentId: nonEmptyIdSchema,
  title: nonEmptyTrimmedSchema,
  acceptanceCriteria: z.string(),
  dependsOnIds: z.array(nonEmptyIdSchema).default([]),
  status: SubtaskStatusSchema,
  worktreePath: z.string().min(1).nullable().default(null),
  lastErrorHash: z.string().min(1).nullable().default(null),
  identicalFailureCount: nonNegativeIntSchema.default(0),
  resultSummary: z.string().nullable().default(null),
});

/** Validates MessageRecord entries across chat, internal discussion, and tool traces. */
export const MessageRecordSchema = z.object({
  id: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.nullable().default(null),
  subtaskId: nonEmptyIdSchema.nullable().default(null),
  senderType: MessageSenderTypeSchema,
  senderAgentId: nonEmptyIdSchema.nullable().default(null),
  visibility: MessageVisibilitySchema,
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: nonNegativeIntSchema,
});

/** Validates MemoryChunk records stored for hybrid FTS5 and cosine RRF retrieval. */
export const MemoryChunkSchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema,
  sourceType: MemorySourceTypeSchema,
  sourceRefId: nonEmptyIdSchema.nullable().default(null),
  content: nonEmptyTrimmedSchema,
  createdAt: nonNegativeIntSchema,
});

/** Validates ApprovalRequest payload metadata. */
export const ApprovalPayloadSchema = z
  .object({
    command: z.string().optional(),
    targetBranch: z.string().optional(),
    sourceBranch: z.string().optional(),
    diffSummary: z.string().optional(),
    toolName: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    reason: z.string().optional(),
  })
  .catchall(z.unknown());

/** Validates ApprovalRequest entities queued by PolicyGate. */
export const ApprovalRequestSchema = z.object({
  id: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema,
  subtaskId: nonEmptyIdSchema.nullable().default(null),
  agentId: nonEmptyIdSchema,
  actionKind: ApprovalActionKindSchema,
  payload: ApprovalPayloadSchema,
  status: ApprovalStatusSchema.default('PENDING'),
  reviewerNote: z.string().nullable().default(null),
  createdAt: nonNegativeIntSchema,
  resolvedAt: nonNegativeIntSchema.nullable().default(null),
});

/** Validates TokenLedgerEntry cost and cache accounting rows. */
export const TokenLedgerEntrySchema = z.object({
  id: nonEmptyIdSchema,
  projectId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.nullable().default(null),
  agentId: nonEmptyIdSchema,
  provider: LlmProviderSchema,
  model: nonEmptyTrimmedSchema,
  inputTokens: nonNegativeIntSchema,
  cachedInputTokens: nonNegativeIntSchema.default(0),
  outputTokens: nonNegativeIntSchema,
  costUsd: z.number().nonnegative(),
  latencyMs: nonNegativeIntSchema,
  createdAt: nonNegativeIntSchema,
});

/** Validates deterministic PolicyGate decisions. */
export const PolicyDecisionSchema = z.object({
  verdict: PolicyDecisionVerdictSchema,
  reason: nonEmptyTrimmedSchema,
  actionKind: ApprovalActionKindSchema.optional(),
  matchedRule: z.string().min(1).optional(),
  subcommands: z.array(z.string()).optional(),
});

/** Validates local Ollama model metadata entries. */
export const OllamaModelInfoSchema = z.object({
  name: nonEmptyTrimmedSchema,
  size: nonNegativeIntSchema.optional(),
  parameterSize: nonEmptyTrimmedSchema.optional(),
  quantizationLevel: nonEmptyTrimmedSchema.optional(),
  modifiedAt: nonEmptyTrimmedSchema.optional(),
});

/** Validates local Ollama discovery status payloads. */
export const OllamaDiscoveryResultSchema = z.object({
  available: z.boolean(),
  baseUrl: nonEmptyTrimmedSchema,
  models: z.array(OllamaModelInfoSchema),
  error: z.string().optional(),
});

// Compile-time checks ensuring Zod schema outputs stay locked to types.ts interfaces.
const _schemaTypeChecks: {
  cb: AssertExact<CircuitBreakerConfig, z.output<typeof CircuitBreakerConfigSchema>>;
  cliConfig: AssertExact<CliAgentConfig, z.output<typeof CliAgentConfigSchema>>;
  cliBackendStatus: AssertExact<CliBackendStatus, z.output<typeof CliBackendStatusSchema>>;
  project: AssertExact<ProjectConfig, z.output<typeof ProjectConfigSchema>>;
  agent: AssertExact<AgentProfile, z.output<typeof AgentProfileSchema>>;
  mcp: AssertExact<McpServerConfig, z.output<typeof McpServerConfigSchema>>;
  thread: AssertExact<ThreadRecord, z.output<typeof ThreadRecordSchema>>;
  taskRun: AssertExact<TaskRun, z.output<typeof TaskRunSchema>>;
  subtask: AssertExact<SubtaskNode, z.output<typeof SubtaskNodeSchema>>;
  message: AssertExact<MessageRecord, z.output<typeof MessageRecordSchema>>;
  memory: AssertExact<MemoryChunk, z.output<typeof MemoryChunkSchema>>;
  approval: AssertExact<ApprovalRequest, z.output<typeof ApprovalRequestSchema>>;
  ledger: AssertExact<TokenLedgerEntry, z.output<typeof TokenLedgerEntrySchema>>;
  policy: AssertExact<PolicyDecision, z.output<typeof PolicyDecisionSchema>>;
  ollamaModel: AssertExact<OllamaModelInfo, z.output<typeof OllamaModelInfoSchema>>;
  ollamaDiscovery: AssertExact<OllamaDiscoveryResult, z.output<typeof OllamaDiscoveryResultSchema>>;
} = {
  cb: true,
  cliConfig: true,
  cliBackendStatus: true,
  project: true,
  agent: true,
  mcp: true,
  thread: true,
  taskRun: true,
  subtask: true,
  message: true,
  memory: true,
  approval: true,
  ledger: true,
  policy: true,
  ollamaModel: true,
  ollamaDiscovery: true,
};
void _schemaTypeChecks;
