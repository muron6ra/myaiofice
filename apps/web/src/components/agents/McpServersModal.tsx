'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  CreateMcpServerInputSchema,
  MCP_TOOL_POLICIES,
  MCP_TRANSPORTS,
  UpdateMcpServerInputSchema,
  type CreateMcpServerInput,
  type McpServerConfig,
  type McpToolPolicy,
  type McpTransport,
  type UpdateMcpServerInput,
} from '@myaioffice/shared';
import { Pencil, Plug, Plus, Power, Trash2, X } from 'lucide-react';

export interface McpServersModalProps {
  isOpen: boolean;
  mcpServers: readonly McpServerConfig[];
  activeProjectId: string | null;
  onClose: () => void;
  onCreateServer: (input: CreateMcpServerInput) => Promise<void> | void;
  onUpdateServer: (id: string, input: UpdateMcpServerInput) => Promise<void> | void;
  onDeleteServer?: (id: string) => Promise<void> | void;
}

const TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: 'stdio',
  sse: 'sse',
  streamable_http: 'streamable_http',
};

const POLICY_LABELS: Record<McpToolPolicy, string> = {
  read_only: 'read_only (Salt Okunur)',
  external_approval: 'external_approval (Onay Gerekli)',
};

function tokenizeArgs(raw: string): string[] {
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

function formatArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0 || /[\s"']/.test(arg)) {
        return `"${arg.replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

function parseEnvKeys(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Modal for inspecting, toggling, creating, and configuring project-scoped or global
 * MCP servers along with per-tool security policies (`read_only` vs `external_approval`).
 */
export function McpServersModal({
  isOpen,
  mcpServers,
  activeProjectId,
  onClose,
  onCreateServer,
  onUpdateServer,
  onDeleteServer,
}: McpServersModalProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [scope, setScope] = useState<'project' | 'global'>(
    activeProjectId ? 'project' : 'global',
  );
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [commandOrUrl, setCommandOrUrl] = useState('');
  const [argsRaw, setArgsRaw] = useState('');
  const [envKeysRaw, setEnvKeysRaw] = useState('');
  const [toolPolicies, setToolPolicies] = useState<Record<string, McpToolPolicy>>({});
  const [toolNameDraft, setToolNameDraft] = useState('');
  const [toolPolicyDraft, setToolPolicyDraft] = useState<McpToolPolicy>('read_only');
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setScope(activeProjectId ? 'project' : 'global');
    setName('');
    setTransport('stdio');
    setCommandOrUrl('');
    setArgsRaw('');
    setEnvKeysRaw('');
    setToolPolicies({});
    setToolNameDraft('');
    setToolPolicyDraft('read_only');
    setEnabled(true);
    setError(null);
    setListError(null);
  };

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    resetForm();
  }, [isOpen, activeProjectId]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy && busyServerId === null) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, busy, busyServerId, onClose]);

  if (!isOpen) {
    return null;
  }

  const startEdit = (server: McpServerConfig) => {
    setEditingId(server.id);
    setScope(server.projectId ? 'project' : 'global');
    setName(server.name);
    setTransport(server.transport);
    setCommandOrUrl(server.commandOrUrl);
    setArgsRaw(formatArgs(server.args));
    setEnvKeysRaw(server.envKeys.join(', '));
    setToolPolicies({ ...server.toolPolicies });
    setToolNameDraft('');
    setToolPolicyDraft('read_only');
    setEnabled(server.enabled);
    setError(null);
    setListError(null);
  };

  const handleToggleServer = async (server: McpServerConfig) => {
    if (busy || busyServerId !== null) {
      return;
    }
    setError(null);
    setListError(null);
    setBusyServerId(server.id);
    try {
      await onUpdateServer(server.id, { enabled: !server.enabled });
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : 'Sunucu durumu güncellenemedi.',
      );
    } finally {
      setBusyServerId(null);
    }
  };

  const handleDeleteServer = async (serverId: string) => {
    if (!onDeleteServer || busy || busyServerId !== null) {
      return;
    }
    setError(null);
    setListError(null);
    setBusyServerId(serverId);
    try {
      await onDeleteServer(serverId);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Sunucu silinemedi.');
    } finally {
      setBusyServerId(null);
    }
  };

  const addToolPolicy = () => {
    const cleanTool = toolNameDraft.trim();
    if (!cleanTool) {
      return;
    }
    setToolPolicies((prev) => ({
      ...prev,
      [cleanTool]: toolPolicyDraft,
    }));
    setToolNameDraft('');
  };

  const removeToolPolicy = (toolKey: string) => {
    setToolPolicies((prev) => {
      const next = { ...prev };
      delete next[toolKey];
      return next;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setListError(null);

    const mergedPolicies: Record<string, McpToolPolicy> = { ...toolPolicies };
    if (toolNameDraft.trim().length > 0) {
      mergedPolicies[toolNameDraft.trim()] = toolPolicyDraft;
    }

    const args = tokenizeArgs(argsRaw);
    const envKeys = parseEnvKeys(envKeysRaw);

    if (editingId) {
      const validated = UpdateMcpServerInputSchema.safeParse({
        name: name.trim(),
        transport,
        commandOrUrl: commandOrUrl.trim(),
        args,
        envKeys,
        toolPolicies: mergedPolicies,
        enabled,
      });

      if (!validated.success) {
        setError(
          validated.error.issues[0]?.message ??
            'Sunucu adı ve komut/URL alanları geçerli olmalıdır.',
        );
        return;
      }

      setBusy(true);
      try {
        await onUpdateServer(editingId, validated.data);
        resetForm();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Güncelleme başarısız oldu.');
      } finally {
        setBusy(false);
      }
      return;
    }

    const projectId = scope === 'project' && activeProjectId ? activeProjectId : null;
    const validated = CreateMcpServerInputSchema.safeParse({
      projectId,
      name: name.trim(),
      transport,
      commandOrUrl: commandOrUrl.trim(),
      args,
      envKeys,
      toolPolicies: mergedPolicies,
      enabled,
    });

    if (!validated.success) {
      setError(
        validated.error.issues[0]?.message ??
          'Sunucu adı ve komut/URL alanları zorunludur.',
      );
      return;
    }

    setBusy(true);
    try {
      await onCreateServer(validated.data);
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MCP sunucusu eklenemedi.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mcp-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <Plug className="h-5 w-5 text-emerald-400" aria-hidden="true" />
            <h2 id="mcp-modal-title" className="text-base font-semibold text-slate-100">
              MCP Sunucuları & Araç Güvenlik Politikaları
            </h2>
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

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* Existing MCP Servers */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Tanımlı Sunucular ({mcpServers.length})
            </h3>
            {listError && (
              <p
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
              >
                {listError}
              </p>
            )}
            {mcpServers.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                Henüz kayıtlı MCP sunucusu yok.
              </p>
            ) : (
              <div className="space-y-2">
                {mcpServers.map((server) => (
                  <div
                    key={server.id}
                    className={`rounded-xl border p-3 ${
                      server.enabled
                        ? 'border-slate-800 bg-slate-950/75'
                        : 'border-slate-900 bg-slate-950/40 opacity-65'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-100">
                            {server.name}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                            {server.transport}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                            {server.projectId ? 'Proje' : 'Global'}
                          </span>
                        </div>
                        <p className="mt-1 truncate font-mono text-[11px] text-slate-400">
                          {server.commandOrUrl}
                          {server.args.length > 0 ? ` ${server.args.join(' ')}` : ''}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy || busyServerId !== null}
                          aria-busy={busyServerId === server.id}
                          aria-label={
                            server.enabled
                              ? `${server.name} devre dışı bırak`
                              : `${server.name} etkinleştir`
                          }
                          onClick={() => void handleToggleServer(server)}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 ${
                            server.enabled
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                              : 'border-slate-700 bg-slate-800 text-slate-400'
                          }`}
                        >
                          <Power className="h-3 w-3" aria-hidden="true" />
                          <span>{server.enabled ? 'Aktif' : 'Pasif'}</span>
                        </button>

                        <button
                          type="button"
                          disabled={busy || busyServerId !== null}
                          aria-label={`${server.name} düzenle`}
                          onClick={() => startEdit(server)}
                          className="rounded-lg border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>

                        {onDeleteServer && (
                          <button
                            type="button"
                            disabled={busy || busyServerId !== null}
                            aria-busy={busyServerId === server.id}
                            aria-label={`${server.name} sil`}
                            onClick={() => void handleDeleteServer(server.id)}
                            className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>

                    {Object.keys(server.toolPolicies).length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {Object.entries(server.toolPolicies).map(([toolKey, policy]) => (
                          <span
                            key={toolKey}
                            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                              policy === 'external_approval'
                                ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            }`}
                          >
                            {toolKey}: {policy}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Add / Edit MCP Server Form */}
          <form
            noValidate
            onSubmit={(e) => void handleSubmit(e)}
            className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Plus className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                {editingId ? 'MCP Sunucusunu Güncelle' : 'Yeni MCP Sunucusu Ekle'}
              </h3>
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-xs text-slate-400 hover:text-slate-200"
                >
                  Yeni Sunucuya Geç
                </button>
              )}
            </div>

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
                <label
                  htmlFor="mcp-name"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Sunucu Adı
                </label>
                <input
                  id="mcp-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Örn: github"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="mcp-transport"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Taşıma Protokolü
                </label>
                <select
                  id="mcp-transport"
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as McpTransport)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  {MCP_TRANSPORTS.map((t) => (
                    <option key={t} value={t}>
                      {TRANSPORT_LABELS[t]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="mcp-scope"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Kapsam
                </label>
                <select
                  id="mcp-scope"
                  disabled={!activeProjectId || Boolean(editingId)}
                  value={scope}
                  onChange={(e) => setScope(e.target.value as 'project' | 'global')}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                >
                  {activeProjectId && <option value="project">Aktif Proje</option>}
                  <option value="global">Global</option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="mcp-command"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Komut veya URL
              </label>
              <input
                id="mcp-command"
                type="text"
                value={commandOrUrl}
                onChange={(e) => setCommandOrUrl(e.target.value)}
                placeholder="npx veya https://mcp.example.com/mcp"
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="mcp-args"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Argümanlar (boşlukla, boşluklu olanlar &quot;tırnak&quot; içinde)
                </label>
                <input
                  id="mcp-args"
                  type="text"
                  value={argsRaw}
                  onChange={(e) => setArgsRaw(e.target.value)}
                  placeholder="-y @modelcontextprotocol/server-github"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="mcp-env"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Ortam Değişkeni Anahtarları
                </label>
                <input
                  id="mcp-env"
                  type="text"
                  value={envKeysRaw}
                  onChange={(e) => setEnvKeysRaw(e.target.value)}
                  placeholder="GITHUB_TOKEN, LINEAR_API_KEY"
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Per-Tool Policies */}
            <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
              <span className="block text-xs font-medium text-slate-300">
                Araç Politikaları (read_only / external_approval)
              </span>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[140px] flex-1">
                  <label
                    htmlFor="mcp-tool-name"
                    className="mb-1 block text-[11px] text-slate-400"
                  >
                    Araç Adı
                  </label>
                  <input
                    id="mcp-tool-name"
                    type="text"
                    value={toolNameDraft}
                    onChange={(e) => setToolNameDraft(e.target.value)}
                    placeholder="Örn: create_issue"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </div>

                <div className="min-w-[180px]">
                  <label
                    htmlFor="mcp-tool-policy"
                    className="mb-1 block text-[11px] text-slate-400"
                  >
                    Araç Politikası
                  </label>
                  <select
                    id="mcp-tool-policy"
                    value={toolPolicyDraft}
                    onChange={(e) => setToolPolicyDraft(e.target.value as McpToolPolicy)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    {MCP_TOOL_POLICIES.map((p) => (
                      <option key={p} value={p}>
                        {POLICY_LABELS[p]}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={addToolPolicy}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Politika Ekle
                </button>
              </div>

              {Object.keys(toolPolicies).length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {Object.entries(toolPolicies).map(([toolKey, policy]) => (
                    <span
                      key={toolKey}
                      className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-[11px] text-slate-200"
                    >
                      <span>
                        {toolKey}: {policy}
                      </span>
                      <button
                        type="button"
                        aria-label={`${toolKey} politikasını kaldır`}
                        onClick={() => removeToolPolicy(toolKey)}
                        className="text-slate-400 hover:text-rose-300"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-700 bg-slate-900 text-indigo-600"
                />
                <span>Sunucu Etkin</span>
              </label>

              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy
                  ? 'Kaydediliyor...'
                  : editingId
                    ? 'Sunucuyu Güncelle'
                    : 'MCP Sunucusu Ekle'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
