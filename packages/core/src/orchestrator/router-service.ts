import {
  isLocalProvider,
  type AgentProfile,
  type ProjectConfig,
  type TokenLedgerEntry,
} from '@myaioffice/shared';
import type { AgentRepo } from '../db/index.js';
import type { LlmGateway } from '../llm/index.js';
import type { ContextAssembler } from '../memory/index.js';
import {
  extractJsonObject,
  findAgentBySlug,
  fitPromptToTokenBudget,
  safeEmitEvent,
  withSafeCliPlanningMode,
  type OrchestratorEventHandler,
} from './shared.js';

export interface RouterServiceDeps {
  agentRepo: AgentRepo;
  contextAssembler: ContextAssembler;
  llmGateway: LlmGateway;
  onEvent?: OrchestratorEventHandler;
}

export interface ClassifyAndRouteParams {
  project: ProjectConfig;
  threadId: string;
  content: string;
  targetAgentSlug?: string;
  localOnly?: boolean;
}

export interface RoutingDecision {
  route: 'CHAT' | 'DIRECT_REPLY' | 'ASSIGN_SPECIALIST' | 'ESCALATE_MANAGER';
  targetAgent?: AgentProfile;
  directReply?: string;
  reason: string;
  usedRouterLlm: boolean;
  ledgerEntry?: TokenLedgerEntry;
}

const ROUTER_FORMAT_INSTRUCTION = [
  'Classify the latest user message into EXACTLY ONE JSON object (no markdown prose):',
  '{ "route": "DIRECT_REPLY" | "ASSIGN_SPECIALIST" | "ESCALATE_MANAGER", "targetAgentSlug"?: string, "directReply"?: string, "reason": string }',
  '- Use DIRECT_REPLY only for simple greetings or Q&A requiring no repository work, and include non-empty "directReply".',
  '- Use ASSIGN_SPECIALIST when a single specialist clearly owns the work, and include "targetAgentSlug" matching an active agent.',
  '- Use ESCALATE_MANAGER for multi-step, cross-cutting, ambiguous, or planning tasks.',
].join('\n');

/** True when the message explicitly asks for a task (/gorev or /task, optionally after @mentions). */
export function isTaskRequest(content: string): boolean {
  return /^\s*(?:@[a-z0-9][a-z0-9_-]*\s+)*\/(?:gorev|görev|task)(?=\s|$)/i.test(content);
}

/** Removes the /gorev (or /task) command token, keeping @mentions and the goal text. */
export function stripTaskCommand(content: string): string {
  return content
    .replace(/(^\s*(?:@[a-z0-9][a-z0-9_-]*\s+)*)\/(?:gorev|görev|task)(?=\s|$)\s*/i, '$1')
    .trim();
}

function extractMentionedAgent(
  content: string,
  activeAgents: readonly AgentProfile[],
): AgentProfile | undefined {
  const regex = /(?:^|[\s(\["'])@([a-z0-9][a-z0-9_-]*)(?=$|[\s,.:;!?)}\]"'])/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    const candidateSlug = match[1];
    if (!candidateSlug) {
      continue;
    }
    const found = findAgentBySlug(activeAgents, candidateSlug);
    if (found && found.roleKind !== 'router') {
      return found;
    }
  }
  return undefined;
}

/**
 * Routes user messages deterministically on `@mention` or via a compact Router LLM turn.
 * Messages without `/gorev` (`@agent msg` or router fallbacks) route to direct `CHAT` without creating a task.
 */
export class RouterService {
  private readonly agentRepo: AgentRepo;
  private readonly contextAssembler: ContextAssembler;
  private readonly llmGateway: LlmGateway;
  private readonly onEvent?: OrchestratorEventHandler;

  constructor(deps: RouterServiceDeps) {
    this.agentRepo = deps.agentRepo;
    this.contextAssembler = deps.contextAssembler;
    this.llmGateway = deps.llmGateway;
    this.onEvent = deps.onEvent;
  }

  async classifyAndRoute(params: ClassifyAndRouteParams): Promise<RoutingDecision> {
    const allActiveAgents = this.agentRepo.listForProject(params.project.id, { activeOnly: true });
    if (params.localOnly) {
      const mentioned = params.targetAgentSlug
        ? findAgentBySlug(allActiveAgents, params.targetAgentSlug)
        : extractMentionedAgent(params.content, allActiveAgents);
      if (mentioned && !isLocalProvider(mentioned.provider)) {
        throw new Error(
          `Basit Mod yalnızca yerel (Ollama veya Yerel CLI) ajanlarla çalışır. "${mentioned.slug}" bulut sağlayıcı (${mentioned.provider}) kullanıyor.`,
        );
      }
    }

    const activeAgents = params.localOnly
      ? allActiveAgents.filter((a) => isLocalProvider(a.provider))
      : allActiveAgents;
    if (params.localOnly && activeAgents.length === 0) {
      throw new Error(
        'Basit Mod için en az bir yerel ajan (Ollama veya Yerel CLI) tanımlı olmalıdır.',
      );
    }

    const managerAgent = activeAgents.find((a) => a.roleKind === 'manager');
    const taskRequested = isTaskRequest(params.content);

    // 1. Deterministic @mention / targetAgentSlug bypass (0 Router LLM calls)
    const explicitTarget = params.targetAgentSlug
      ? findAgentBySlug(activeAgents, params.targetAgentSlug)
      : extractMentionedAgent(params.content, activeAgents);

    if (explicitTarget && explicitTarget.roleKind !== 'router') {
      if (!taskRequested) {
        return {
          route: 'CHAT',
          targetAgent: explicitTarget,
          reason: `Direct chat with ${explicitTarget.slug}`,
          usedRouterLlm: false,
        };
      }
      if (explicitTarget.roleKind === 'manager') {
        return {
          route: 'ESCALATE_MANAGER',
          targetAgent: explicitTarget,
          reason: `Explicitly routed to ${explicitTarget.slug}`,
          usedRouterLlm: false,
        };
      }
      return {
        route: 'ASSIGN_SPECIALIST',
        targetAgent: explicitTarget,
        reason: `Explicitly routed to ${explicitTarget.slug}`,
        usedRouterLlm: false,
      };
    }

    // 2. Locate active router agent
    const routerAgent = activeAgents.find((a) => a.roleKind === 'router');
    const chatAgent =
      managerAgent ?? routerAgent ?? (params.localOnly ? activeAgents[0] : undefined);
    if (taskRequested) {
      return {
        route: 'ESCALATE_MANAGER',
        ...(managerAgent ? { targetAgent: managerAgent } : {}),
        reason: 'Explicit /gorev task request',
        usedRouterLlm: false,
      };
    }
    if (!routerAgent) {
      return {
        route: 'CHAT',
        ...(chatAgent ? { targetAgent: chatAgent } : {}),
        reason: 'No active router agent configured; using direct chat',
        usedRouterLlm: false,
      };
    }

    const assembled = await this.contextAssembler.assemble({
      projectId: params.project.id,
      agent: routerAgent,
      threadId: params.threadId,
      currentQuery: params.content,
      maxRecentMessages: 4,
      rosterAgents: activeAgents,
    });

    const budgeted = fitPromptToTokenBudget({
      systemMessages: [
        ...assembled.systemMessagesForLlm,
        { role: 'system', content: ROUTER_FORMAT_INSTRUCTION },
      ],
      chatMessages: assembled.chatMessagesForLlm,
      maxContextTokens: Math.min(routerAgent.maxContextTokens, 1200),
      preserveLastSystemMessage: true,
    });

    let ledgerEntry: TokenLedgerEntry | undefined;
    let rawText = '';

    try {
      const turn = await withSafeCliPlanningMode(this.agentRepo, routerAgent, () =>
        this.llmGateway.generateTurn({
          agentId: routerAgent.id,
          projectId: params.project.id,
          taskRunId: null,
          systemMessages: budgeted.systemMessages,
          messages: budgeted.messages,
          maxSteps: 1,
        }),
      );

      ledgerEntry = turn.ledgerEntry;
      rawText = turn.text;

      safeEmitEvent(this.onEvent, {
        type: 'cost_updated',
        projectId: params.project.id,
        entry: turn.ledgerEntry,
      });
    } catch {
      return {
        route: 'CHAT',
        ...(chatAgent ? { targetAgent: chatAgent } : {}),
        reason: 'Fallback from router LLM invocation failure',
        usedRouterLlm: true,
      };
    }

    const parsed = extractJsonObject(rawText);
    if (!parsed) {
      return {
        route: 'CHAT',
        ...(chatAgent ? { targetAgent: chatAgent } : {}),
        reason: 'Fallback from unparseable router output',
        usedRouterLlm: true,
        ...(ledgerEntry ? { ledgerEntry } : {}),
      };
    }

    const rawRoute = typeof parsed.route === 'string' ? parsed.route.trim().toUpperCase() : '';
    const normalizedRoute = rawRoute === 'DIRECT_ANSWER' ? 'DIRECT_REPLY' : rawRoute;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : 'Classified by router';

    if (normalizedRoute === 'DIRECT_REPLY') {
      const directReply =
        typeof parsed.directReply === 'string' ? parsed.directReply.trim() : '';
      if (!directReply) {
        return {
          route: 'CHAT',
          ...(chatAgent ? { targetAgent: chatAgent } : {}),
          reason: 'Fallback from router DIRECT_REPLY missing directReply field',
          usedRouterLlm: true,
          ...(ledgerEntry ? { ledgerEntry } : {}),
        };
      }
      return {
        route: 'DIRECT_REPLY',
        targetAgent: routerAgent,
        directReply,
        reason,
        usedRouterLlm: true,
        ...(ledgerEntry ? { ledgerEntry } : {}),
      };
    }

    if (normalizedRoute === 'ASSIGN_SPECIALIST') {
      const slug =
        typeof parsed.targetAgentSlug === 'string' ? parsed.targetAgentSlug.trim() : '';
      const matched = slug ? findAgentBySlug(activeAgents, slug) : undefined;
      if (!matched || matched.roleKind === 'router') {
        return {
          route: 'CHAT',
          ...(chatAgent ? { targetAgent: chatAgent } : {}),
          reason: 'Fallback from unknown or invalid targetAgentSlug in router output',
          usedRouterLlm: true,
          ...(ledgerEntry ? { ledgerEntry } : {}),
        };
      }
      if (matched.roleKind === 'manager') {
        return {
          route: 'ESCALATE_MANAGER',
          targetAgent: matched,
          reason,
          usedRouterLlm: true,
          ...(ledgerEntry ? { ledgerEntry } : {}),
        };
      }
      return {
        route: 'ASSIGN_SPECIALIST',
        targetAgent: matched,
        reason,
        usedRouterLlm: true,
        ...(ledgerEntry ? { ledgerEntry } : {}),
      };
    }

    if (normalizedRoute === 'ESCALATE_MANAGER') {
      return {
        route: 'ESCALATE_MANAGER',
        ...(managerAgent ? { targetAgent: managerAgent } : {}),
        reason,
        usedRouterLlm: true,
        ...(ledgerEntry ? { ledgerEntry } : {}),
      };
    }

    return {
      route: 'CHAT',
      ...(chatAgent ? { targetAgent: chatAgent } : {}),
      reason: 'Fallback from unrecognized route in router output',
      usedRouterLlm: true,
      ...(ledgerEntry ? { ledgerEntry } : {}),
    };
  }
}
