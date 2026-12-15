'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CLI_AGENT_BACKENDS,
  CLI_EFFORT_LEVELS,
  CLI_EXECUTION_MODES,
  CreateAgentInputSchema,
  LLM_PROVIDERS,
  LOCAL_LLM_PROVIDERS,
  ROLE_KINDS,
  UpdateAgentInputSchema,
  type AgentProfile,
  type CliAgentBackend,
  type CliAgentConfig,
  type CliBackendStatus,
  type CliEffortLevel,
  type CliExecutionMode,
  type CreateAgentInput,
  type LlmProvider,
  type McpServerConfig,
  type OllamaModelInfo,
  type RoleKind,
  type UpdateAgentInput,
} from '@myaioffice/shared';
import { ChevronDown, ChevronRight, Terminal, Trash2, X } from 'lucide-react';

export interface ModelRoleEditorModalProps {
  isOpen: boolean;
  agent?: AgentProfile | null;
  projectId?: string | null;
  mcpServers: readonly McpServerConfig[];
  cliBackends?: readonly CliBackendStatus[];
  localOnly?: boolean;
  ollamaModels?: readonly OllamaModelInfo[];
  onClose: () => void;
  onSave: (payload: CreateAgentInput | UpdateAgentInput) => Promise<void> | void;
  onDelete?: (agentId: string) => Promise<void> | void;
}

const PROVIDER_LABELS: Record<LlmProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  ollama: 'Ollama (Yerel)',
  cli_agent: 'Yerel CLI Ajanı',
};

const CLI_BACKEND_LABELS: Record<CliAgentBackend, string> = {
  agy: 'Antigravity (agy)',
  gemini: 'Gemini CLI (gemini)',
  claude: 'Claude Code (claude)',
  codex: 'Codex CLI (codex)',
  custom: 'Özel Komut (custom)',
};

const CLI_EXECUTION_MODE_LABELS: Record<CliExecutionMode, string> = {
  hybrid: 'Hibrit Köprü (Varsayılan — PolicyGate & Hafıza)',
  autonomous_subprocess: 'Tam Otonom Alt Süreç (İzole Worktree)',
};

const CLI_EFFORT_LABELS: Record<CliEffortLevel, string> = {
  low: 'Düşük (low)',
  medium: 'Orta (medium)',
  high: 'Yüksek (high)',
  xhigh: 'Çok Yüksek (xhigh)',
  max: 'Maksimum (max)',
};

const ROLE_LABELS: Record<RoleKind, string> = {
  router: 'Router',
  manager: 'Yönetici',
  specialist: 'Uzman',
};

const MODEL_PRESETS: Record<LlmProvider, readonly string[]> = {
  openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3-mini'],
  anthropic: [
    'claude-sonnet-4-20250514',
    'claude-3-7-sonnet-latest',
    'claude-3-5-sonnet-latest',
    'claude-3-5-haiku-latest',
  ],
  google: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
  openrouter: [
    'anthropic/claude-sonnet-4',
    'openai/gpt-4o',
    'google/gemini-2.5-pro',
    'deepseek/deepseek-r1',
  ],
  ollama: ['qwen2.5-coder:14b', 'llama3.3:70b', 'deepseek-r1:14b', 'mistral:7b'],
  cli_agent: [],
};

const BUILTIN_TOOL_OPTIONS: readonly string[] = [
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'search_files',
  'run_command',
  'ask_agent',
  'propose_plan_update',
  'report_blocker',
  'complete_subtask',
  'request_external_action',
];

function stringArrayEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((val, idx) => val === sortedB[idx]);
}

function tokenizeCliArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length && raw[i + 1] === quote) {
        current += quote;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    args.push(current);
  }

  return args;
}

function formatCliArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0 || /[\s"']/.test(arg)) {
        return `"${arg.replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

function cliConfigEquals(
  a: CliAgentConfig | null | undefined,
  b: CliAgentConfig | null | undefined,
): boolean {
  const normA = a ?? null;
  const normB = b ?? null;
  if (normA === null && normB === null) {
    return true;
  }
  if (normA === null || normB === null) {
    return false;
  }
  return (
    normA.backend === normB.backend &&
    normA.executionMode === normB.executionMode &&
    normA.reuseSession === normB.reuseSession &&
    (normA.command ?? undefined) === (normB.command ?? undefined) &&
    (normA.subModel ?? undefined) === (normB.subModel ?? undefined) &&
    (normA.effort ?? undefined) === (normB.effort ?? undefined) &&
    normA.extraArgs.length === normB.extraArgs.length &&
    normA.extraArgs.every((arg, idx) => arg === normB.extraArgs[idx])
  );
}

function isCoreAgent(agent: AgentProfile): boolean {
  const norm = agent.slug.trim().replace(/^@+/, '').toLowerCase();
  return (
    agent.roleKind === 'router' ||
    agent.roleKind === 'manager' ||
    norm === 'router' ||
    norm === 'manager'
  );
}

/**
 * Modal for creating a new AI office employee or hot-swapping an existing agent's
 * provider, model, prompt, context window, and tool permissions.
 */
export function ModelRoleEditorModal({
  isOpen,
  agent = null,
  projectId = null,
  mcpServers,
  cliBackends = [],
  localOnly = false,
  ollamaModels = [],
  onClose,
  onSave,
  onDelete,
}: ModelRoleEditorModalProps) {
  const isEditing = Boolean(agent);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [roleKind, setRoleKind] = useState<RoleKind>('specialist');
  const [provider, setProvider] = useState<LlmProvider>('openai');
  const [model, setModel] = useState('gpt-4o');
  const [cliBackend, setCliBackend] = useState<CliAgentBackend>('agy');
  const [cliExecutionMode, setCliExecutionMode] = useState<CliExecutionMode>('hybrid');
  const [cliReuseSession, setCliReuseSession] = useState(true);
  const [cliSubModel, setCliSubModel] = useState('');
  const [cliEffort, setCliEffort] = useState<CliEffortLevel | ''>('');
  const [cliCommand, setCliCommand] = useState('');
  const [cliExtraArgs, setCliExtraArgs] = useState('');
  const [showAdvancedCli, setShowAdvancedCli] = useState(false);
  const [temperature, setTemperature] = useState('0.2');
  const [maxContextTokens, setMaxContextTokens] = useState('32000');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [builtinTools, setBuiltinTools] = useState<string[]>([
    'read_file',
    'write_file',
    'edit_file',
    'list_dir',
    'run_command',
    'ask_agent',
    'report_blocker',
    'complete_subtask',
  ]);
  const [mcpServerIds, setMcpServerIds] = useState<string[]>([]);
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setError(null);
    if (agent) {
      const cfg = agent.cliConfig ?? null;
      setName(agent.name);
      setSlug(agent.slug);
      setRoleKind(agent.roleKind);
      setProvider(agent.provider);
      setModel(agent.model);
      setCliBackend(cfg?.backend ?? 'agy');
      setCliExecutionMode(cfg?.executionMode ?? 'hybrid');
      setCliReuseSession(cfg?.reuseSession ?? true);
      setCliSubModel(cfg?.subModel ?? '');
      setCliEffort(cfg?.effort ?? '');
      setCliCommand(cfg?.command ?? '');
      setCliExtraArgs(cfg?.extraArgs ? formatCliArgs(cfg.extraArgs) : '');
      setShowAdvancedCli(
        Boolean(cfg?.command || (cfg?.extraArgs && cfg.extraArgs.length > 0)),
      );
      setTemperature(String(agent.temperature));
      setMaxContextTokens(String(agent.maxContextTokens));
      setSystemPrompt(agent.systemPrompt);
      setBuiltinTools([...agent.builtinTools]);
      setMcpServerIds([...agent.mcpServerIds]);
      setIsActive(agent.isActive);
    } else {
      setName('');
      setSlug('');
      setRoleKind('specialist');
      if (localOnly) {
        const installedCli = cliBackends.find((item) => item.installed)?.backend;
        const hasOllama = ollamaModels.length > 0;
        if (installedCli && !hasOllama) {
          setProvider('cli_agent');
          setCliBackend(installedCli);
          setModel(installedCli);
        } else {
          setProvider('ollama');
          setCliBackend(installedCli ?? 'agy');
          setModel(ollamaModels[0]?.name ?? MODEL_PRESETS.ollama[0] ?? 'qwen2.5-coder:14b');
        }
      } else {
        setProvider('openai');
        setModel('gpt-4o');
        setCliBackend('agy');
      }
      setCliExecutionMode('hybrid');
      setCliReuseSession(true);
      setCliSubModel('');
      setCliEffort('');
      setCliCommand('');
      setCliExtraArgs('');
      setShowAdvancedCli(false);
      setTemperature('0.2');
      setMaxContextTokens('32000');
      setSystemPrompt('');
      setBuiltinTools([
        'read_file',
        'write_file',
        'edit_file',
        'list_dir',
        'run_command',
        'ask_agent',
        'report_blocker',
        'complete_subtask',
      ]);
      setMcpServerIds([]);
      setIsActive(true);
    }
  }, [agent, isOpen, localOnly]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, busy, onClose]);

  const presets = useMemo(() => {
    if (provider === 'ollama' && ollamaModels.length > 0) {
      const merged = ollamaModels.map((m) => m.name);
      for (const fallback of MODEL_PRESETS.ollama) {
        if (!merged.includes(fallback)) {
          merged.push(fallback);
        }
      }
      return merged;
    }
    return MODEL_PRESETS[provider] ?? [];
  }, [provider, ollamaModels]);

  if (!isOpen) {
    return null;
  }

  const toggleItem = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  const handleProviderChange = (nextProvider: LlmProvider) => {
    const prevProvider = provider;
    setProvider(nextProvider);

    const trimmedModel = model.trim();
    if (nextProvider === 'cli_agent') {
      const isPreviousPreset =
        prevProvider !== 'cli_agent' && MODEL_PRESETS[prevProvider].includes(trimmedModel);
      if (!trimmedModel || isPreviousPreset || prevProvider !== 'cli_agent') {
        setModel(cliBackend);
      }
      return;
    }

    if (!trimmedModel || CLI_AGENT_BACKENDS.includes(trimmedModel as CliAgentBackend)) {
      const defaultPreset = MODEL_PRESETS[nextProvider][0];
      if (defaultPreset) {
        setModel(defaultPreset);
      }
    }
  };

  const handleCliBackendChange = (nextBackend: CliAgentBackend) => {
    const prevBackend = cliBackend;
    setCliBackend(nextBackend);
    const trimmedModel = model.trim();
    if (
      !trimmedModel ||
      trimmedModel === prevBackend ||
      CLI_AGENT_BACKENDS.includes(trimmedModel as CliAgentBackend)
    ) {
      setModel(nextBackend);
    }
  };

  const selectedBackendStatus = cliBackends.find((item) => item.backend === cliBackend);
  const isSelectedBackendInstalled = Boolean(selectedBackendStatus?.installed);
  const supportsResume =
    cliBackend !== 'codex' &&
    cliBackend !== 'custom' &&
    (selectedBackendStatus?.supportsResume ?? true);

  const buildCliConfig = (): CliAgentConfig | null => {
    if (provider !== 'cli_agent') {
      return null;
    }
    const trimmedCommand = cliCommand.trim();
    const trimmedSubModel = cliSubModel.trim();
    return {
      backend: cliBackend,
      executionMode: cliExecutionMode,
      extraArgs: tokenizeCliArgs(cliExtraArgs),
      reuseSession: supportsResume ? cliReuseSession : false,
      ...(trimmedCommand.length > 0 ? { command: trimmedCommand } : {}),
      ...(trimmedSubModel.length > 0 ? { subModel: trimmedSubModel } : {}),
      ...(cliEffort ? { effort: cliEffort } : {}),
    };
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (provider === 'cli_agent' && cliBackend === 'custom' && cliCommand.trim().length === 0) {
      setError('Özel CLI arka ucu (custom) için çalıştırılacak komut zorunludur.');
      return;
    }

    const parsedTemp = Number(temperature);
    const parsedMaxTokens = Number.parseInt(maxContextTokens, 10);
    const nextCliConfig = buildCliConfig();

    if (agent) {
      const patch: UpdateAgentInput = {};
      const trimmedName = name.trim();
      const trimmedSlug = slug.trim();
      const trimmedModel = model.trim();

      if (trimmedName !== agent.name) patch.name = trimmedName;
      if (trimmedSlug !== agent.slug) patch.slug = trimmedSlug;
      if (roleKind !== agent.roleKind) patch.roleKind = roleKind;
      if (provider !== agent.provider) patch.provider = provider;
      if (trimmedModel !== agent.model) patch.model = trimmedModel;
      if (parsedTemp !== agent.temperature) patch.temperature = parsedTemp;
      if (parsedMaxTokens !== agent.maxContextTokens) {
        patch.maxContextTokens = parsedMaxTokens;
      }
      if (systemPrompt !== agent.systemPrompt) patch.systemPrompt = systemPrompt;
      if (!stringArrayEquals(builtinTools, agent.builtinTools)) {
        patch.builtinTools = builtinTools;
      }
      if (!stringArrayEquals(mcpServerIds, agent.mcpServerIds)) {
        patch.mcpServerIds = mcpServerIds;
      }
      if (isActive !== agent.isActive) patch.isActive = isActive;
      if (!cliConfigEquals(nextCliConfig, agent.cliConfig)) {
        patch.cliConfig = nextCliConfig;
      }

      const validated = UpdateAgentInputSchema.safeParse(patch);
      if (!validated.success) {
        setError(
          validated.error.issues[0]?.message ??
            'Çalışan alanları geçersiz. Değerleri kontrol edin.',
        );
        return;
      }

      setBusy(true);
      try {
        await onSave(validated.data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Kaydetme başarısız oldu.');
      } finally {
        setBusy(false);
      }
      return;
    }

    const validated = CreateAgentInputSchema.safeParse({
      projectId: projectId ?? null,
      name: name.trim(),
      slug: slug.trim(),
      roleKind,
      systemPrompt,
      provider,
      model: model.trim(),
      temperature: parsedTemp,
      maxContextTokens: parsedMaxTokens,
      builtinTools,
      mcpServerIds,
      isActive,
      ...(nextCliConfig ? { cliConfig: nextCliConfig } : {}),
    });

    if (!validated.success) {
      setError(
        validated.error.issues[0]?.message ??
          'Ad, slug ve model alanları geçerli olmalıdır.',
      );
      return;
    }

    setBusy(true);
    try {
      await onSave(validated.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Çalışan oluşturulamadı.');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!agent || !onDelete || isCoreAgent(agent)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onDelete(agent.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Silme işlemi başarısız oldu.');
    } finally {
      setBusy(false);
    }
  };

  const providerOptions: readonly LlmProvider[] = localOnly
    ? LOCAL_LLM_PROVIDERS
    : LLM_PROVIDERS;
  const coreProtected = agent ? isCoreAgent(agent) : false;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-editor-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div>
            <h2 id="agent-editor-title" className="text-base font-semibold text-slate-100">
              {isEditing
                ? `Çalışan Düzenle (Hot-Swap): ${agent?.name}`
                : 'Yeni AI Çalışanı Ekle'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Model ve araç değişiklikleri bir sonraki ajan turunda anında uygulanır.
            </p>
          </div>
          <button
            type="button"
            aria-label="Kapat"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <p
              role="alert"
              className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
            >
              {error}
            </p>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="agent-name" className="mb-1 block text-xs font-medium text-slate-300">
                Çalışan Adı
              </label>
              <input
                id="agent-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Örn: DevOps Engineer"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="agent-slug" className="mb-1 block text-xs font-medium text-slate-300">
                Kısa Ad (Slug)
              </label>
              <input
                id="agent-slug"
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="@devops"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="agent-role" className="mb-1 block text-xs font-medium text-slate-300">
                Rol Türü
              </label>
              <select
                id="agent-role"
                value={roleKind}
                onChange={(e) => setRoleKind(e.target.value as RoleKind)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {ROLE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {ROLE_LABELS[kind]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="agent-provider"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Sağlayıcı (Provider)
              </label>
              <select
                id="agent-provider"
                value={provider}
                onChange={(e) => handleProviderChange(e.target.value as LlmProvider)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {providerOptions.map((prov) => (
                  <option key={prov} value={prov}>
                    {PROVIDER_LABELS[prov]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="agent-model" className="mb-1 block text-xs font-medium text-slate-300">
                Model
              </label>
              <input
                id="agent-model"
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={
                  provider === 'cli_agent'
                    ? 'agy / gemini / claude / codex'
                    : 'gpt-4o / claude-sonnet-4-20250514'
                }
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          {provider === 'cli_agent' && (
            <section
              aria-label="Yerel CLI Ajan Yapılandırması"
              className="space-y-3 rounded-xl border border-indigo-500/30 bg-slate-950/80 p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-200">
                  <Terminal className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                  <span>Yerel CLI Ajan Ayarları</span>
                </div>
                <span
                  title={selectedBackendStatus?.executablePath ?? undefined}
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    isSelectedBackendInstalled
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800/80 text-slate-400'
                  }`}
                >
                  {isSelectedBackendInstalled ? 'Kurulu' : 'Kurulu Değil'}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="agent-cli-backend"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    CLI Aracı (Backend)
                  </label>
                  <select
                    id="agent-cli-backend"
                    value={cliBackend}
                    onChange={(e) => handleCliBackendChange(e.target.value as CliAgentBackend)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    {CLI_AGENT_BACKENDS.map((backend) => (
                      <option key={backend} value={backend}>
                        {CLI_BACKEND_LABELS[backend]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="agent-cli-execution-mode"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Çalışma Modu (Execution Mode)
                  </label>
                  <select
                    id="agent-cli-execution-mode"
                    value={cliExecutionMode}
                    onChange={(e) => setCliExecutionMode(e.target.value as CliExecutionMode)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    {CLI_EXECUTION_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {CLI_EXECUTION_MODE_LABELS[mode]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="agent-cli-submodel"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Alt Model (Opsiyonel)
                  </label>
                  <input
                    id="agent-cli-submodel"
                    type="text"
                    value={cliSubModel}
                    onChange={(e) => setCliSubModel(e.target.value)}
                    placeholder="Örn: gemini-2.5-pro"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="agent-cli-effort"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Akıl Yürütme Eforu (Effort)
                  </label>
                  <select
                    id="agent-cli-effort"
                    value={cliEffort}
                    onChange={(e) => setCliEffort(e.target.value as CliEffortLevel | '')}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="">Varsayılan</option>
                    {CLI_EFFORT_LEVELS.map((level) => (
                      <option key={level} value={level}>
                        {CLI_EFFORT_LABELS[level]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <label
                  className={`inline-flex items-center gap-2 text-xs ${
                    supportsResume
                      ? 'cursor-pointer text-slate-200'
                      : 'cursor-not-allowed text-slate-500'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!supportsResume}
                    checked={supportsResume ? cliReuseSession : false}
                    onChange={(e) => setCliReuseSession(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  <span>
                    Oturum Devamlılığı (--resume / delta istem)
                    {!supportsResume ? ' (Bu araçta desteklenmiyor)' : ''}
                  </span>
                </label>

                {cliBackend !== 'custom' && (
                  <button
                    type="button"
                    aria-expanded={showAdvancedCli}
                    onClick={() => setShowAdvancedCli((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 hover:text-slate-200"
                  >
                    {showAdvancedCli ? (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>Gelişmiş Komut & Ek Argümanlar</span>
                  </button>
                )}
              </div>

              {(cliBackend === 'custom' || showAdvancedCli) && (
                <div className="grid grid-cols-1 gap-3 border-t border-slate-800/80 pt-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="agent-cli-command"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      {cliBackend === 'custom' ? 'Özel Komut (Command)' : 'Komut Geçersiz Kılma'}
                    </label>
                    <input
                      id="agent-cli-command"
                      type="text"
                      value={cliCommand}
                      onChange={(e) => setCliCommand(e.target.value)}
                      placeholder={cliBackend === 'custom' ? 'Örn: my-agent-cli' : 'Varsayılan ikili dosya'}
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="agent-cli-extra-args"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      Ek Argümanlar (Extra Args)
                    </label>
                    <input
                      id="agent-cli-extra-args"
                      type="text"
                      value={cliExtraArgs}
                      onChange={(e) => setCliExtraArgs(e.target.value)}
                      placeholder='Örn: --sandbox workspace-write --profile "fast"'
                      className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>
              )}
            </section>
          )}

          {presets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-400">Hızlı Modeller:</span>
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setModel(preset)}
                  className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                    model === preset
                      ? 'border-indigo-500/50 bg-indigo-500/20 text-indigo-200'
                      : 'border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="agent-temp" className="mb-1 block text-xs font-medium text-slate-300">
                Sıcaklık (Temperature)
              </label>
              <input
                id="agent-temp"
                type="number"
                step="any"
                min="0"
                max="2"
                value={temperature}
                onChange={(e) => setTemperature(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="agent-max-tokens"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Maksimum Bağlam Token
              </label>
              <input
                id="agent-max-tokens"
                type="number"
                step="1"
                min="1"
                value={maxContextTokens}
                onChange={(e) => setMaxContextTokens(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="flex items-end pb-1.5">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-600"
                />
                <span>Çalışan Aktif</span>
              </label>
            </div>
          </div>

          <div>
            <label htmlFor="agent-prompt" className="mb-1 block text-xs font-medium text-slate-300">
              Sistem İstemi (System Prompt)
            </label>
            <textarea
              id="agent-prompt"
              rows={3}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="Çalışanın uzmanlık alanı ve çalışma kuralları..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-slate-300">
              Yerleşik Araçlar (Builtin Tools)
            </span>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {BUILTIN_TOOL_OPTIONS.map((toolName) => (
                <label
                  key={toolName}
                  className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 font-mono text-[11px] text-slate-300 hover:border-slate-700"
                >
                  <input
                    type="checkbox"
                    checked={builtinTools.includes(toolName)}
                    onChange={() => setBuiltinTools((prev) => toggleItem(prev, toolName))}
                    className="h-3.5 w-3.5 rounded border-slate-700 bg-slate-900 text-indigo-600"
                  />
                  <span className="truncate">{toolName}</span>
                </label>
              ))}
            </div>
          </div>

          {!localOnly && (
            <div>
              <span className="mb-1.5 block text-xs font-medium text-slate-300">
                Bağlı MCP Sunucuları
              </span>
              {mcpServers.length === 0 ? (
                <p className="text-xs text-slate-500">Tanımlı MCP sunucusu bulunmuyor.</p>
              ) : (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {mcpServers.map((server) => (
                    <label
                      key={server.id}
                      className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-300 hover:border-slate-700"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={mcpServerIds.includes(server.id)}
                          onChange={() =>
                            setMcpServerIds((prev) => toggleItem(prev, server.id))
                          }
                          className="h-3.5 w-3.5 rounded border-slate-700 bg-slate-900 text-indigo-600"
                        />
                        <span>{server.name}</span>
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {server.transport}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-4">
            <div>
              {isEditing && onDelete && (
                coreProtected ? (
                  <span className="text-[11px] text-slate-500">
                    Çekirdek roller (Router/Yönetici) silinemez.
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDelete()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Çalışanı Sil</span>
                  </button>
                )
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700"
              >
                İptal
              </button>
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {busy
                  ? 'Kaydediliyor...'
                  : isEditing
                    ? 'Değişiklikleri Kaydet'
                    : 'Çalışanı Oluştur'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
