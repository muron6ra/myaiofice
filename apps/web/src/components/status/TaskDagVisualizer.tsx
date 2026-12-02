'use client';

import type { AgentProfile, SubtaskNode, SubtaskStatus, TaskRun } from '@myaioffice/shared';
import {
  AlertOctagon,
  Bot,
  CheckCircle2,
  Clock,
  FolderGit2,
  GitFork,
  Loader2,
  PauseCircle,
  XCircle,
} from 'lucide-react';

/** Props for the TaskRun DAG and subtask execution visualizer. */
export interface TaskDagVisualizerProps {
  /** Active TaskRun associated with the subtask graph; renders empty guidance when null. */
  taskRun: TaskRun | null;
  /** Subtask DAG nodes belonging to the active TaskRun. */
  subtasks: SubtaskNode[];
  /** Optional list of agents used to resolve human-friendly @slug badges. */
  agents?: AgentProfile[];
}

const SUBTASK_STATUS_STYLES: Record<SubtaskStatus, string> = {
  PENDING: 'border-slate-700 bg-slate-800/90 text-slate-300',
  READY: 'border-indigo-500/40 bg-indigo-950/50 text-indigo-300',
  RUNNING: 'border-sky-500/50 bg-sky-950/50 text-sky-300',
  COMPLETED: 'border-emerald-500/45 bg-emerald-950/45 text-emerald-300',
  BLOCKED: 'border-amber-500/50 bg-amber-950/50 text-amber-300',
  FAILED: 'border-rose-500/50 bg-rose-950/50 text-rose-300',
};

function renderStatusIcon(status: SubtaskStatus) {
  switch (status) {
    case 'COMPLETED':
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />;
    case 'RUNNING':
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />;
    case 'FAILED':
      return <XCircle className="h-3.5 w-3.5 text-rose-400" />;
    case 'BLOCKED':
      return <PauseCircle className="h-3.5 w-3.5 text-amber-400" />;
    default:
      return <Clock className="h-3.5 w-3.5 text-slate-400" />;
  }
}

/**
 * Computes topological layer depth for each SubtaskNode while guarding
 * against cycles or missing parent IDs.
 */
function buildDagLayers(subtasks: SubtaskNode[]): SubtaskNode[][] {
  const byId = new Map<string, SubtaskNode>(subtasks.map((s) => [s.id, s]));
  const depthMemo = new Map<string, number>();

  function getDepth(id: string, visiting: Set<string>): number {
    if (depthMemo.has(id)) {
      return depthMemo.get(id)!;
    }
    if (visiting.has(id)) {
      return 0;
    }
    const node = byId.get(id);
    if (!node || node.dependsOnIds.length === 0) {
      depthMemo.set(id, 0);
      return 0;
    }

    visiting.add(id);
    let maxParentDepth = -1;
    for (const depId of node.dependsOnIds) {
      if (byId.has(depId)) {
        maxParentDepth = Math.max(maxParentDepth, getDepth(depId, visiting));
      } else {
        maxParentDepth = Math.max(maxParentDepth, 0);
      }
    }
    visiting.delete(id);

    const depth = maxParentDepth + 1;
    depthMemo.set(id, depth);
    return depth;
  }

  const layersMap = new Map<number, SubtaskNode[]>();
  for (const node of subtasks) {
    const depth = getDepth(node.id, new Set());
    const bucket = layersMap.get(depth) ?? [];
    bucket.push(node);
    layersMap.set(depth, bucket);
  }

  return Array.from(layersMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, nodes]) => nodes);
}

/**
 * Renders the active TaskRun's DAG subtasks grouped by dependency layer,
 * showing agent assignments, dependency tags, isolated worktree paths,
 * identical-failure warnings, and execution statuses.
 */
export function TaskDagVisualizer({ taskRun, subtasks, agents = [] }: TaskDagVisualizerProps) {
  const agentById = new Map<string, AgentProfile>(agents.map((a) => [a.id, a]));
  const subtaskById = new Map<string, SubtaskNode>(subtasks.map((s) => [s.id, s]));
  const completedCount = subtasks.filter((s) => s.status === 'COMPLETED').length;
  const layers = buildDagLayers(subtasks);

  return (
    <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/80 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitFork className="h-4 w-4 text-indigo-400" />
          <h2 className="text-sm font-semibold text-slate-100">Görev DAG Akışı</h2>
        </div>
        {subtasks.length > 0 ? (
          <span className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-[11px] text-slate-300">
            {completedCount} / {subtasks.length} tamamlandı
          </span>
        ) : null}
      </div>

      {!taskRun ? (
        <p className="rounded-lg border border-dashed border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-400">
          Alt görev grafiğini görmek için aktif bir görev seçin.
        </p>
      ) : subtasks.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-400">
          Bu görev için henüz DAG alt görevi planlanmadı (doğrudan uzman yürütmesi veya planlama
          aşamasında).
        </p>
      ) : (
        <div className="space-y-3">
          {layers.map((layerNodes, layerIdx) => (
            <div key={`layer-${layerIdx}`} className="space-y-2">
              <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-slate-500">
                <span>Aşama {layerIdx + 1}</span>
                <div className="h-px flex-1 bg-slate-800" />
              </div>

              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {layerNodes.map((node) => {
                  const agent = agentById.get(node.assignedAgentId);
                  const agentLabel = agent ? `@${agent.slug.replace(/^@/, '')}` : node.assignedAgentId;

                  return (
                    <article
                      key={node.id}
                      className="flex flex-col justify-between gap-2.5 rounded-lg border border-slate-800 bg-slate-950/75 p-3"
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="text-xs font-semibold leading-snug text-slate-100">
                            {node.title}
                          </h3>
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                              SUBTASK_STATUS_STYLES[node.status]
                            }`}
                          >
                            {renderStatusIcon(node.status)}
                            <span>{node.status}</span>
                          </span>
                        </div>

                        {node.acceptanceCriteria ? (
                          <p className="text-[11px] leading-relaxed text-slate-400">
                            {node.acceptanceCriteria}
                          </p>
                        ) : null}
                      </div>

                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-950/35 px-2 py-0.5 font-mono text-[11px] text-indigo-200"
                            title={agent?.name ?? node.assignedAgentId}
                          >
                            <Bot className="h-3 w-3 text-indigo-400" />
                            <span>{agentLabel}</span>
                          </span>

                          {node.worktreePath ? (
                            <span
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                              title={node.worktreePath}
                            >
                              <FolderGit2 className="h-3 w-3 shrink-0 text-cyan-400" />
                              <span className="truncate">{node.worktreePath}</span>
                            </span>
                          ) : null}

                          {node.identicalFailureCount > 0 ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/50 bg-rose-950/45 px-2 py-0.5 text-[10px] font-semibold text-rose-200">
                              <AlertOctagon className="h-3 w-3 text-rose-400" />
                              <span>Tekrarlayan Hata: {node.identicalFailureCount}x</span>
                            </span>
                          ) : null}
                        </div>

                        {node.dependsOnIds.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1 text-[11px]">
                            <span className="text-slate-500">Bağımlılıklar:</span>
                            {node.dependsOnIds.map((depId) => {
                              const parent = subtaskById.get(depId);
                              return (
                                <span
                                  key={depId}
                                  data-dependency-id={depId}
                                  className="rounded border border-slate-700/80 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300"
                                >
                                  {parent ? parent.title : depId}
                                </span>
                              );
                            })}
                          </div>
                        ) : null}

                        {node.resultSummary ? (
                          <p className="rounded border border-slate-800/80 bg-slate-900/70 px-2 py-1.5 text-[11px] text-slate-300">
                            {node.resultSummary}
                          </p>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
