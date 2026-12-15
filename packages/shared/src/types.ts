/** Allowed operational roles for an AI office employee. */
export const ROLE_KINDS = ['router', 'manager', 'specialist'] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

/** Supported LLM provider identifiers routed by LlmGateway. */
export const LLM_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'ollama',
  'cli_agent',
] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

/** Local-only LLM provider identifiers that require no external cloud API keys. */
export const LOCAL_LLM_PROVIDERS = ['ollama', 'cli_agent'] as const;
export type LocalLlmProvider = (typeof LOCAL_LLM_PROVIDERS)[number];

/** Returns true when a provider executes locally (Ollama or local CLI agent). */
export function isLocalProvider(provider: LlmProvider): provider is LocalLlmProvider {
  return provider === 'ollama' || provider === 'cli_agent';
}

/** Supported local CLI agent backends invoked via CliAgentRunner. */
export const CLI_AGENT_BACKENDS = ['agy', 'gemini', 'claude', 'codex', 'custom'] as const;
export type CliAgentBackend = (typeof CLI_AGENT_BACKENDS)[number];

/** Execution modes controlling how a local CLI agent participates in tasks. */
export const CLI_EXECUTION_MODES = ['hybrid', 'autonomous_subprocess'] as const;
export type CliExecutionMode = (typeof CLI_EXECUTION_MODES)[number];

/** Reasoning effort presets forwarded to supported local CLI agent backends. */
export const CLI_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type CliEffortLevel = (typeof CLI_EFFORT_LEVELS)[number];

/** Lifecycle states for an orchestrated TaskRun. */
export const TASK_STATUSES = [
  'QUEUED',
  'ROUTING',
  'PLANNING',
  'RUNNING',
  'DISCUSSING',
  'BLOCKED_ON_USER',
  'CIRCUIT_BROKEN',
  'APPROVAL_REQUIRED',
  'COMPLETED',
  'FAILED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Execution states for individual nodes in the task DAG. */
export const SUBTASK_STATUSES = [
  'PENDING',
  'READY',
  'RUNNING',
  'COMPLETED',
  'BLOCKED',
  'FAILED',
] as const;
export type SubtaskStatus = (typeof SUBTASK_STATUSES)[number];

/** Visibility channels separating user-facing chat from internal collaboration. */
export const MESSAGE_VISIBILITIES = ['main_chat', 'internal_discussion', 'tool_trace'] as const;
export type MessageVisibility = (typeof MESSAGE_VISIBILITIES)[number];

/** Originator category for persisted thread messages. */
export const MESSAGE_SENDER_TYPES = ['user', 'agent', 'system'] as const;
export type MessageSenderType = (typeof MESSAGE_SENDER_TYPES)[number];

/** Transport protocols supported by McpHub client connections. */
export const MCP_TRANSPORTS = ['stdio', 'sse', 'streamable_http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Security classification assigned per MCP tool name. */
export const MCP_TOOL_POLICIES = ['read_only', 'external_approval'] as const;
export type McpToolPolicy = (typeof MCP_TOOL_POLICIES)[number];

/** Action categories that require explicit user approval in PolicyGate. */
export const APPROVAL_ACTION_KINDS = [
  'git_push',
  'git_merge',
  'deploy',
  'external_mcp',
  'env_access',
  'destructive_cmd',
] as const;
export type ApprovalActionKind = (typeof APPROVAL_ACTION_KINDS)[number];

/** Resolution states for queued PolicyGate approval requests. */
export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Deterministic verdict returned by PolicyGate before executing any tool call. */
export const POLICY_DECISION_VERDICTS = ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] as const;
export type PolicyDecisionVerdict = (typeof POLICY_DECISION_VERDICTS)[number];

/** Toggle mode for task and project circuit breakers. */
export const CIRCUIT_BREAKER_MODES = ['enabled', 'disabled'] as const;
export type CircuitBreakerMode = (typeof CIRCUIT_BREAKER_MODES)[number];

/** Origin types for long-term hybrid memory chunks. */
export const MEMORY_SOURCE_TYPES = [
  'decision',
  'task_summary',
  'architecture_note',
  'user_pref',
] as const;
export type MemorySourceType = (typeof MEMORY_SOURCE_TYPES)[number];

/** Execution status values emitted for live tool trace events. */
export const TOOL_TRACE_STATUSES = [
  'started',
  'completed',
  'failed',
  'approval_required',
  'denied',
] as const;
export type ToolTraceStatus = (typeof TOOL_TRACE_STATUSES)[number];

/** Default branches protected against direct agent writes and unapproved merges. */
export const DEFAULT_PROTECTED_BRANCHES: readonly string[] = ['main', 'master', 'develop'];

/** Guardrail thresholds controlling autonomous task execution and loop detection. */
export interface CircuitBreakerConfig {
  mode: CircuitBreakerMode;
  maxBudgetUsd: number;
  maxTurns: number;
  maxDiscussionRounds: number;
  maxIdenticalFailures: number;
}

/** Default circuit breaker configuration applied to new projects and tasks. */
export const DEFAULT_CIRCUIT_BREAKER_CONFIG: Readonly<CircuitBreakerConfig> = {
  mode: 'enabled',
  maxBudgetUsd: 2.0,
  maxTurns: 40,
  maxDiscussionRounds: 6,
  maxIdenticalFailures: 3,
};

/** Registered local Git workspace/project configuration. */
export interface ProjectConfig {
  id: string;
  name: string;
  rootPath: string;
  protectedBranches: string[];
  projectDigest: string;
  digestCommitSha: string | null;
  defaultCbConfig: CircuitBreakerConfig;
  telegramChatId: string | null;
  createdAt: number;
}

/** Configuration for an AgentProfile backed by a local CLI agent executable. */
export interface CliAgentConfig {
  backend: CliAgentBackend;
  executionMode: CliExecutionMode;
  command?: string;
  extraArgs: string[];
  reuseSession: boolean;
  subModel?: string;
  effort?: CliEffortLevel;
}

/** Host availability and capability probe result for a local CLI agent backend. */
export interface CliBackendStatus {
  backend: CliAgentBackend;
  installed: boolean;
  executablePath: string | null;
  supportsResume: boolean;
  supportsJsonOutput: boolean;
}

/** Configurable AI employee definition supporting runtime model/role hot-swapping. */
export interface AgentProfile {
  id: string;
  projectId: string | null;
  slug: string;
  name: string;
  roleKind: RoleKind;
  systemPrompt: string;
  provider: LlmProvider;
  model: string;
  temperature: number;
  maxContextTokens: number;
  builtinTools: string[];
  mcpServerIds: string[];
  isActive: boolean;
  cliConfig?: CliAgentConfig | null;
}

/** Configured external MCP server and per-tool security policies. */
export interface McpServerConfig {
  id: string;
  projectId: string | null;
  name: string;
  transport: McpTransport;
  commandOrUrl: string;
  args: string[];
  envKeys: string[];
  toolPolicies: Record<string, McpToolPolicy>;
  enabled: boolean;
}

/** Conversation thread scoped to a single project with rolling summary metadata. */
export interface ThreadRecord {
  id: string;
  projectId: string;
  title: string;
  rollingSummary: string;
  summarizedUpToMsgId: string | null;
  createdAt: number;
}

/** Structured working state persisted alongside an active TaskRun. */
export interface TaskWorkingState {
  goal?: string;
  decisions?: string[];
  changedFiles?: string[];
  lastTestStatus?: string;
  openBlockers?: string[];
  [key: string]: unknown;
}

/** Autonomous task execution unit running on an isolated local task branch. */
export interface TaskRun {
  id: string;
  projectId: string;
  threadId: string;
  goal: string;
  status: TaskStatus;
  taskBranch: string;
  baseBranch: string;
  workingState: TaskWorkingState;
  cbConfig: CircuitBreakerConfig;
  spentUsd: number;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
}

/** Single node within a TaskRun dependency graph assigned to one specialist agent. */
export interface SubtaskNode {
  id: string;
  taskRunId: string;
  assignedAgentId: string;
  title: string;
  acceptanceCriteria: string;
  dependsOnIds: string[];
  status: SubtaskStatus;
  worktreePath: string | null;
  lastErrorHash: string | null;
  identicalFailureCount: number;
  resultSummary: string | null;
}

/** Persisted message belonging to a thread across main chat, discussion, or trace channels. */
export interface MessageRecord {
  id: string;
  threadId: string;
  taskRunId: string | null;
  subtaskId: string | null;
  senderType: MessageSenderType;
  senderAgentId: string | null;
  visibility: MessageVisibility;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: number;
}

/** Indexed memory snippet stored for FTS5 and vector cosine RRF retrieval. */
export interface MemoryChunk {
  id: string;
  projectId: string;
  sourceType: MemorySourceType;
  sourceRefId: string | null;
  content: string;
  createdAt: number;
}

/** Contextual payload attached to a PolicyGate approval request. */
export interface ApprovalPayload {
  command?: string;
  targetBranch?: string;
  sourceBranch?: string;
  diffSummary?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  reason?: string;
  [key: string]: unknown;
}

/** Queued user approval request generated when PolicyGate intercepts an external side effect. */
export interface ApprovalRequest {
  id: string;
  taskRunId: string;
  subtaskId: string | null;
  agentId: string;
  actionKind: ApprovalActionKind;
  payload: ApprovalPayload;
  status: ApprovalStatus;
  reviewerNote: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

/** Accounting record capturing per-call LLM token usage, cache hits, cost, and latency. */
export interface TokenLedgerEntry {
  id: string;
  projectId: string;
  taskRunId: string | null;
  agentId: string;
  provider: LlmProvider;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  createdAt: number;
}

/** Deterministic PolicyGate evaluation outcome for a tool or shell invocation. */
export interface PolicyDecision {
  verdict: PolicyDecisionVerdict;
  reason: string;
  actionKind?: ApprovalActionKind;
  matchedRule?: string;
  subcommands?: string[];
}

/** Metadata describing an installed model discovered from a local Ollama server. */
export interface OllamaModelInfo {
  name: string;
  size?: number;
  parameterSize?: string;
  quantizationLevel?: string;
  modifiedAt?: string;
}

/** Result returned by local Ollama model discovery (`/api/tags`). */
export interface OllamaDiscoveryResult {
  available: boolean;
  baseUrl: string;
  models: OllamaModelInfo[];
  error?: string;
}
