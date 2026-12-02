import type { CoreMessage, CoreSystemMessage } from 'ai';
import type { AgentProfile, MessageRecord, TaskRun, TaskWorkingState } from '@myaioffice/shared';
import type { AgentRepo, MessageRepo, ThreadRepo } from '../db/index.js';
import type { HybridRrfStore, ScoredMemoryChunk } from './hybrid-rrf-store.js';
import type { ProjectDigestBuilder } from './project-digest.js';

const DEFAULT_RECENT_WINDOW = 6;
const ROUTER_RECENT_WINDOW = 4;
const ROUTER_MAX_CONTEXT_TOKENS = 1200;
const PER_MESSAGE_TOKEN_OVERHEAD = 4;

/** Deterministic token estimator (~4 UTF-16 code units per token). */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

function estimateMessageTokens(msg: { content: unknown }): number {
  const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
  return PER_MESSAGE_TOKEN_OVERHEAD + estimateTokens(raw);
}

function estimatePromptTokens(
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

/** Dependencies injected into {@link ContextAssembler}. */
export interface ContextAssemblerDependencies {
  projectDigestBuilder: ProjectDigestBuilder;
  threadRepo: ThreadRepo;
  messageRepo: MessageRepo;
  hybridRrfStore: HybridRrfStore;
  agentRepo?: AgentRepo;
}

/** Parameters passed to {@link ContextAssembler.assemble}. */
export interface AssembleContextParams {
  projectId: string;
  agent: AgentProfile;
  threadId: string;
  taskRun?: TaskRun;
  currentQuery: string;
  maxRecentMessages?: number;
  maxRetrievedMemories?: number;
  rosterAgents?: AgentProfile[];
}

/** Budget-enforced 3-tier prompt context compiled for an LLM turn. */
export interface AssembledContext {
  staticSystemPrefix: string;
  workingMemoryBlock: string;
  retrievedMemories: ScoredMemoryChunk[];
  recentMessages: MessageRecord[];
  systemMessagesForLlm: CoreSystemMessage[];
  chatMessagesForLlm: CoreMessage[];
  estimatedTokens: number;
  truncatedSections: string[];
}

interface MutableWorkingState {
  taskStatus?: string;
  goal?: string;
  decisions: string[];
  changedFiles: string[];
  lastTestStatus?: string;
  openBlockers: string[];
  rollingSummary: string;
}

function buildInitialWorkingState(
  taskRun: TaskRun | undefined,
  rollingSummary: string,
): MutableWorkingState {
  const ws: TaskWorkingState = taskRun?.workingState ?? {};
  return {
    taskStatus: taskRun?.status,
    goal: ws.goal ?? taskRun?.goal,
    decisions: Array.isArray(ws.decisions) ? [...ws.decisions] : [],
    changedFiles: Array.isArray(ws.changedFiles) ? [...ws.changedFiles] : [],
    lastTestStatus: typeof ws.lastTestStatus === 'string' ? ws.lastTestStatus : undefined,
    openBlockers: Array.isArray(ws.openBlockers) ? [...ws.openBlockers] : [],
    rollingSummary,
  };
}

function formatWorkingMemoryBlock(state: MutableWorkingState): string {
  const lines: string[] = [];

  if (state.goal || state.taskStatus) {
    lines.push('## Active Task Working State');
    if (state.taskStatus) lines.push(`- Status: ${state.taskStatus}`);
    if (state.goal) lines.push(`- Goal: ${state.goal}`);
    if (state.decisions.length > 0) lines.push(`- Decisions: ${state.decisions.join(' | ')}`);
    if (state.changedFiles.length > 0) lines.push(`- Changed Files: ${state.changedFiles.join(', ')}`);
    if (state.lastTestStatus) lines.push(`- Last Test Status: ${state.lastTestStatus}`);
    if (state.openBlockers.length > 0) lines.push(`- Open Blockers: ${state.openBlockers.join(' | ')}`);
  }

  if (state.rollingSummary.trim().length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('## Conversation Rolling Summary', state.rollingSummary.trim());
  }

  return lines.join('\n');
}

function formatRetrievedMemoriesBlock(
  memories: ReadonlyArray<ScoredMemoryChunk>,
  compact: boolean,
): string {
  if (memories.length === 0) {
    return '';
  }
  const lines = ['## Relevant Project Memories'];
  for (const hit of memories) {
    const cleaned = hit.chunk.content.replace(/\s+/g, ' ').trim();
    const snippet = compact && cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
    lines.push(`- [${hit.chunk.sourceType}] ${snippet}`);
  }
  return lines.join('\n');
}

function formatRouterDigestSummary(fullDigest: string): string {
  const lines = fullDigest
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 6);
  const compact = lines.join('\n');
  return compact.length > 360 ? `${compact.slice(0, 357)}...` : compact;
}

function formatAgentRosterSummary(roster: ReadonlyArray<AgentProfile>): string {
  if (roster.length === 0) {
    return '';
  }
  const lines = ['## Available Office Agents'];
  for (const member of roster) {
    const summary = member.systemPrompt.replace(/\s+/g, ' ').trim().slice(0, 80);
    lines.push(`- ${member.slug} (${member.roleKind}): ${member.name} — ${summary}`);
  }
  return lines.join('\n');
}

function convertRecentToChatMessages(
  recentMessages: ReadonlyArray<MessageRecord>,
  currentQuery: string,
): CoreMessage[] {
  const converted: CoreMessage[] = recentMessages.map((msg) => {
    if (msg.senderType === 'agent') {
      return { role: 'assistant', content: msg.content };
    }
    if (msg.senderType === 'system') {
      // Avoid emitting mid-conversation `system` roles that Anthropic/Google reject.
      return { role: 'user', content: `[System]: ${msg.content}` };
    }
    return { role: 'user', content: msg.content };
  });

  const trimmedQuery = currentQuery.trim();
  if (trimmedQuery.length > 0) {
    const lastRecent = recentMessages[recentMessages.length - 1];
    const alreadyPresent =
      lastRecent !== undefined &&
      lastRecent.senderType === 'user' &&
      lastRecent.content.trim() === trimmedQuery;
    if (!alreadyPresent) {
      converted.push({ role: 'user', content: trimmedQuery });
    }
  }

  return converted;
}

function buildSystemMessagesForLlm(
  agent: AgentProfile,
  staticSystemPrefix: string,
  workingMemoryBlock: string,
  retrievedMemories: ReadonlyArray<ScoredMemoryChunk>,
): CoreSystemMessage[] {
  const systemMessages: CoreSystemMessage[] = [];
  const isRouter = agent.roleKind === 'router';

  if (staticSystemPrefix.trim().length > 0) {
    systemMessages.push(
      agent.provider === 'anthropic'
        ? {
            role: 'system',
            content: staticSystemPrefix,
            providerOptions: {
              anthropic: { cacheControl: { type: 'ephemeral' } },
            },
          }
        : {
            role: 'system',
            content: staticSystemPrefix,
          },
    );
  }

  const memoriesBlock = formatRetrievedMemoriesBlock(retrievedMemories, isRouter);
  const dynamicParts = [workingMemoryBlock, memoriesBlock].filter((part) => part.trim().length > 0);
  if (dynamicParts.length > 0) {
    systemMessages.push({
      role: 'system',
      content: dynamicParts.join('\n\n'),
    });
  }

  return systemMessages;
}

function truncateTextToChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

/**
 * Compiles 3-tier hybrid memory prompts bounded strictly by `agent.maxContextTokens`:
 * - Layer 1: Static prompt-cacheable prefix (agent role prompt + cached project digest, or compact roster for router)
 * - Layer 2: Structured active task working state + rolling summary + last `K` `main_chat` messages
 * - Layer 3: Top hybrid FTS5 + cosine RRF retrieved project memories
 */
export class ContextAssembler {
  private readonly projectDigestBuilder: ProjectDigestBuilder;
  private readonly threadRepo: ThreadRepo;
  private readonly messageRepo: MessageRepo;
  private readonly hybridRrfStore: HybridRrfStore;
  private readonly agentRepo?: AgentRepo;

  constructor(deps: ContextAssemblerDependencies) {
    this.projectDigestBuilder = deps.projectDigestBuilder;
    this.threadRepo = deps.threadRepo;
    this.messageRepo = deps.messageRepo;
    this.hybridRrfStore = deps.hybridRrfStore;
    this.agentRepo = deps.agentRepo;
  }

  async assemble(params: AssembleContextParams): Promise<AssembledContext> {
    const thread = this.threadRepo.getById(params.threadId);
    if (!thread) {
      throw new Error(`Thread "${params.threadId}" not found`);
    }
    if (thread.projectId !== params.projectId) {
      throw new Error(
        `Thread "${params.threadId}" belongs to project "${thread.projectId}", not "${params.projectId}"`,
      );
    }

    const { agent } = params;
    const isRouter = agent.roleKind === 'router';
    const effectiveMaxTokens = isRouter
      ? Math.min(agent.maxContextTokens, ROUTER_MAX_CONTEXT_TOKENS)
      : agent.maxContextTokens;

    // Layer 1: Static prefix
    const fullDigest = await this.projectDigestBuilder.ensureDigest(params.projectId);
    let staticSystemPrefix: string;
    if (isRouter) {
      const roster =
        params.rosterAgents ??
        (this.agentRepo ? this.agentRepo.listForProject(params.projectId, { activeOnly: true }) : []);
      const parts = [
        agent.systemPrompt.trim(),
        formatRouterDigestSummary(fullDigest),
        formatAgentRosterSummary(roster),
      ].filter((part) => part.length > 0);
      staticSystemPrefix = parts.join('\n\n');
    } else {
      staticSystemPrefix = [agent.systemPrompt.trim(), fullDigest.trim()]
        .filter((part) => part.length > 0)
        .join('\n\n');
    }

    // Layer 2: Working memory + last K main_chat messages
    const recentLimit = Math.max(
      0,
      params.maxRecentMessages ?? (isRouter ? ROUTER_RECENT_WINDOW : DEFAULT_RECENT_WINDOW),
    );
    const recentMessages = [
      ...this.messageRepo.listRecent(params.threadId, recentLimit, 'main_chat'),
    ];
    const workingState = buildInitialWorkingState(params.taskRun, thread.rollingSummary);

    // Layer 3: Hybrid RRF retrieval
    const memoryLimit = isRouter
      ? Math.min(params.maxRetrievedMemories ?? 2, 2)
      : Math.max(0, params.maxRetrievedMemories ?? 4);
    const retrievedMemories =
      memoryLimit > 0 && params.currentQuery.trim().length > 0
        ? await this.hybridRrfStore.search(params.projectId, params.currentQuery, memoryLimit)
        : [];

    let effectiveQuery = params.currentQuery;
    let workingMemoryBlock = formatWorkingMemoryBlock(workingState);
    let chatMessagesForLlm = convertRecentToChatMessages(recentMessages, effectiveQuery);
    let systemMessagesForLlm = buildSystemMessagesForLlm(
      agent,
      staticSystemPrefix,
      workingMemoryBlock,
      retrievedMemories,
    );

    const truncatedSet = new Set<string>();
    const truncatedSections: string[] = [];
    const markTruncated = (section: string) => {
      if (!truncatedSet.has(section)) {
        truncatedSet.add(section);
        truncatedSections.push(section);
      }
    };

    const currentTokens = () => estimatePromptTokens(systemMessagesForLlm, chatMessagesForLlm);
    const rebuildAll = () => {
      workingMemoryBlock = formatWorkingMemoryBlock(workingState);
      chatMessagesForLlm = convertRecentToChatMessages(recentMessages, effectiveQuery);
      systemMessagesForLlm = buildSystemMessagesForLlm(
        agent,
        staticSystemPrefix,
        workingMemoryBlock,
        retrievedMemories,
      );
    };

    // 1. Trim Layer 3 retrieved memories first
    while (currentTokens() > effectiveMaxTokens && retrievedMemories.length > 0) {
      retrievedMemories.pop();
      markTruncated('retrievedMemories');
      rebuildAll();
    }

    // 2. Trim older rolling summary & secondary working state fields
    if (currentTokens() > effectiveMaxTokens && workingState.rollingSummary.length > 0) {
      markTruncated('rollingSummary');
      if (workingState.rollingSummary.length > 320) {
        workingState.rollingSummary = `...${workingState.rollingSummary.slice(-280)}`;
        rebuildAll();
      }
      if (currentTokens() > effectiveMaxTokens) {
        workingState.rollingSummary = '';
        rebuildAll();
      }
    }

    while (currentTokens() > effectiveMaxTokens && workingState.decisions.length > 0) {
      workingState.decisions.shift();
      markTruncated('workingMemoryBlock');
      rebuildAll();
    }
    while (currentTokens() > effectiveMaxTokens && workingState.changedFiles.length > 0) {
      workingState.changedFiles.shift();
      markTruncated('workingMemoryBlock');
      rebuildAll();
    }
    if (currentTokens() > effectiveMaxTokens && workingState.openBlockers.length > 0) {
      workingState.openBlockers = [];
      markTruncated('workingMemoryBlock');
      rebuildAll();
    }
    if (currentTokens() > effectiveMaxTokens && workingState.lastTestStatus !== undefined) {
      workingState.lastTestStatus = undefined;
      markTruncated('workingMemoryBlock');
      rebuildAll();
    }
    if (currentTokens() > effectiveMaxTokens && (workingState.goal || workingState.taskStatus)) {
      workingState.goal = undefined;
      workingState.taskStatus = undefined;
      markTruncated('workingMemoryBlock');
      rebuildAll();
    }

    // 3. Trim oldest recent messages while preserving newest conversation turns
    while (currentTokens() > effectiveMaxTokens && recentMessages.length > 0) {
      recentMessages.shift();
      markTruncated('recentMessages');
      rebuildAll();
    }

    // 4. Truncate oversized currentQuery before wiping non-empty staticSystemPrefix
    if (currentTokens() > effectiveMaxTokens && chatMessagesForLlm.length > 0) {
      const staticCost =
        staticSystemPrefix.trim().length > 0
          ? PER_MESSAGE_TOKEN_OVERHEAD + estimateTokens(staticSystemPrefix)
          : 0;
      const reservedStaticTokens = Math.min(staticCost, Math.floor(effectiveMaxTokens * 0.5));
      const maxChatTokens = Math.max(0, effectiveMaxTokens - reservedStaticTokens);
      const lastIdx = chatMessagesForLlm.length - 1;
      const lastMsg = chatMessagesForLlm[lastIdx]!;

      if (
        estimatePromptTokens([], chatMessagesForLlm) > maxChatTokens &&
        (lastMsg.role === 'user' || lastMsg.role === 'assistant') &&
        typeof lastMsg.content === 'string'
      ) {
        const otherChatCost = estimatePromptTokens([], chatMessagesForLlm.slice(0, lastIdx));
        const allowedContentTokens = Math.max(
          0,
          maxChatTokens - otherChatCost - PER_MESSAGE_TOKEN_OVERHEAD,
        );
        const trimmed = truncateTextToChars(lastMsg.content, allowedContentTokens * 4);
        if (trimmed.length < lastMsg.content.length) {
          effectiveQuery = trimmed;
          chatMessagesForLlm[lastIdx] = { ...lastMsg, content: trimmed };
          markTruncated('currentQuery');
        }
      }
    }

    // 5. Trim staticSystemPrefix if static prompt still exceeds remaining budget
    if (currentTokens() > effectiveMaxTokens && staticSystemPrefix.length > 0) {
      const chatCost = estimatePromptTokens([], chatMessagesForLlm);
      const remainingTokensForSystem = Math.max(
        0,
        effectiveMaxTokens - chatCost - PER_MESSAGE_TOKEN_OVERHEAD,
      );
      const allowedChars = remainingTokensForSystem * 4;
      if (staticSystemPrefix.length > allowedChars) {
        staticSystemPrefix = truncateTextToChars(staticSystemPrefix, allowedChars);
        markTruncated('staticSystemPrefix');
        rebuildAll();
      }
    }

    // 6. Final guard if budget is too tiny for even minimal system + query
    if (currentTokens() > effectiveMaxTokens && chatMessagesForLlm.length > 0) {
      const sysCost = estimatePromptTokens(systemMessagesForLlm, []);
      const lastIdx = chatMessagesForLlm.length - 1;
      const lastMsg = chatMessagesForLlm[lastIdx]!;
      if (
        (lastMsg.role === 'user' || lastMsg.role === 'assistant') &&
        typeof lastMsg.content === 'string'
      ) {
        const remainingForContent = Math.max(
          0,
          effectiveMaxTokens - sysCost - PER_MESSAGE_TOKEN_OVERHEAD,
        );
        const trimmed = truncateTextToChars(lastMsg.content, remainingForContent * 4);
        effectiveQuery = trimmed;
        chatMessagesForLlm[lastIdx] = {
          ...lastMsg,
          content: trimmed,
        };
        markTruncated('currentQuery');
      }
    }

    return {
      staticSystemPrefix,
      workingMemoryBlock,
      retrievedMemories,
      recentMessages,
      systemMessagesForLlm,
      chatMessagesForLlm,
      estimatedTokens: currentTokens(),
      truncatedSections,
    };
  }
}
