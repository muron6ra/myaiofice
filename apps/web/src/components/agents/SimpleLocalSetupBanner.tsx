'use client';

import { useEffect, useMemo, useState } from 'react';
import type {
  AgentProfile,
  CliAgentBackend,
  CliBackendStatus,
  OllamaDiscoveryResult,
  UpdateAgentInput,
} from '@myaioffice/shared';
import type { CreateAgentPayload } from '@/lib/api-client';
import {
  CheckCircle2,
  Cpu,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  Wand2,
} from 'lucide-react';

export interface SimpleLocalSetupBannerProps {
  projectId: string | null;
  agents: readonly AgentProfile[];
  cliBackends: readonly CliBackendStatus[];
  ollamaDiscovery: OllamaDiscoveryResult | null;
  onRefreshLocalEngines: () => Promise<void> | void;
  onUpdateAgent: (id: string, input: UpdateAgentInput) => Promise<AgentProfile>;
  onCreateAgent: (input: CreateAgentPayload) => Promise<AgentProfile>;
  onOpenAddCustomAgent: () => void;
}

type EngineOption =
  | { id: string; kind: 'ollama'; model: string; label: string }
  | { id: string; kind: 'cli_agent'; backend: CliAgentBackend; label: string };

const CLI_DISPLAY_NAMES: Record<CliAgentBackend, string> = {
  gemini: 'Gemini CLI (gemini)',
  codex: 'Codex CLI (codex)',
  claude: 'Claude Code (claude)',
  agy: 'Antigravity (agy)',
  custom: 'Özel CLI (custom)',
};

function normalizeSlug(slug: string): string {
  return slug.trim().replace(/^@+/, '').toLowerCase();
}

function buildAgentPatch(option: EngineOption): UpdateAgentInput {
  if (option.kind === 'ollama') {
    return {
      provider: 'ollama',
      model: option.model,
      cliConfig: null,
    };
  }
  return {
    provider: 'cli_agent',
    model: option.backend,
    cliConfig: {
      backend: option.backend,
      executionMode: 'hybrid',
      extraArgs: [],
      reuseSession: true,
    },
  };
}

/**
 * Simple Mode setup banner shown when no local agents are configured yet.
 * Discovers local Ollama models & installed CLI agents and configures the team in one click.
 */
export function SimpleLocalSetupBanner({
  projectId,
  agents,
  cliBackends,
  ollamaDiscovery,
  onRefreshLocalEngines,
  onUpdateAgent,
  onCreateAgent,
  onOpenAddCustomAgent,
}: SimpleLocalSetupBannerProps) {
  const installedClis = useMemo(
    () => cliBackends.filter((b) => b.installed),
    [cliBackends],
  );
  const ollamaModels = useMemo(
    () => ollamaDiscovery?.models ?? [],
    [ollamaDiscovery],
  );

  const engineOptions = useMemo<EngineOption[]>(() => {
    const list: EngineOption[] = [];
    for (const model of ollamaModels) {
      list.push({
        id: `ollama:${model.name}`,
        kind: 'ollama',
        model: model.name,
        label: `Ollama — ${model.name}`,
      });
    }
    for (const cli of installedClis) {
      list.push({
        id: `cli:${cli.backend}`,
        kind: 'cli_agent',
        backend: cli.backend,
        label: `CLI — ${CLI_DISPLAY_NAMES[cli.backend]}`,
      });
    }
    return list;
  }, [ollamaModels, installedClis]);

  const [selectedEngineId, setSelectedEngineId] = useState<string>('');
  const [refreshing, setRefreshing] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (engineOptions.length === 0) {
      if (selectedEngineId !== '') {
        setSelectedEngineId('');
      }
      return;
    }
    const stillExists = engineOptions.some((opt) => opt.id === selectedEngineId);
    if (!stillExists) {
      setSelectedEngineId(engineOptions[0]!.id);
    }
  }, [engineOptions, selectedEngineId]);

  const selectedOption =
    engineOptions.find((opt) => opt.id === selectedEngineId) ?? engineOptions[0] ?? null;

  const handleRefresh = async () => {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    setError(null);
    try {
      await onRefreshLocalEngines();
    } catch {
      // Handled safely
    } finally {
      setRefreshing(false);
    }
  };

  const handleOneClickSetup = async () => {
    if (!selectedOption || settingUp) {
      return;
    }
    setSettingUp(true);
    setError(null);

    try {
      const primaryPatch = buildAgentPatch(selectedOption);
      // When primary is a CLI backend and Ollama also has a local model, use fast Ollama for @router.
      const routerPatch: UpdateAgentInput =
        selectedOption.kind === 'cli_agent' && ollamaModels.length > 0
          ? {
              provider: 'ollama',
              model: ollamaModels[0]!.name,
              cliConfig: null,
            }
          : primaryPatch;

      const routerAgent = agents.find(
        (a) => a.roleKind === 'router' || normalizeSlug(a.slug) === 'router',
      );
      const managerAgent = agents.find(
        (a) => a.roleKind === 'manager' || normalizeSlug(a.slug) === 'manager',
      );
      const specialistAgent =
        agents.find(
          (a) => a.roleKind === 'specialist' && normalizeSlug(a.slug) === 'backend',
        ) ?? agents.find((a) => a.roleKind === 'specialist');

      if (routerAgent) {
        await onUpdateAgent(routerAgent.id, routerPatch);
      } else {
        await onCreateAgent({
          projectId: null,
          slug: '@router',
          name: 'Router',
          roleKind: 'router',
          systemPrompt:
            'Gelen kullanıcı mesajını analiz et; basit soruları doğrudan yanıtla, uzmanlık gerektirenleri ilgili yerel uzmana veya @manager ajanına aktar.',
          provider: routerPatch.provider!,
          model: routerPatch.model!,
          temperature: 0.1,
          maxContextTokens: 8000,
          builtinTools: [],
          mcpServerIds: [],
          isActive: true,
          cliConfig: routerPatch.cliConfig ?? null,
        });
      }

      if (managerAgent) {
        await onUpdateAgent(managerAgent.id, primaryPatch);
      } else {
        await onCreateAgent({
          projectId: null,
          slug: '@manager',
          name: 'Yönetici',
          roleKind: 'manager',
          systemPrompt:
            'Karmaşık ve çok adımlı görevleri alt görevlere ayırıp yerel uzmanlara dağıt.',
          provider: primaryPatch.provider!,
          model: primaryPatch.model!,
          temperature: 0.2,
          maxContextTokens: 16000,
          builtinTools: ['read_file', 'list_dir', 'search_files', 'ask_agent'],
          mcpServerIds: [],
          isActive: true,
          cliConfig: primaryPatch.cliConfig ?? null,
        });
      }

      if (specialistAgent) {
        await onUpdateAgent(specialistAgent.id, primaryPatch);
      } else {
        await onCreateAgent({
          projectId,
          slug: '@uzman',
          name: 'Yerel Uzman',
          roleKind: 'specialist',
          systemPrompt:
            'Projedeki dosyaları incele, analiz et ve verilen görevleri yerel modelle tamamla.',
          provider: primaryPatch.provider!,
          model: primaryPatch.model!,
          temperature: 0.2,
          maxContextTokens: 16000,
          builtinTools: [
            'read_file',
            'write_file',
            'edit_file',
            'list_dir',
            'search_files',
            'run_command',
          ],
          mcpServerIds: [],
          isActive: true,
          cliConfig: primaryPatch.cliConfig ?? null,
        });
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Yerel ekip kurulumu sırasında bir hata oluştu.',
      );
    } finally {
      setSettingUp(false);
    }
  };

  return (
    <section
      aria-label="Yerel Ekip Kurulumu"
      className="mx-4 mt-3 rounded-2xl border border-indigo-500/35 bg-gradient-to-br from-slate-900/95 via-slate-900 to-indigo-950/40 p-4 shadow-lg"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-100">
              Yerel Mod Hazır — Ücretsiz Yerel Ekibi Kurun
            </h2>
          </div>
          <p className="text-xs text-slate-400">
            Bu projede henüz yerel bir ajan tanımlı değil. Bilgisayarınızdaki Ollama modellerini
            veya kurulu CLI ajanlarını tek tıkla ekibe atayın.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={refreshing || settingUp}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/90 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-indigo-400 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Motorları Yenile</span>
        </button>
      </div>

      {/* Detected engines badges */}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-800 bg-slate-950/80 px-2.5 py-1 text-slate-300">
          <Cpu className="h-3 w-3 text-emerald-400" aria-hidden="true" />
          <span>
            Ollama:{' '}
            {ollamaDiscovery?.available
              ? `${ollamaModels.length} model bulundu`
              : ollamaModels.length > 0
                ? `${ollamaModels.length} model`
                : 'Çevrimdışı'}
          </span>
        </span>

        {installedClis.map((cli) => (
          <span
            key={cli.backend}
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-emerald-300"
          >
            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            <span>CLI: {cli.backend}</span>
          </span>
        ))}
      </div>

      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {error}
        </p>
      ) : null}

      {engineOptions.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <label
              htmlFor="simple-primary-engine"
              className="mb-1 block text-[11px] font-medium text-slate-300"
            >
              Birincil Yerel Motor Seçin
            </label>
            <select
              id="simple-primary-engine"
              value={selectedEngineId}
              onChange={(e) => setSelectedEngineId(e.target.value)}
              disabled={settingUp}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            >
              {engineOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            disabled={settingUp || !selectedOption}
            onClick={() => void handleOneClickSetup()}
            className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-md transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {settingUp ? 'Kuruluyor...' : 'Tek Tıkla Yerel Ekibi Kur'}
            </span>
          </button>
        </div>
      ) : (
        <div className="mt-3 space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-950/20 p-3">
          <div className="flex items-start gap-2">
            <Terminal className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
            <div className="space-y-1 text-xs text-amber-100/90">
              <p className="font-medium">
                Henüz çalışan bir Ollama sunucusu veya kurulu yerel CLI aracı algılanmadı.
              </p>
              <p className="text-[11px] text-slate-300">
                Başlamak için terminalde <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">ollama serve</code> ve{' '}
                <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">ollama pull qwen2.5-coder:7b</code> çalıştırın
                ya da <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">gemini</code> /{' '}
                <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">claude</code> /{' '}
                <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">codex</code> /{' '}
                <code className="rounded bg-slate-950 px-1 py-0.5 font-mono text-amber-300">agy</code> CLI araçlarından birini kurun.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenAddCustomAgent}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-indigo-500/50 hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
            <span>Manuel Yerel Ajan Ekle</span>
          </button>
        </div>
      )}
    </section>
  );
}
