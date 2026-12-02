import { z } from 'zod';
import {
  AgentProfileSchema,
  ApprovalRequestSchema,
  MessageRecordSchema,
  nonEmptyIdSchema,
  nonEmptyTrimmedSchema,
  nonNegativeIntSchema,
  SubtaskNodeSchema,
  TaskRunSchema,
  TokenLedgerEntrySchema,
  ToolTraceStatusSchema,
} from './schemas.js';

/** Streams an incremental token chunk produced by an agent turn. */
export const WsTokenDeltaEventSchema = z.object({
  type: z.literal('token_delta'),
  projectId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.optional(),
  subtaskId: nonEmptyIdSchema.optional(),
  agentId: nonEmptyIdSchema,
  delta: z.string(),
});
export type WsTokenDeltaEvent = z.infer<typeof WsTokenDeltaEventSchema>;

/** Broadcasts a newly persisted main-chat or system message. */
export const WsMessageCreatedEventSchema = z.object({
  type: z.literal('message_created'),
  projectId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  message: MessageRecordSchema,
});
export type WsMessageCreatedEvent = z.infer<typeof WsMessageCreatedEventSchema>;

/** Broadcasts an inter-agent internal discussion message tied to a TaskRun. */
export const WsDiscussionMessageEventSchema = z.object({
  type: z.literal('discussion_message'),
  projectId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema,
  message: MessageRecordSchema,
});
export type WsDiscussionMessageEvent = z.infer<typeof WsDiscussionMessageEventSchema>;

/** Broadcasts tool invocation lifecycle updates for collapsible trace cards. */
export const WsToolTraceEventSchema = z.object({
  type: z.literal('tool_trace'),
  projectId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.optional(),
  subtaskId: nonEmptyIdSchema.optional(),
  agentId: nonEmptyIdSchema,
  toolName: nonEmptyTrimmedSchema,
  status: ToolTraceStatusSchema,
  summary: z.string(),
  createdAt: nonNegativeIntSchema,
});
export type WsToolTraceEvent = z.infer<typeof WsToolTraceEventSchema>;

/** Broadcasts TaskRun status, working state, or circuit breaker updates. */
export const WsTaskStateChangedEventSchema = z.object({
  type: z.literal('task_state_changed'),
  projectId: nonEmptyIdSchema,
  taskRun: TaskRunSchema,
});
export type WsTaskStateChangedEvent = z.infer<typeof WsTaskStateChangedEventSchema>;

/** Broadcasts SubtaskNode state transitions inside the task DAG. */
export const WsSubtaskUpdatedEventSchema = z.object({
  type: z.literal('subtask_updated'),
  projectId: nonEmptyIdSchema,
  subtask: SubtaskNodeSchema,
});
export type WsSubtaskUpdatedEvent = z.infer<typeof WsSubtaskUpdatedEventSchema>;

/** Broadcasts a new PolicyGate approval request awaiting user decision. */
export const WsApprovalCreatedEventSchema = z.object({
  type: z.literal('approval_created'),
  projectId: nonEmptyIdSchema,
  approval: ApprovalRequestSchema,
});
export type WsApprovalCreatedEvent = z.infer<typeof WsApprovalCreatedEventSchema>;

/** Broadcasts resolution of a previously pending approval request. */
export const WsApprovalResolvedEventSchema = z.object({
  type: z.literal('approval_resolved'),
  projectId: nonEmptyIdSchema,
  approval: ApprovalRequestSchema,
});
export type WsApprovalResolvedEvent = z.infer<typeof WsApprovalResolvedEventSchema>;

/** Broadcasts updated token ledger accounting after an LLM call completes. */
export const WsCostUpdatedEventSchema = z.object({
  type: z.literal('cost_updated'),
  projectId: nonEmptyIdSchema,
  taskRunId: nonEmptyIdSchema.optional(),
  entry: TokenLedgerEntrySchema,
  totalTaskUsd: z.number().nonnegative().optional(),
});
export type WsCostUpdatedEvent = z.infer<typeof WsCostUpdatedEventSchema>;

/** Broadcasts live AgentProfile changes (model, role, prompt, or tool hot-swap). */
export const WsAgentUpdatedEventSchema = z.object({
  type: z.literal('agent_updated'),
  projectId: nonEmptyIdSchema,
  agent: AgentProfileSchema,
});
export type WsAgentUpdatedEvent = z.infer<typeof WsAgentUpdatedEventSchema>;

/** Discriminated union of all server-to-client WebSocket events. */
export const WsServerEventSchema = z.discriminatedUnion('type', [
  WsTokenDeltaEventSchema,
  WsMessageCreatedEventSchema,
  WsDiscussionMessageEventSchema,
  WsToolTraceEventSchema,
  WsTaskStateChangedEventSchema,
  WsSubtaskUpdatedEventSchema,
  WsApprovalCreatedEventSchema,
  WsApprovalResolvedEventSchema,
  WsCostUpdatedEventSchema,
  WsAgentUpdatedEventSchema,
]);
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;

/** Subscribes a WebSocket client to live events for a specific project. */
export const WsSubscribeProjectCommandSchema = z.object({
  type: z.literal('subscribe_project'),
  projectId: nonEmptyIdSchema,
});
export type WsSubscribeProjectCommand = z.infer<typeof WsSubscribeProjectCommandSchema>;

/** Unsubscribes a WebSocket client from a project's live event stream. */
export const WsUnsubscribeProjectCommandSchema = z.object({
  type: z.literal('unsubscribe_project'),
  projectId: nonEmptyIdSchema,
});
export type WsUnsubscribeProjectCommand = z.infer<typeof WsUnsubscribeProjectCommandSchema>;

/** Heartbeat command sent by WebSocket clients. */
export const WsPingCommandSchema = z.object({
  type: z.literal('ping'),
  timestamp: nonNegativeIntSchema.optional(),
});
export type WsPingCommand = z.infer<typeof WsPingCommandSchema>;

/** Discriminated union of all client-to-server WebSocket commands. */
export const WsClientCommandSchema = z.discriminatedUnion('type', [
  WsSubscribeProjectCommandSchema,
  WsUnsubscribeProjectCommandSchema,
  WsPingCommandSchema,
]);
export type WsClientCommand = z.infer<typeof WsClientCommandSchema>;
