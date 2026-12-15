'use client';

import type {
  AgentProfile,
  MessageRecord,
  SubtaskNode,
  TaskRun,
  WsToolTraceEvent,
} from '@myaioffice/shared';
import {
  Activity,
  ArrowDown,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  GitBranch,
  MessageSquare,
  Wrench,
} from 'lucide-react';
import { extractRouterBadgeProps } from '@/components/chat/RouterBadge';

/** Props for the Simple Mode live orchestrator flow & learning inspector. */
export interface AgentFlowInspectorProps {
  messages: readonly MessageRecord[];
  toolTraces?: readonly WsToolTraceEvent[];
  streamingByAgent?: Readonly<Record<string, string>>;
  agents?: readonly AgentProfile[];
  activeTask?: TaskRun | null;
  activeSubtasks?: readonly SubtaskNode[];
}

const TOOL_LABELS_TR: Record<string, string> = {
  read_file: 'Dosya Okuma',
  write_file: 'Dosya Düzenleme',
  edit_file: 'Dosya Düzenleme',
  run_command: 'Komut Çalıştırma',
  run_shell: 'Komut Çalıştırma',
  ask_agent: 'Ajanlar Arası Danışma',
  search_files: 'Proje Tarama',
  list_dir: 'Proje Tarama',
};

const TRACE_STATUS_LABELS_TR: Record<WsToolTraceEvent['status'], string> = {
  started: 'Çalışıyor',
  completed: 'Tamamlandı',
  failed: 'Başarısız',
  approval_required: 'Onay Bekliyor',
  denied: 'Engellendi',
};

const SUBTASK_STATUS_LABELS_TR: Record<SubtaskNode['status'], string> = {
  PENDING: 'Sırada',
  READY: 'Hazır',
  RUNNING: 'Çalışıyor',
  COMPLETED: 'Tamamlandı',
  BLOCKED: 'Engellendi',
  FAILED: 'Başarısız',
};

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function formatLocalEngineBadge(agent: AgentProfile): string {
  if (agent.provider === 'ollama') {
    return `Ollama • ${agent.model}`;
  }
  if (agent.provider === 'cli_agent') {
    const backend = agent.cliConfig?.backend ?? agent.model;
    return `CLI: ${backend}`;
  }
  return `${agent.provider} • ${agent.model}`;
}

function detectUserInputMode(
  msg: MessageRecord,
): { modeLabel: string; preview: string } {
  const content = msg.content.trim();
  const preview = content.length > 120 ? `${content.slice(0, 117)}...` : content;

  if (/^\/g[oö]rev\b/i.test(content)) {
    return { modeLabel: '/gorev Çoklu Ajan Görevi', preview };
  }

  const hasMention = /(?:^|[\s(\["'])@([a-z0-9][a-z0-9_-]*)/i.test(content);
  const metaTarget =
    typeof msg.metadata?.targetAgentSlug === 'string' && msg.metadata.targetAgentSlug.length > 0;
  if (hasMention || metaTarget) {
    return { modeLabel: '@etiket Doğrudan Atama', preview };
  }

  return { modeLabel: 'Sohbet', preview };
}

function resolveRoutingSummary(
  messages: readonly MessageRecord[],
  agents: readonly AgentProfile[],
  activeTask: TaskRun | null | undefined,
): { title: string; explanation: string; tone: 'emerald' | 'indigo' | 'amber' | 'slate' } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    const badge = extractRouterBadgeProps(msg, agents, activeTask);
    if (!badge) {
      continue;
    }

    const route = (badge.route ?? '').toUpperCase();
    const targetSlug = badge.targetAgentSlug ? formatSlug(badge.targetAgentSlug) : null;

    if (route === 'ESCALATE_MANAGER') {
      return {
        title: '@manager (Yönetici DAG Planı)',
        explanation:
          'İstek çok adımlı olduğu için @router görevi @manager ajanına yükseltti; yönetici alt görev planı oluşturur.',
        tone: 'amber',
      };
    }

    if (route === 'ASSIGN_SPECIALIST') {
      if (badge.usedRouterLlm === false) {
        return {
          title: targetSlug ? `${targetSlug} Doğrudan Atandı` : 'Uzmana Doğrudan Atandı',
          explanation:
            'Mesajda @etiket kullandığınız için @router LLM maliyeti olmadan doğrudan seçtiğiniz yerel uzmana aktarıldı.',
          tone: 'emerald',
        };
      }
      return {
        title: targetSlug ? `@router → ${targetSlug}` : '@router Uzmana Yönlendirdi',
        explanation:
          badge.reason ??
          'Router talebi inceledi ve konuya en uygun yerel uzman ajanı görevlendirdi.',
        tone: 'indigo',
      };
    }

    if (route === 'DIRECT_REPLY') {
      return {
        title: '@router Doğrudan Yanıtladı',
        explanation:
          badge.reason ??
          'Kısa soru veya sohbet mesajı olduğu için uzman çağırmadan @router doğrudan yanıt üretti.',
        tone: 'slate',
      };
    }
  }

  const decisions = activeTask?.workingState?.decisions ?? [];
  if (decisions.length > 0) {
    const first = String(decisions[0]);
    if (first.startsWith('Escalated to manager')) {
      return {
        title: '@manager (Yönetici DAG Planı)',
        explanation: 'Çok adımlı görev @manager tarafından alt görevlere bölündü.',
        tone: 'amber',
      };
    }
    if (first.startsWith('Routed directly to ')) {
      return {
        title: 'Uzmana Doğrudan Atandı',
        explanation: first,
        tone: 'emerald',
      };
    }
  }

  if (activeTask?.status === 'ROUTING') {
    return {
      title: '@router Karar Veriyor...',
      explanation: 'Kullanıcı mesajı analiz edilerek uygun akış seçiliyor.',
      tone: 'indigo',
    };
  }

  return {
    title: 'Karar Bekleniyor',
    explanation:
      'Mesaj gönderdiğinizde @router doğrudan yanıtlama, uzmana devir veya @manager planı kararını burada gösterir.',
    tone: 'slate',
  };
}

function resolveOutcomeStatus(
  activeTask: TaskRun | null | undefined,
  activeSubtasks: readonly SubtaskNode[],
  streamingByAgent: Readonly<Record<string, string>>,
  messages: readonly MessageRecord[],
): { label: string; tone: 'emerald' | 'sky' | 'amber' | 'rose' | 'slate' } {
  const isStreaming = Object.values(streamingByAgent).some((txt) => txt.length > 0);
  const hasRunningSubtask = activeSubtasks.some((s) => s.status === 'RUNNING');

  if (
    isStreaming ||
    hasRunningSubtask ||
    activeTask?.status === 'QUEUED' ||
    activeTask?.status === 'ROUTING' ||
    activeTask?.status === 'PLANNING' ||
    activeTask?.status === 'RUNNING' ||
    activeTask?.status === 'DISCUSSING'
  ) {
    return { label: 'Çalışıyor', tone: 'sky' };
  }

  if (
    activeTask?.status === 'APPROVAL_REQUIRED' ||
    activeTask?.status === 'BLOCKED_ON_USER'
  ) {
    return { label: 'Onay Bekliyor', tone: 'amber' };
  }

  if (activeTask?.status === 'COMPLETED') {
    return { label: 'Tamamlandı', tone: 'emerald' };
  }

  if (activeTask?.status === 'FAILED' || activeTask?.status === 'CIRCUIT_BROKEN') {
    return { label: 'Durduruldu', tone: 'rose' };
  }

  const lastMainMsg = [...messages]
    .reverse()
    .find((m) => m.visibility === 'main_chat');
  if (lastMainMsg?.senderType === 'agent') {
    return { label: 'Yanıtlandı', tone: 'emerald' };
  }

  return { label: 'Hazır', tone: 'slate' };
}

function toHumanToolLabel(toolName: string): string {
  return TOOL_LABELS_TR[toolName] ?? toolName;
}

/**
 * Live 4-step orchestrator flow inspector for Simple Mode, helping users observe
 * how user prompts, @router decisions, local agents/tools, and final outcomes work.
 */
export function AgentFlowInspector({
  messages,
  toolTraces = [],
  streamingByAgent = {},
  agents = [],
  activeTask = null,
  activeSubtasks = [],
}: AgentFlowInspectorProps) {
  const latestUserMessage = [...messages]
    .reverse()
    .find((m) => m.senderType === 'user');
  const inputInfo = latestUserMessage ? detectUserInputMode(latestUserMessage) : null;
  const routingInfo = resolveRoutingSummary(messages, agents, activeTask);
  const outcome = resolveOutcomeStatus(
    activeTask,
    activeSubtasks,
    streamingByAgent,
    messages,
  );

  // Active local agents from streaming or running subtasks
  const activeAgentIds = new Set<string>();
  for (const [agentId, text] of Object.entries(streamingByAgent)) {
    if (text.length > 0) {
      activeAgentIds.add(agentId);
    }
  }
  for (const sub of activeSubtasks) {
    if (sub.status === 'RUNNING') {
      activeAgentIds.add(sub.assignedAgentId);
    }
  }

  const activeAgentsList = Array.from(activeAgentIds)
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is AgentProfile => Boolean(a));

  const lastRespondingAgent = (() => {
    if (activeAgentsList.length > 0) {
      return null;
    }
    const lastAgentMsg = [...messages]
      .reverse()
      .find((m) => m.senderType === 'agent' && m.senderAgentId);
    if (!lastAgentMsg?.senderAgentId) {
      return null;
    }
    return agents.find((a) => a.id === lastAgentMsg.senderAgentId) ?? null;
  })();

  // Combine WS tool traces with persisted tool_trace messages cleanly
  const combinedTraces: WsToolTraceEvent[] = [...toolTraces];
  for (const msg of messages) {
    if (msg.visibility !== 'tool_trace') {
      continue;
    }
    const meta = msg.metadata ?? {};
    const toolName = typeof meta.toolName === 'string' ? meta.toolName : 'tool';
    const statusRaw = typeof meta.status === 'string' ? meta.status : 'completed';
    const status = (
      ['started', 'completed', 'failed', 'approval_required', 'denied'].includes(statusRaw)
        ? statusRaw
        : 'completed'
    ) as WsToolTraceEvent['status'];

    const duplicate = combinedTraces.some(
      (t) =>
        t.toolName === toolName &&
        t.createdAt === msg.createdAt &&
        t.summary === msg.content,
    );
    if (!duplicate) {
      combinedTraces.push({
        type: 'tool_trace',
        projectId: typeof meta.projectId === 'string' ? meta.projectId : 'local',
        threadId: msg.threadId,
        taskRunId: msg.taskRunId ?? undefined,
        subtaskId: msg.subtaskId ?? undefined,
        agentId: msg.senderAgentId ?? 'system',
        toolName,
        status,
        summary: msg.content,
        createdAt: msg.createdAt,
      });
    }
  }
  const recentTraces = combinedTraces
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);

  const outcomeToneClass =
    outcome.tone === 'emerald'
      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
      : outcome.tone === 'sky'
        ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
        : outcome.tone === 'amber'
          ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
          : outcome.tone === 'rose'
            ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
            : 'border-slate-700 bg-slate-800/80 text-slate-300';

  return (
    <div className="space-y-4">
      <section
        aria-label="Orkestratör Akışı — Ajan Mantığı"
        className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/75 p-3.5"
      >
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-indigo-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Orkestratör Akışı — Ajan Mantığı
            </h2>
          </div>
          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${outcomeToneClass}`}>
            {outcome.label}
          </span>
        </header>

        {/* Step 1: User Input */}
        <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
              <MessageSquare className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
              <span>1. Girdi (Kullanıcı Mesajı)</span>
            </span>
            {inputInfo ? (
              <span className="rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">
                {inputInfo.modeLabel}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {inputInfo ? inputInfo.preview : 'Henüz kullanıcı mesajı gönderilmedi.'}
          </p>
        </div>

        <div className="flex justify-center" aria-hidden="true">
          <ArrowDown className="h-3.5 w-3.5 text-slate-600" />
        </div>

        {/* Step 2: Router Decision */}
        <div className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
              <GitBranch className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
              <span>2. Yönlendirme (@router)</span>
            </span>
            <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] font-medium text-slate-200">
              {routingInfo.title}
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {routingInfo.explanation}
          </p>
        </div>

        <div className="flex justify-center" aria-hidden="true">
          <ArrowDown className="h-3.5 w-3.5 text-slate-600" />
        </div>

        {/* Step 3: Local Agent & Tools */}
        <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/80 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
              <Bot className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>3. Yerel Ajan &amp; Araçlar</span>
            </span>
          </div>

          {activeAgentsList.length > 0 ? (
            <div className="space-y-1">
              {activeAgentsList.map((agent) => (
                <div
                  key={agent.id}
                  className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1"
                >
                  <span className="text-[11px] font-medium text-emerald-200">
                    {agent.name} ({formatSlug(agent.slug)})
                  </span>
                  <span className="inline-flex items-center gap-1 rounded bg-slate-950/80 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                    <Cpu className="h-2.5 w-2.5" aria-hidden="true" />
                    {formatLocalEngineBadge(agent)}
                  </span>
                </div>
              ))}
            </div>
          ) : lastRespondingAgent ? (
            <div className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-slate-800 bg-slate-900/70 px-2 py-1">
              <span className="text-[11px] text-slate-300">
                Son çalışan: {lastRespondingAgent.name} ({formatSlug(lastRespondingAgent.slug)})
              </span>
              <span className="inline-flex items-center gap-1 rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                <Cpu className="h-2.5 w-2.5" aria-hidden="true" />
                {formatLocalEngineBadge(lastRespondingAgent)}
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500">Şu an çalışan yerel ajan yok.</p>
          )}

          {activeSubtasks.length > 0 ? (
            <div className="space-y-1 border-t border-slate-800/80 pt-1.5">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Alt Görevler ({activeSubtasks.length})
              </p>
              {activeSubtasks.map((sub) => {
                const assignee = agents.find((a) => a.id === sub.assignedAgentId);
                return (
                  <div
                    key={sub.id}
                    className="flex items-center justify-between gap-2 text-[11px] text-slate-300"
                  >
                    <span className="truncate">
                      {assignee ? `${formatSlug(assignee.slug)}: ` : ''}
                      {sub.title}
                    </span>
                    <span className="shrink-0 rounded bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-400">
                      {SUBTASK_STATUS_LABELS_TR[sub.status]}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}

          {recentTraces.length > 0 ? (
            <div className="space-y-1 border-t border-slate-800/80 pt-1.5">
              <p className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                <Wrench className="h-3 w-3" aria-hidden="true" />
                <span>Kullanılan Araçlar</span>
              </p>
              <ul className="space-y-1">
                {recentTraces.map((trace, idx) => (
                  <li
                    key={`${trace.toolName}-${trace.createdAt}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded bg-slate-900/70 px-2 py-1 text-[11px]"
                  >
                    <span className="truncate text-slate-200">
                      {toHumanToolLabel(trace.toolName)}
                    </span>
                    <span className="shrink-0 text-[10px] text-slate-400">
                      {TRACE_STATUS_LABELS_TR[trace.status]}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <div className="flex justify-center" aria-hidden="true">
          <ArrowDown className="h-3.5 w-3.5 text-slate-600" />
        </div>

        {/* Step 4: Outcome */}
        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/80 p-2.5">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
            {outcome.label === 'Çalışıyor' ? (
              <Clock className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            )}
            <span>4. Sonuç</span>
          </span>
          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${outcomeToneClass}`}>
            {outcome.label}
          </span>
        </div>
      </section>

      {/* 3 Core Commands Learning Guide */}
      <section
        aria-label="3 Temel Komut"
        className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/60 p-3.5"
      >
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          3 Temel Komut
        </h3>
        <ul className="space-y-1.5 text-[11px] text-slate-400">
          <li className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5">
            <span className="font-mono font-semibold text-indigo-300">Düz mesaj</span>
            <span className="mx-1.5 text-slate-600">→</span>
            <span>@router karar verir (yanıtlar veya uzmana aktarır)</span>
          </li>
          <li className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5">
            <span className="font-mono font-semibold text-emerald-300">@ajan mesaj</span>
            <span className="mx-1.5 text-slate-600">→</span>
            <span>Doğrudan o yerel modele gider</span>
          </li>
          <li className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5">
            <span className="font-mono font-semibold text-amber-300">/gorev ...</span>
            <span className="mx-1.5 text-slate-600">→</span>
            <span>Yönetici plan yapıp uzmanlara dağıtır</span>
          </li>
        </ul>
      </section>
    </div>
  );
}
