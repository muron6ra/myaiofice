'use client';

import { useState } from 'react';
import type { AgentProfile, MessageRecord, WsToolTraceEvent } from '@myaioffice/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  MessageSquareCode,
  ShieldAlert,
  Wrench,
  XCircle,
} from 'lucide-react';

export interface CollapsibleDiscussionCardProps {
  taskRunId?: string | null;
  title?: string;
  discussionMessages: readonly MessageRecord[];
  toolTraces: readonly WsToolTraceEvent[];
  agents?: readonly AgentProfile[];
  defaultExpanded?: boolean;
}

type TimelineItem =
  | { kind: 'discussion'; createdAt: number; order: number; message: MessageRecord }
  | { kind: 'trace'; createdAt: number; order: number; trace: WsToolTraceEvent };

interface TraceStatusMeta {
  label: string;
  badgeClass: string;
  Icon: typeof Clock;
}

const TRACE_STATUS_STYLES: Record<string, TraceStatusMeta> = {
  started: {
    label: 'started',
    badgeClass: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
    Icon: Clock,
  },
  completed: {
    label: 'completed',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    Icon: CheckCircle2,
  },
  succeeded: {
    label: 'succeeded',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    Icon: CheckCircle2,
  },
  failed: {
    label: 'failed',
    badgeClass: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
    Icon: XCircle,
  },
  approval_required: {
    label: 'approval_required',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
    Icon: ShieldAlert,
  },
  denied: {
    label: 'denied',
    badgeClass: 'border-red-500/30 bg-red-500/10 text-red-300',
    Icon: AlertTriangle,
  },
};

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString('tr-TR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function resolveAgentLabel(agentId: string | null, agents?: readonly AgentProfile[]): string {
  if (!agentId) {
    return 'Sistem';
  }
  const found = agents?.find((a) => a.id === agentId);
  return found ? formatSlug(found.slug) : agentId;
}

function formatDiscussionRoute(
  msg: MessageRecord,
  agents?: readonly AgentProfile[],
): string {
  const meta = msg.metadata ?? {};
  const fromSlug =
    typeof meta.fromAgentSlug === 'string' && meta.fromAgentSlug.trim()
      ? formatSlug(meta.fromAgentSlug)
      : resolveAgentLabel(msg.senderAgentId, agents);

  const rawTarget =
    typeof meta.targetAgentSlug === 'string' && meta.targetAgentSlug.trim()
      ? meta.targetAgentSlug
      : typeof meta.toAgentSlug === 'string' && meta.toAgentSlug.trim()
        ? meta.toAgentSlug
        : '';

  if (rawTarget) {
    return `${fromSlug} -> ${formatSlug(rawTarget)}`;
  }
  return fromSlug;
}

/**
 * Collapsible container grouping internal agent discussions and tool traces for a TaskRun,
 * collapsed by default to keep the primary user-facing chat stream uncluttered.
 */
export function CollapsibleDiscussionCard({
  taskRunId,
  title,
  discussionMessages,
  toolTraces,
  agents,
  defaultExpanded = false,
}: CollapsibleDiscussionCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const totalSteps = discussionMessages.length + toolTraces.length;
  if (totalSteps === 0) {
    return null;
  }

  const timeline: TimelineItem[] = [
    ...discussionMessages.map((message, index) => ({
      kind: 'discussion' as const,
      createdAt: message.createdAt,
      order: index,
      message,
    })),
    ...toolTraces.map((trace, index) => ({
      kind: 'trace' as const,
      createdAt: trace.createdAt,
      order: discussionMessages.length + index,
      trace,
    })),
  ].sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);

  const headerLabel =
    title ?? `Ajan İç Tartışması & Araç Çağrıları (${totalSteps} adım)`;

  return (
    <div
      className="my-2 overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70"
      data-task-run-id={taskRunId ?? undefined}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs font-medium text-slate-300 transition-colors hover:bg-slate-800/60"
      >
        <span className="flex items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-4 w-4 text-slate-400" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />
          )}
          <MessageSquareCode className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
          <span>{headerLabel}</span>
        </span>
        <span className="flex items-center gap-2 text-[11px] text-slate-400">
          {discussionMessages.length > 0 && (
            <span>{discussionMessages.length} tartışma</span>
          )}
          {toolTraces.length > 0 && <span>{toolTraces.length} araç</span>}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-slate-800/80 bg-slate-950/50 px-3.5 py-3">
          {timeline.map((item) => {
            if (item.kind === 'discussion') {
              const msg = item.message;
              const routeLabel = formatDiscussionRoute(msg, agents);
              const direction =
                typeof msg.metadata?.direction === 'string'
                  ? msg.metadata.direction
                  : null;
              const round =
                typeof msg.metadata?.round === 'number' ? msg.metadata.round : null;

              return (
                <div
                  key={`disc-${msg.id}`}
                  className="rounded-lg border border-slate-800/80 bg-slate-900/80 p-2.5 text-xs"
                >
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-indigo-300">
                        {routeLabel}
                      </span>
                      {direction && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-slate-300">
                          {direction === 'question' ? 'Soru' : direction === 'answer' ? 'Yanıt' : direction}
                        </span>
                      )}
                      {round !== null && (
                        <span className="text-[10px] text-slate-500">Tur #{round}</span>
                      )}
                    </div>
                    <span className="text-[10px] text-slate-500">
                      {formatTime(msg.createdAt)}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap text-slate-200">{msg.content}</p>
                </div>
              );
            }

            const { trace } = item;
            const statusMeta = TRACE_STATUS_STYLES[trace.status] ?? {
              label: trace.status,
              badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
              Icon: Wrench,
            };
            const StatusIcon = statusMeta.Icon;
            const agentSlug = resolveAgentLabel(trace.agentId, agents);

            return (
              <div
                key={`trace-${trace.agentId}-${trace.toolName}-${trace.createdAt}-${item.order}`}
                className="flex items-start justify-between gap-3 rounded-lg border border-slate-800/70 bg-slate-900/60 px-2.5 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-slate-300">
                      {agentSlug}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-200">
                      <Wrench className="h-3 w-3 text-slate-400" aria-hidden="true" />
                      {trace.toolName}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${statusMeta.badgeClass}`}
                    >
                      <StatusIcon className="h-3 w-3" aria-hidden="true" />
                      <span>{statusMeta.label}</span>
                    </span>
                  </div>
                  {trace.summary && (
                    <p className="break-words font-mono text-[11px] text-slate-400">
                      {trace.summary}
                    </p>
                  )}
                </div>
                <span className="shrink-0 text-[10px] text-slate-500">
                  {formatTime(trace.createdAt)}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
