'use client';

import type {
  AgentProfile,
  MessageRecord,
  TaskRun,
  WsToolTraceEvent,
} from '@myaioffice/shared';
import { Bot, Cpu, Sparkles, Terminal, User } from 'lucide-react';
import { CollapsibleDiscussionCard } from './CollapsibleDiscussionCard';
import { extractRouterBadgeProps, RouterBadge } from './RouterBadge';

export interface UnifiedChatStreamProps {
  messages: readonly MessageRecord[];
  toolTraces?: readonly WsToolTraceEvent[];
  streamingByAgent?: Readonly<Record<string, string>>;
  agents?: readonly AgentProfile[];
  tasksById?: Readonly<Record<string, TaskRun>>;
  activeTaskId?: string | null;
  activeProjectName?: string | null;
  hasActiveThread?: boolean;
  simpleMode?: boolean;
  onSelectPrompt?: (prompt: string) => void;
}

const ONBOARDING_PROMPTS = [
  'Proje mimarisini özetle',
  '@backend API uç noktalarını incele ve eksikleri listele',
  '@qa Mevcut testleri çalıştır ve durum raporu çıkar',
] as const;

const SIMPLE_ONBOARDING_PROMPTS = [
  'Bu projede neler var, kısaca özetler misin?',
  '@backend Ana kod yapısını inceleyip özet çıkar',
  '/gorev README dosyasındaki kurulum adımlarını kontrol et ve eksikleri raporla',
] as const;

type StreamEntry =
  | { kind: 'main_message'; createdAt: number; order: number; message: MessageRecord }
  | {
      kind: 'discussion_group';
      createdAt: number;
      order: number;
      taskRunId: string | null;
      discussionMessages: MessageRecord[];
      toolTraces: WsToolTraceEvent[];
    };

function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString('tr-TR', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function messageToSyntheticTrace(msg: MessageRecord): WsToolTraceEvent {
  const meta = msg.metadata ?? {};
  const statusRaw = typeof meta.status === 'string' ? meta.status : 'completed';
  const status = (
    ['started', 'completed', 'failed', 'approval_required', 'denied'].includes(statusRaw)
      ? statusRaw
      : 'completed'
  ) as WsToolTraceEvent['status'];

  return {
    type: 'tool_trace',
    projectId: typeof meta.projectId === 'string' ? meta.projectId : 'local',
    threadId: msg.threadId,
    taskRunId: msg.taskRunId ?? undefined,
    subtaskId: msg.subtaskId ?? undefined,
    agentId: msg.senderAgentId ?? 'system',
    toolName: typeof meta.toolName === 'string' ? meta.toolName : 'tool',
    status,
    summary: msg.content,
    createdAt: msg.createdAt,
  };
}

/**
 * Single unified timeline rendering main chat messages interleaved chronologically with
 * collapsible internal discussion + tool-trace cards and live agent streaming previews.
 */
export function UnifiedChatStream({
  messages,
  toolTraces = [],
  streamingByAgent = {},
  agents = [],
  tasksById = {},
  activeTaskId = null,
  activeProjectName = null,
  hasActiveThread = true,
  simpleMode = false,
  onSelectPrompt,
}: UnifiedChatStreamProps) {
  const activeThreadId = messages[0]?.threadId ?? null;

  const relevantTraces = toolTraces.filter((trace) => {
    if (activeThreadId && trace.threadId && trace.threadId !== activeThreadId) {
      return activeTaskId !== null && trace.taskRunId === activeTaskId;
    }
    return true;
  });

  const activeStreams = Object.entries(streamingByAgent).filter(
    ([, text]) => typeof text === 'string' && text.length > 0,
  );

  if (
    messages.length === 0 &&
    relevantTraces.length === 0 &&
    activeStreams.length === 0
  ) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div className="max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-6">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-300">
            <Sparkles className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold text-slate-100">
              {simpleMode
                ? activeProjectName
                  ? `${activeProjectName} — Yerel Öğrenme Modu`
                  : 'Yerel AI Ofis — Öğrenme Modu'
                : activeProjectName
                  ? `${activeProjectName} — AI Ofis Sohbeti`
                  : 'Otonom AI Ofis'}
            </h2>
            <p className="text-xs leading-relaxed text-slate-400">
              {hasActiveThread
                ? simpleMode
                  ? 'Yalnızca yerel modellerle (API maliyeti olmadan) 3 farklı akışı deneyin: düz sohbet, @ajan doğrudan atama veya /gorev çoklu ajan planı.'
                  : 'Bir görev yazın; Yönlendirici isteğinizi doğrudan yanıtlar, ilgili uzmana aktarır veya Yönetici DAG planı başlatır. @etiket ile çalışan seçebilirsiniz.'
                : 'Başlamak için sol menüden bir proje ve sohbet seçin veya yeni sohbet oluşturun.'}
            </p>
          </div>

          {hasActiveThread && (
            <div className="flex flex-col gap-2 pt-1">
              {(simpleMode ? SIMPLE_ONBOARDING_PROMPTS : ONBOARDING_PROMPTS).map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => onSelectPrompt?.(prompt)}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-left text-xs text-slate-300 transition-colors hover:border-indigo-500/40 hover:bg-slate-900 hover:text-slate-100"
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const groupBuckets = new Map<
    string,
    {
      taskRunId: string | null;
      discussionMessages: MessageRecord[];
      toolTraces: WsToolTraceEvent[];
      minCreatedAt: number;
      order: number;
    }
  >();

  const ensureBucket = (taskRunId: string | null, createdAt: number, order: number) => {
    const key = taskRunId ?? '__ungrouped__';
    let bucket = groupBuckets.get(key);
    if (!bucket) {
      bucket = {
        taskRunId,
        discussionMessages: [],
        toolTraces: [],
        minCreatedAt: createdAt,
        order,
      };
      groupBuckets.set(key, bucket);
    } else if (createdAt < bucket.minCreatedAt) {
      bucket.minCreatedAt = createdAt;
    }
    return bucket;
  };

  const mainEntries: StreamEntry[] = [];
  messages.forEach((msg, index) => {
    if (msg.visibility === 'main_chat') {
      mainEntries.push({
        kind: 'main_message',
        createdAt: msg.createdAt,
        order: index,
        message: msg,
      });
      return;
    }

    const bucket = ensureBucket(msg.taskRunId, msg.createdAt, index);
    if (msg.visibility === 'internal_discussion') {
      bucket.discussionMessages.push(msg);
    } else if (msg.visibility === 'tool_trace') {
      bucket.toolTraces.push(messageToSyntheticTrace(msg));
    }
  });

  relevantTraces.forEach((trace, index) => {
    const bucket = ensureBucket(
      trace.taskRunId ?? null,
      trace.createdAt,
      messages.length + index,
    );
    bucket.toolTraces.push(trace);
  });

  const groupEntries: StreamEntry[] = Array.from(groupBuckets.values()).map((bucket) => ({
    kind: 'discussion_group',
    createdAt: bucket.minCreatedAt,
    order: bucket.order,
    taskRunId: bucket.taskRunId,
    discussionMessages: bucket.discussionMessages,
    toolTraces: bucket.toolTraces,
  }));

  const timeline = [...mainEntries, ...groupEntries].sort(
    (a, b) => a.createdAt - b.createdAt || a.order - b.order,
  );

  return (
    <div className="flex-1 space-y-3 overflow-y-auto p-4">
      {timeline.map((entry) => {
        if (entry.kind === 'discussion_group') {
          return (
            <CollapsibleDiscussionCard
              key={`group-${entry.taskRunId ?? 'none'}-${entry.order}`}
              taskRunId={entry.taskRunId}
              discussionMessages={entry.discussionMessages}
              toolTraces={entry.toolTraces}
              agents={agents}
            />
          );
        }

        const msg = entry.message;
        const senderAgent = msg.senderAgentId
          ? agents.find((a) => a.id === msg.senderAgentId)
          : undefined;
        const taskRun = msg.taskRunId ? tasksById[msg.taskRunId] ?? null : null;
        const badgeProps = extractRouterBadgeProps(msg, agents, taskRun);

        const isUser = msg.senderType === 'user';
        const isSystem = msg.senderType === 'system';

        return (
          <article
            key={msg.id}
            className={`rounded-xl border p-3.5 ${
              isUser
                ? 'ml-auto max-w-3xl border-indigo-500/30 bg-indigo-950/35'
                : isSystem
                  ? 'border-slate-800 bg-slate-900/60'
                  : 'max-w-4xl border-slate-800 bg-slate-900/90'
            }`}
          >
            <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-lg border ${
                    isUser
                      ? 'border-indigo-500/40 bg-indigo-500/20 text-indigo-300'
                      : isSystem
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  }`}
                >
                  {isUser ? (
                    <User className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : isSystem ? (
                    <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Bot className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </span>

                <span className="text-xs font-semibold text-slate-100">
                  {isUser
                    ? 'Sen'
                    : isSystem
                      ? 'Sistem'
                      : senderAgent?.name ?? 'Ajan'}
                </span>

                {senderAgent && (
                  <>
                    <span className="font-mono text-[11px] text-indigo-300">
                      {formatSlug(senderAgent.slug)}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      <Cpu className="h-2.5 w-2.5" aria-hidden="true" />
                      {senderAgent.provider} / {senderAgent.model}
                    </span>
                  </>
                )}

                {badgeProps && <RouterBadge {...badgeProps} />}
              </div>

              <time className="text-[11px] text-slate-500">
                {formatTime(msg.createdAt)}
              </time>
            </header>

            <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-200">
              {msg.content}
            </div>
          </article>
        );
      })}

      {activeStreams.map(([agentId, text]) => {
        const agent = agents.find((a) => a.id === agentId);
        return (
          <div
            key={`stream-${agentId}`}
            className="max-w-4xl rounded-xl border border-emerald-500/30 bg-slate-900/80 p-3.5"
          >
            <div className="mb-1.5 flex items-center gap-2">
              <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
              <span className="text-xs font-semibold text-emerald-300">
                {agent ? `${agent.name} (${formatSlug(agent.slug)})` : agentId}
              </span>
              <span className="text-[11px] text-slate-400">yazıyor...</span>
            </div>
            <p className="whitespace-pre-wrap text-sm text-slate-200">{text}</p>
          </div>
        );
      })}
    </div>
  );
}
