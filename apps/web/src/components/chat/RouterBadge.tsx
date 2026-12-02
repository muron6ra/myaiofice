'use client';

import type { AgentProfile, MessageRecord, TaskRun } from '@myaioffice/shared';
import { ArrowRight, GitBranch, Sparkles, UserCheck } from 'lucide-react';

export type RouterRouteKind = 'DIRECT_REPLY' | 'ASSIGN_SPECIALIST' | 'ESCALATE_MANAGER';

export interface RouterBadgeProps {
  route?: RouterRouteKind | string;
  targetAgentSlug?: string;
  usedRouterLlm?: boolean;
  modelLabel?: string;
  reason?: string;
  label?: string;
  className?: string;
}

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function resolveBadgeContent(props: RouterBadgeProps): {
  text: string;
  tone: 'emerald' | 'indigo' | 'amber' | 'slate';
  kind: 'direct' | 'routed' | 'manager' | 'generic';
} {
  if (props.label && props.label.trim().length > 0) {
    return { text: props.label.trim(), tone: 'indigo', kind: 'generic' };
  }

  const slug = props.targetAgentSlug ? formatSlug(props.targetAgentSlug) : '';
  const route = typeof props.route === 'string' ? props.route.toUpperCase() : '';

  if (route === 'ESCALATE_MANAGER') {
    return {
      text: props.usedRouterLlm ? 'Yönlendirici -> Yönetici DAG Planı' : 'Yönetici DAG Planı',
      tone: 'amber',
      kind: 'manager',
    };
  }

  if (route === 'ASSIGN_SPECIALIST') {
    if (props.usedRouterLlm === false && slug) {
      return {
        text: `${slug} Doğrudan Atandı`,
        tone: 'emerald',
        kind: 'direct',
      };
    }
    const modelSuffix = props.modelLabel ? ` (${props.modelLabel})` : '';
    return {
      text: slug ? `Yönlendirici -> ${slug}${modelSuffix}` : `Yönlendirici Ataması${modelSuffix}`,
      tone: 'indigo',
      kind: 'routed',
    };
  }

  if (route === 'DIRECT_REPLY') {
    const modelSuffix = props.modelLabel ? ` (${props.modelLabel})` : '';
    return {
      text: `Yönlendirici Yanıtı${modelSuffix}`,
      tone: 'slate',
      kind: 'routed',
    };
  }

  if (slug) {
    return {
      text: `${slug} Doğrudan Atandı`,
      tone: 'emerald',
      kind: 'direct',
    };
  }

  return {
    text: 'Yönlendirici',
    tone: 'slate',
    kind: 'generic',
  };
}

const TONE_CLASSES: Record<'emerald' | 'indigo' | 'amber' | 'slate', string> = {
  emerald: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  indigo: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300',
  amber: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  slate: 'border-slate-700 bg-slate-800/80 text-slate-300',
};

/**
 * Extracts routing badge props from a persisted message's metadata or associated TaskRun.
 */
export function extractRouterBadgeProps(
  message: MessageRecord,
  agents?: readonly AgentProfile[],
  taskRun?: TaskRun | null,
): RouterBadgeProps | null {
  const meta = message.metadata ?? {};
  const route = typeof meta.route === 'string' ? meta.route : undefined;
  const targetAgentSlug =
    typeof meta.targetAgentSlug === 'string' ? meta.targetAgentSlug : undefined;
  const usedRouterLlm =
    typeof meta.usedRouterLlm === 'boolean' ? meta.usedRouterLlm : undefined;
  const modelLabel = typeof meta.modelLabel === 'string' ? meta.modelLabel : undefined;
  const reason = typeof meta.reason === 'string' ? meta.reason : undefined;
  const routingLabel =
    typeof meta.routingLabel === 'string' ? meta.routingLabel : undefined;

  if (routingLabel || route || targetAgentSlug) {
    let resolvedLabel = modelLabel;
    if (!resolvedLabel && usedRouterLlm && agents) {
      const router = agents.find((a) => a.roleKind === 'router');
      if (router) {
        resolvedLabel = router.model;
      }
    }
    return {
      route,
      targetAgentSlug,
      usedRouterLlm,
      modelLabel: resolvedLabel,
      reason,
      label: routingLabel,
    };
  }

  if (message.senderType === 'system' && taskRun?.workingState?.decisions?.length) {
    const firstDecision = taskRun.workingState.decisions[0];
    if (typeof firstDecision === 'string' && firstDecision.startsWith('Escalated to manager')) {
      return {
        route: 'ESCALATE_MANAGER',
        reason: firstDecision,
      };
    }
    if (typeof firstDecision === 'string' && firstDecision.startsWith('Routed directly to ')) {
      const slugMatch = firstDecision.match(/^Routed directly to ([^\s:]+)/);
      return {
        route: 'ASSIGN_SPECIALIST',
        targetAgentSlug: slugMatch?.[1],
        usedRouterLlm: false,
        reason: firstDecision,
      };
    }
  }

  return null;
}

/**
 * Displays compact routing metadata on chat and system messages.
 */
export function RouterBadge(props: RouterBadgeProps) {
  const { text, tone, kind } = resolveBadgeContent(props);
  const Icon =
    kind === 'direct'
      ? UserCheck
      : kind === 'manager'
        ? GitBranch
        : kind === 'routed'
          ? Sparkles
          : ArrowRight;

  return (
    <span
      title={props.reason}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${TONE_CLASSES[tone]} ${props.className ?? ''}`}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}
