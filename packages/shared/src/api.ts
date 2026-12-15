import { z } from 'zod';
import {
  agentSlugSchema,
  agentTemperatureSchema,
  CircuitBreakerConfigPartialSchema,
  CircuitBreakerConfigSchema,
  CircuitBreakerModeSchema,
  CliAgentConfigSchema,
  LlmProviderSchema,
  maxContextTokensSchema,
  McpToolPolicySchema,
  McpTransportSchema,
  MessageRecordSchema,
  nonEmptyIdSchema,
  nonEmptyTrimmedSchema,
  nonNegativeIntSchema,
  RoleKindSchema,
  TaskRunSchema,
} from './schemas.js';
import { DEFAULT_PROTECTED_BRANCHES } from './types.js';

/** Input schema for registering a new local project workspace. */
export const CreateProjectInputSchema = z.object({
  name: nonEmptyTrimmedSchema,
  rootPath: nonEmptyTrimmedSchema,
  protectedBranches: z.array(nonEmptyTrimmedSchema).optional().default([...DEFAULT_PROTECTED_BRANCHES]),
  defaultCbConfig: CircuitBreakerConfigPartialSchema.optional(),
  telegramChatId: z.string().trim().min(1).nullable().optional().default(null),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

/** Partial update schema for project configuration and default circuit breaker settings. */
export const UpdateProjectInputSchema = z.object({
  name: nonEmptyTrimmedSchema.optional(),
  protectedBranches: z.array(nonEmptyTrimmedSchema).optional(),
  defaultCbConfig: CircuitBreakerConfigPartialSchema.optional(),
  telegramChatId: z.string().trim().min(1).nullable().optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

const agentMutableFields = {
  slug: agentSlugSchema,
  name: nonEmptyTrimmedSchema,
  roleKind: RoleKindSchema,
  systemPrompt: z.string(),
  provider: LlmProviderSchema,
  model: nonEmptyTrimmedSchema,
  temperature: agentTemperatureSchema,
  maxContextTokens: maxContextTokensSchema,
  builtinTools: z.array(nonEmptyIdSchema),
  mcpServerIds: z.array(nonEmptyIdSchema),
  isActive: z.boolean(),
  cliConfig: CliAgentConfigSchema.nullable(),
};

/** Input schema for creating an AI office agent profile. */
export const CreateAgentInputSchema = z.object({
  projectId: nonEmptyIdSchema.nullable().optional().default(null),
  slug: agentMutableFields.slug,
  name: agentMutableFields.name,
  roleKind: agentMutableFields.roleKind,
  systemPrompt: agentMutableFields.systemPrompt,
  provider: agentMutableFields.provider,
  model: agentMutableFields.model,
  temperature: agentMutableFields.temperature.default(0.2),
  maxContextTokens: agentMutableFields.maxContextTokens.default(16000),
  builtinTools: agentMutableFields.builtinTools.default([]),
  mcpServerIds: agentMutableFields.mcpServerIds.default([]),
  isActive: agentMutableFields.isActive.default(true),
  cliConfig: agentMutableFields.cliConfig.optional(),
});
export type CreateAgentInput = z.infer<typeof CreateAgentInputSchema>;

/** Partial hot-swap schema supporting live model, role, prompt, and tool updates without default injection. */
export const UpdateAgentInputSchema = z.object(agentMutableFields).partial();
export type UpdateAgentInput = z.infer<typeof UpdateAgentInputSchema>;

const mcpServerMutableFields = {
  name: nonEmptyTrimmedSchema,
  transport: McpTransportSchema,
  commandOrUrl: nonEmptyTrimmedSchema,
  args: z.array(z.string()),
  envKeys: z.array(nonEmptyIdSchema),
  toolPolicies: z.record(z.string(), McpToolPolicySchema),
  enabled: z.boolean(),
};

/** Input schema for registering an MCP server connection. */
export const CreateMcpServerInputSchema = z.object({
  projectId: nonEmptyIdSchema.nullable().optional().default(null),
  name: mcpServerMutableFields.name,
  transport: mcpServerMutableFields.transport,
  commandOrUrl: mcpServerMutableFields.commandOrUrl,
  args: mcpServerMutableFields.args.default([]),
  envKeys: mcpServerMutableFields.envKeys.default([]),
  toolPolicies: mcpServerMutableFields.toolPolicies.default({}),
  enabled: mcpServerMutableFields.enabled.default(true),
});
export type CreateMcpServerInput = z.infer<typeof CreateMcpServerInputSchema>;

/** Partial update schema for toggling or reconfiguring an MCP server without default injection. */
export const UpdateMcpServerInputSchema = z.object(mcpServerMutableFields).partial();
export type UpdateMcpServerInput = z.infer<typeof UpdateMcpServerInputSchema>;

/** Input schema for creating a project chat thread. */
export const CreateThreadInputSchema = z.object({
  projectId: nonEmptyIdSchema,
  title: nonEmptyTrimmedSchema,
});
export type CreateThreadInput = z.infer<typeof CreateThreadInputSchema>;

/** Input schema for posting a user message to the unified chat thread. */
export const PostMessageInputSchema = z.object({
  content: nonEmptyTrimmedSchema,
  targetAgentSlug: agentSlugSchema.optional(),
  circuitBreakerMode: CircuitBreakerModeSchema.optional(),
  localOnly: z.boolean().optional(),
});
export type PostMessageInput = z.infer<typeof PostMessageInputSchema>;

/** Response payload returned after accepting a user message. */
export const PostMessageResponseSchema = z.object({
  message: MessageRecordSchema,
  taskRun: TaskRunSchema.nullable(),
});
export type PostMessageResponseDto = z.infer<typeof PostMessageResponseSchema>;

/** Partial update schema for toggling or adjusting a task's circuit breaker configuration. */
export const UpdateTaskCircuitBreakerInputSchema = CircuitBreakerConfigSchema.partial();
export type UpdateTaskCircuitBreakerInput = z.infer<typeof UpdateTaskCircuitBreakerInputSchema>;

/** File-level status values in a task branch diff summary. */
export const TASK_DIFF_FILE_STATUSES = ['added', 'modified', 'deleted', 'renamed'] as const;
export type TaskDiffFileStatus = (typeof TASK_DIFF_FILE_STATUSES)[number];

/** Per-file change summary for a task branch diff. */
export const TaskDiffFileSchema = z.object({
  path: nonEmptyTrimmedSchema,
  additions: nonNegativeIntSchema,
  deletions: nonNegativeIntSchema,
  status: z.enum(TASK_DIFF_FILE_STATUSES),
});
export type TaskDiffFileDto = z.infer<typeof TaskDiffFileSchema>;

/** Git diff response payload comparing a task branch against its base branch. */
export const TaskDiffResponseSchema = z.object({
  taskRunId: nonEmptyIdSchema,
  taskBranch: nonEmptyTrimmedSchema,
  baseBranch: nonEmptyTrimmedSchema,
  diff: z.string(),
  files: z.array(TaskDiffFileSchema),
});
export type TaskDiffResponseDto = z.infer<typeof TaskDiffResponseSchema>;

/** Input schema for approving or rejecting a queued PolicyGate approval request. */
export const ResolveApprovalInputSchema = z.object({
  approved: z.boolean(),
  reviewerNote: z.string().optional(),
});
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInputSchema>;

/** Per-agent aggregated token and cost metrics. */
export const AgentTokenMetricsSchema = z.object({
  agentId: nonEmptyIdSchema,
  agentSlug: agentSlugSchema.optional(),
  agentName: nonEmptyTrimmedSchema.optional(),
  inputTokens: nonNegativeIntSchema,
  cachedInputTokens: nonNegativeIntSchema,
  outputTokens: nonNegativeIntSchema,
  costUsd: z.number().nonnegative(),
  callCount: nonNegativeIntSchema,
});
export type AgentTokenMetricsDto = z.infer<typeof AgentTokenMetricsSchema>;

/** Aggregated token, prompt-cache, and cost metrics summary DTO. */
export const TokenMetricsSummarySchema = z.object({
  projectId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.nullable(),
  totalInputTokens: nonNegativeIntSchema,
  totalCachedInputTokens: nonNegativeIntSchema,
  totalOutputTokens: nonNegativeIntSchema,
  totalCostUsd: z.number().nonnegative(),
  cacheHitRatio: z.number().min(0).max(1),
  callCount: nonNegativeIntSchema,
  byAgent: z.array(AgentTokenMetricsSchema),
});
export type TokenMetricsSummaryDto = z.infer<typeof TokenMetricsSummarySchema>;

/** Redacted notification settings DTO exposed over REST (never reveals raw bot token). */
export const NotificationSettingsSchema = z.object({
  telegramBotTokenConfigured: z.boolean(),
  telegramChatId: z.string().trim().min(1).nullable(),
  webhookUrl: z.string().url().nullable(),
  desktopNotificationsEnabled: z.boolean(),
});
export type NotificationSettingsDto = z.infer<typeof NotificationSettingsSchema>;

/** Partial update schema for configuring desktop, Telegram, and webhook notifications. */
export const UpdateNotificationSettingsInputSchema = z.object({
  telegramBotToken: z.string().trim().min(1).nullable().optional(),
  telegramChatId: z.string().trim().min(1).nullable().optional(),
  webhookUrl: z.string().url().nullable().optional(),
  desktopNotificationsEnabled: z.boolean().optional(),
});
export type UpdateNotificationSettingsInput = z.infer<typeof UpdateNotificationSettingsInputSchema>;
