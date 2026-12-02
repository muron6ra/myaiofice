import type {
  AgentProfile,
  TaskWorkingState,
  TokenLedgerEntry,
  WsServerEvent,
} from '@myaioffice/shared';
import type { CoreMessage, CoreSystemMessage } from 'ai';
import type { AgentRepo, Repositories } from '../db/index.js';
import { estimateTokens } from '../memory/index.js';

export type OrchestratorEventHandler = (event: WsServerEvent) => void;

/** Safely invokes an orchestrator event callback without propagating listener failures. */
export function safeEmitEvent(
  emit: OrchestratorEventHandler | undefined,
  event: WsServerEvent,
): void {
  if (!emit) {
    return;
  }
  try {
    emit(event);
  } catch {
    // Isolate event bus listeners from orchestration control flow.
  }
}

/** Normalizes agent slugs (`@qa` or `qa`) for case-insensitive matching. */
export function normalizeAgentSlug(slug: string): string {
  return slug.trim().replace(/^@+/, '').toLowerCase();
}

/** Finds an agent matching a slug regardless of leading `@` or casing. */
export function findAgentBySlug(
  agents: readonly AgentProfile[],
  slug: string,
): AgentProfile | undefined {
  const target = normalizeAgentSlug(slug);
  if (!target) {
    return undefined;
  }
  return agents.find((a) => normalizeAgentSlug(a.slug) === target);
}

/** Finds an execution-eligible agent (excluding `roleKind === 'router'`) matching a slug. */
export function findExecutableAgentBySlug(
  agents: readonly AgentProfile[],
  slug: string,
): AgentProfile | undefined {
  const target = normalizeAgentSlug(slug);
  if (!target) {
    return undefined;
  }
  return agents.find((a) => a.roleKind !== 'router' && normalizeAgentSlug(a.slug) === target);
}

/** Picks the best coding-capable active specialist (never returning `roleKind === 'router'`). */
export function pickFallbackExecutionAgent(
  agents: readonly AgentProfile[],
  preferredAgentId?: string,
): AgentProfile | undefined {
  if (preferredAgentId) {
    const preferred = agents.find(
      (a) => a.id === preferredAgentId && a.isActive && a.roleKind !== 'router',
    );
    if (preferred) {
      return preferred;
    }
  }

  const specialists = agents.filter((a) => a.roleKind === 'specialist' && a.isActive);
  const nonQaCoding = specialists.find(
    (a) => normalizeAgentSlug(a.slug) !== 'qa' && a.builtinTools.includes('write_file'),
  );
  if (nonQaCoding) {
    return nonQaCoding;
  }
  const anyCoding = specialists.find((a) => a.builtinTools.includes('write_file'));
  if (anyCoding) {
    return anyCoding;
  }
  if (specialists[0]) {
    return specialists[0];
  }
  return (
    agents.find((a) => a.roleKind === 'manager' && a.isActive) ??
    agents.find((a) => a.roleKind !== 'router' && a.isActive)
  );
}

/**
 * Tracks accounted `TokenLedgerEntry.id`s per `TaskRun` so concurrent subtasks,
 * `DiscussionRoom` turns, `ManagerPlanner`, and error-path cleanups never
 * double-count `spentUsd`, `turnCount`, or `cost_updated` events.
 */
export class TaskLedgerTracker {
  private readonly accountedIdsByTask = new Map<string, Set<string>>();

  constructor(
    private readonly repos: Pick<Repositories, 'ledger' | 'tasks'>,
    private readonly onEvent?: OrchestratorEventHandler,
  ) {}

  private getOrCreateSet(taskRunId: string, excludeEntryId?: string): Set<string> {
    let set = this.accountedIdsByTask.get(taskRunId);
    if (!set) {
      set = new Set<string>();
      // Lazily seed pre-existing DB ledger entries so paused/restarted tasks never double-count prior costs.
      for (const entry of this.repos.ledger.listByTask(taskRunId)) {
        if (entry.id !== excludeEntryId) {
          set.add(entry.id);
        }
      }
      this.accountedIdsByTask.set(taskRunId, set);
    }
    return set;
  }

  seedExisting(taskRunId: string): void {
    this.getOrCreateSet(taskRunId);
  }

  accountEntry(
    projectId: string,
    taskRunId: string,
    entry: TokenLedgerEntry,
    incrementTurn: boolean = true,
  ): void {
    const set = this.getOrCreateSet(taskRunId, entry.id);
    if (set.has(entry.id)) {
      return;
    }
    set.add(entry.id);

    const updatedTask = this.repos.tasks.updateTaskProgress(taskRunId, {
      ...(incrementTurn ? { turnCountDelta: 1 } : {}),
      spentUsdDelta: entry.costUsd,
    });
    safeEmitEvent(this.onEvent, {
      type: 'cost_updated',
      projectId,
      taskRunId,
      entry,
      ...(updatedTask ? { totalTaskUsd: updatedTask.spentUsd } : {}),
    });
  }

  syncUnaccountedEntries(
    projectId: string,
    taskRunId: string,
    incrementTurnPerEntry: boolean = true,
  ): void {
    const set = this.getOrCreateSet(taskRunId);
    const entries = this.repos.ledger.listByTask(taskRunId);
    const added: TokenLedgerEntry[] = [];
    for (const entry of entries) {
      if (!set.has(entry.id)) {
        set.add(entry.id);
        added.push(entry);
      }
    }
    if (added.length === 0) {
      return;
    }

    let costDelta = 0;
    for (const entry of added) {
      costDelta += entry.costUsd;
    }
    const updatedTask = this.repos.tasks.updateTaskProgress(taskRunId, {
      ...(incrementTurnPerEntry ? { turnCountDelta: added.length } : {}),
      spentUsdDelta: costDelta,
    });
    for (const entry of added) {
      safeEmitEvent(this.onEvent, {
        type: 'cost_updated',
        projectId,
        taskRunId,
        entry,
        ...(updatedTask ? { totalTaskUsd: updatedTask.spentUsd } : {}),
      });
    }
  }
}

/**
 * Extracts and parses the first JSON object from an LLM text response,
 * tolerating markdown code fences and surrounding prose. Returns `null` on failure.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    candidates.unshift(fenceMatch[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to balanced-brace extraction.
    }
  }

  const braceStart = trimmed.indexOf('{');
  if (braceStart === -1) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = braceStart; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const slice = trimmed.slice(braceStart, i + 1);
        try {
          const parsed: unknown = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/** Produces a bounded single-line summary string for tool trace events. */
export function summarizeToolPayload(toolName: string, payload: unknown): string {
  if (payload === undefined || payload === null) {
    return toolName;
  }
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length > 180 ? `${compact.slice(0, 177)}...` : compact;
}

/** Reads a persisted CLI session ID for `sessionKey` from `TaskWorkingState.cliSessions`. */
export function getPersistedCliSessionId(
  workingState: TaskWorkingState | undefined,
  sessionKey: string,
): string | undefined {
  const map = workingState?.cliSessions;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return undefined;
  }
  const value = (map as Record<string, unknown>)[sessionKey];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** Returns an updated `TaskWorkingState` storing `cliSessions[sessionKey] = sessionId`. */
export function withPersistedCliSessionId(
  workingState: TaskWorkingState,
  sessionKey: string,
  sessionId: string,
): TaskWorkingState {
  const prevMap =
    workingState.cliSessions &&
    typeof workingState.cliSessions === 'object' &&
    !Array.isArray(workingState.cliSessions)
      ? (workingState.cliSessions as Record<string, string>)
      : {};
  if (prevMap[sessionKey] === sessionId) {
    return workingState;
  }
  return {
    ...workingState,
    cliSessions: {
      ...prevMap,
      [sessionKey]: sessionId,
    },
  };
}

const PER_MESSAGE_TOKEN_OVERHEAD = 4;

/** Estimates token count for a single system or chat message, matching `ContextAssembler`. */
export function estimateMessageTokens(msg: { content: unknown }): number {
  const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
  return PER_MESSAGE_TOKEN_OVERHEAD + estimateTokens(raw);
}

/** Estimates total prompt tokens across system and chat messages. */
export function estimatePromptTokens(
  systemMessages: ReadonlyArray<CoreSystemMessage>,
  chatMessages: ReadonlyArray<CoreMessage>,
): number {
  let total = 0;
  for (const msg of systemMessages) {
    total += estimateMessageTokens(msg);
  }
  for (const msg of chatMessages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * Drops the oldest entry from `turnHistory` while never separating an `assistant`
 * tool-call message from its immediately following `tool` result message.
 */
export function shiftOldestTurnHistoryEntry(turnHistory: CoreMessage[]): boolean {
  if (turnHistory.length === 0) {
    return false;
  }
  const first = turnHistory[0];
  const second = turnHistory[1];
  if (first?.role === 'assistant' && second?.role === 'tool') {
    turnHistory.splice(0, 2);
  } else {
    turnHistory.shift();
  }
  while (turnHistory[0]?.role === 'tool') {
    turnHistory.shift();
  }
  return true;
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) {
    return '';
  }
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

export interface FitPromptToBudgetParams {
  systemMessages: ReadonlyArray<CoreSystemMessage>;
  chatMessages: ReadonlyArray<CoreMessage>;
  turnHistory?: CoreMessage[];
  maxContextTokens: number;
  preserveLastSystemMessage?: boolean;
}

export interface FittedPromptResult {
  systemMessages: CoreSystemMessage[];
  messages: CoreMessage[];
  estimatedTokens: number;
}

/**
 * Enforces `maxContextTokens` after `ContextAssembler.assemble()` when additional
 * turn history or system instructions are appended (or after a mid-task hot-swap to
 * a smaller context model). Mutates `turnHistory` in-place when trimming old turns.
 */
export function fitPromptToTokenBudget(params: FitPromptToBudgetParams): FittedPromptResult {
  const budget = Math.max(0, Math.trunc(params.maxContextTokens));
  const sys: CoreSystemMessage[] = params.systemMessages.map((m) => ({ ...m }));
  const chat: CoreMessage[] = [...params.chatMessages];
  const history = params.turnHistory;

  const currentTotal = (): number =>
    estimatePromptTokens(sys, history ? [...chat, ...history] : chat);

  // 1. Trim oldest turnHistory entries first (preserving assistant/tool pairs).
  if (history) {
    while (history.length > 0 && currentTotal() > budget) {
      if (!shiftOldestTurnHistoryEntry(history)) {
        break;
      }
    }
  }

  // 2. Trim middle/dynamic system blocks (index 1..n-2 when preserving trailing instruction).
  const fixedTailSysCount = params.preserveLastSystemMessage && sys.length > 1 ? 1 : 0;
  while (currentTotal() > budget && sys.length > 1 + fixedTailSysCount) {
    const idx = sys.length - 1 - fixedTailSysCount;
    const target = sys[idx]!;
    const otherTokens = currentTotal() - estimateMessageTokens(target);
    const allowedContentTokens = Math.max(0, budget - otherTokens - PER_MESSAGE_TOKEN_OVERHEAD);
    if (allowedContentTokens > 0 && target.content.length > allowedContentTokens * 4) {
      sys[idx] = {
        ...target,
        content: truncateTextToTokenBudget(target.content, allowedContentTokens),
      };
    } else {
      sys.splice(idx, 1);
    }
  }

  // 3. Trim older chat messages before the newest chat turn (preserving assistant/tool pairs).
  while (currentTotal() > budget && chat.length > 1) {
    if (chat[0]?.role === 'assistant' && chat[1]?.role === 'tool') {
      if (chat.length > 2) {
        chat.splice(0, 2);
        continue;
      }
      break;
    }
    chat.shift();
    while (chat[0]?.role === 'tool' && chat.length > 1) {
      chat.shift();
    }
  }

  // 4. Trim static system prefix (sys[0]) before dropping the final query or instruction.
  if (currentTotal() > budget && sys.length > fixedTailSysCount) {
    const first = sys[0]!;
    const otherTokens = currentTotal() - estimateMessageTokens(first);
    const allowedContentTokens = Math.max(0, budget - otherTokens - PER_MESSAGE_TOKEN_OVERHEAD);
    if (allowedContentTokens > 0) {
      sys[0] = {
        ...first,
        content: truncateTextToTokenBudget(first.content, allowedContentTokens),
      };
    } else {
      sys.shift();
    }
  }

  // 5. Trim final chat message string content if still over budget.
  if (currentTotal() > budget && chat.length > 0) {
    const lastIdx = chat.length - 1;
    const lastMsg = chat[lastIdx]!;
    const otherTokens = currentTotal() - estimateMessageTokens(lastMsg);
    const allowedContentTokens = Math.max(0, budget - otherTokens - PER_MESSAGE_TOKEN_OVERHEAD);
    if (
      (lastMsg.role === 'user' || lastMsg.role === 'assistant') &&
      typeof lastMsg.content === 'string' &&
      allowedContentTokens > 0
    ) {
      chat[lastIdx] = {
        ...lastMsg,
        content: truncateTextToTokenBudget(lastMsg.content, allowedContentTokens),
      };
    } else if (currentTotal() > budget) {
      chat.pop();
    }
  }

  // 6. Final safety pass over any remaining system messages (including trailing instruction if budget is tiny).
  while (currentTotal() > budget && sys.length > 0) {
    const idx = sys.length - 1;
    const target = sys[idx]!;
    const otherTokens = currentTotal() - estimateMessageTokens(target);
    const allowedContentTokens = Math.max(0, budget - otherTokens - PER_MESSAGE_TOKEN_OVERHEAD);
    if (allowedContentTokens > 0 && target.content.length > allowedContentTokens * 4) {
      sys[idx] = {
        ...target,
        content: truncateTextToTokenBudget(target.content, allowedContentTokens),
      };
    } else {
      sys.splice(idx, 1);
    }
  }

  const messages: CoreMessage[] = history ? [...chat, ...history] : chat;
  return {
    systemMessages: sys,
    messages,
    estimatedTokens: estimatePromptTokens(sys, messages),
  };
}

const cliPlanningOverrideCounts = new WeakMap<AgentRepo, Map<string, number>>();
const cliPlanningOriginalGetById = new WeakMap<
  AgentRepo,
  { fn: AgentRepo['getById']; wasOwnProperty: boolean }
>();

/**
 * Ensures a `router` or `manager` agent configured with `cli_agent` + `autonomous_subprocess`
 * runs safely as `'hybrid'` when invoked without an isolated subtask worktree, without
 * modifying persisted SQLite agent rows.
 */
export async function withSafeCliPlanningMode<T>(
  agentRepo: AgentRepo,
  agent: AgentProfile,
  fn: () => Promise<T>,
): Promise<T> {
  if (
    agent.provider !== 'cli_agent' ||
    agent.cliConfig?.executionMode !== 'autonomous_subprocess'
  ) {
    return await fn();
  }

  let counts = cliPlanningOverrideCounts.get(agentRepo);
  if (!counts) {
    counts = new Map<string, number>();
    cliPlanningOverrideCounts.set(agentRepo, counts);
  }
  counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1);

  if (!cliPlanningOriginalGetById.has(agentRepo)) {
    const wasOwnProperty = Object.prototype.hasOwnProperty.call(agentRepo, 'getById');
    const origGetById = agentRepo.getById.bind(agentRepo);
    cliPlanningOriginalGetById.set(agentRepo, { fn: origGetById, wasOwnProperty });

    agentRepo.getById = (id: string): AgentProfile | null => {
      const found = origGetById(id);
      if (
        found &&
        (counts?.get(id) ?? 0) > 0 &&
        found.provider === 'cli_agent' &&
        found.cliConfig?.executionMode === 'autonomous_subprocess'
      ) {
        return {
          ...found,
          cliConfig: {
            ...found.cliConfig,
            executionMode: 'hybrid',
          },
        };
      }
      return found;
    };
  }

  try {
    return await fn();
  } finally {
    const nextCount = (counts.get(agent.id) ?? 1) - 1;
    if (nextCount <= 0) {
      counts.delete(agent.id);
    } else {
      counts.set(agent.id, nextCount);
    }
    if (counts.size === 0) {
      const saved = cliPlanningOriginalGetById.get(agentRepo);
      cliPlanningOriginalGetById.delete(agentRepo);
      if (saved) {
        if (saved.wasOwnProperty) {
          agentRepo.getById = saved.fn;
        } else {
          delete (agentRepo as { getById?: unknown }).getById;
        }
      }
    }
  }
}
