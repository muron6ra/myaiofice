'use client';

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  isLocalProvider,
  type AgentProfile,
  type CircuitBreakerMode,
  type PostMessageInput,
} from '@myaioffice/shared';
import { AtSign, Send, Shield, ShieldOff } from 'lucide-react';

export interface MentionInputProps {
  agents: readonly AgentProfile[];
  disabled?: boolean;
  hasActiveProject?: boolean;
  hasActiveThread?: boolean;
  defaultCircuitBreakerMode?: CircuitBreakerMode;
  simpleMode?: boolean;
  isSending?: boolean;
  placeholder?: string;
  draftText?: string;
  onDraftChange?: (value: string) => void;
  onSend: (input: PostMessageInput) => Promise<void> | void;
}

const ROLE_LABELS: Record<AgentProfile['roleKind'], string> = {
  router: 'Router',
  manager: 'Yönetici',
  specialist: 'Uzman',
};

function formatSlug(slug: string): string {
  const trimmed = slug.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function normalizeSlug(slug: string): string {
  return slug.trim().replace(/^@+/, '').toLowerCase();
}

function detectMentionContext(
  text: string,
  caretPos: number,
): { query: string; startIndex: number; endIndex: number } | null {
  const safeCaret = Math.max(0, Math.min(caretPos, text.length));
  const beforeCaret = text.slice(0, safeCaret);
  const match = beforeCaret.match(/(?:^|\s)@([a-z0-9_-]*)$/i);
  if (!match) {
    return null;
  }
  const atOffsetInMatch = match[0].lastIndexOf('@');
  const startIndex = (match.index ?? 0) + atOffsetInMatch;
  return {
    query: (match[1] ?? '').toLowerCase(),
    startIndex,
    endIndex: safeCaret,
  };
}

function extractTargetAgentSlug(
  content: string,
  activeAgents: readonly AgentProfile[],
  preferredSlug: string | null,
): string | undefined {
  const regex = /(?:^|[\s(\["'])@([a-z0-9][a-z0-9_-]*)(?=$|[\s,.:;!?)}\]"'])/gi;
  const mentionedSlugs: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match[1]) {
      mentionedSlugs.push(match[1].toLowerCase());
    }
  }

  if (preferredSlug) {
    const normPreferred = normalizeSlug(preferredSlug);
    if (mentionedSlugs.includes(normPreferred)) {
      const found = activeAgents.find((a) => normalizeSlug(a.slug) === normPreferred);
      if (found) {
        return found.slug;
      }
    }
  }

  for (const slug of mentionedSlugs) {
    const found = activeAgents.find(
      (a) => a.roleKind !== 'router' && normalizeSlug(a.slug) === slug,
    );
    if (found) {
      return found.slug;
    }
  }

  return undefined;
}

/**
 * Rich chat composer supporting `@agent` autocomplete suggestions, `Enter` to send,
 * `Shift+Enter` newlines, and optional per-message circuit-breaker override.
 */
export function MentionInput({
  agents,
  disabled = false,
  hasActiveProject = true,
  hasActiveThread = true,
  defaultCircuitBreakerMode,
  simpleMode = false,
  isSending = false,
  placeholder,
  draftText,
  onDraftChange,
  onSend,
}: MentionInputProps) {
  const [internalText, setInternalText] = useState(draftText ?? '');
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [cbOverride, setCbOverride] = useState<CircuitBreakerMode | undefined>(undefined);
  const [mentionRange, setMentionRange] = useState<{
    query: string;
    startIndex: number;
    endIndex: number;
  } | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const text = draftText !== undefined ? draftText : internalText;
  const setText = (next: string) => {
    if (draftText === undefined) {
      setInternalText(next);
    }
    onDraftChange?.(next);
  };

  useEffect(() => {
    if (draftText !== undefined) {
      setInternalText(draftText);
    }
  }, [draftText]);

  const isUnavailable = disabled || !hasActiveProject || !hasActiveThread;
  const isBusy = isSending || submitting;

  const activeAgents = useMemo(
    () =>
      agents.filter(
        (agent) => agent.isActive && (!simpleMode || isLocalProvider(agent.provider)),
      ),
    [agents, simpleMode],
  );

  const filteredAgents = useMemo(() => {
    if (!mentionRange) {
      return [];
    }
    const q = mentionRange.query;
    return activeAgents.filter((agent) => {
      const slugNorm = normalizeSlug(agent.slug);
      return (
        slugNorm.includes(q) ||
        agent.name.toLowerCase().includes(q) ||
        agent.roleKind.toLowerCase().includes(q)
      );
    });
  }, [activeAgents, mentionRange]);

  const isPopupOpen = !isUnavailable && mentionRange !== null && filteredAgents.length > 0;

  useEffect(() => {
    setHighlightedIndex(0);
  }, [mentionRange?.query, filteredAgents.length]);

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = e.target.value;
    setText(nextValue);

    const rawSelection = e.target.selectionStart;
    const caret =
      typeof rawSelection === 'number' &&
      (document.activeElement === e.target || rawSelection > 0)
        ? rawSelection
        : nextValue.length;

    setMentionRange(detectMentionContext(nextValue, caret));
  };

  const applyMentionSelection = (agent: AgentProfile) => {
    const formatted = formatSlug(agent.slug);
    const range = mentionRange ?? {
      query: '',
      startIndex: text.length,
      endIndex: text.length,
    };
    const prefix = text.slice(0, range.startIndex);
    const suffix = text.slice(range.endIndex);
    const separator = suffix.startsWith(' ') ? '' : ' ';
    const nextValue = `${prefix}${formatted}${separator}${suffix}`;
    const nextCaret = prefix.length + formatted.length + separator.length;

    setText(nextValue);
    setSelectedSlug(agent.slug);
    setMentionRange(null);

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const submitMessage = async () => {
    const trimmed = text.trim();
    if (!trimmed || isUnavailable || isBusy) {
      return;
    }

    const targetAgentSlug = extractTargetAgentSlug(trimmed, activeAgents, selectedSlug);
    const payload: PostMessageInput = {
      content: trimmed,
      ...(targetAgentSlug ? { targetAgentSlug } : {}),
      ...(cbOverride ? { circuitBreakerMode: cbOverride } : {}),
    };

    setSubmitting(true);
    try {
      await onSend(payload);
      setText('');
      setSelectedSlug(null);
      setMentionRange(null);
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isPopupOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % filteredAgents.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightedIndex(
          (prev) => (prev - 1 + filteredAgents.length) % filteredAgents.length,
        );
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionRange(null);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const chosen = filteredAgents[highlightedIndex] ?? filteredAgents[0];
        if (chosen) {
          applyMentionSelection(chosen);
        }
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage().catch(() => {});
    }
  };

  const cycleCircuitBreakerOverride = () => {
    setCbOverride((prev) => {
      if (prev === undefined) return 'disabled';
      if (prev === 'disabled') return 'enabled';
      return undefined;
    });
  };

  const resolvedPlaceholder = isUnavailable
    ? 'Mesaj göndermek için önce bir proje ve sohbet seçin...'
    : placeholder ??
      'Görev veya soru yazın (@ajan etiketleyerek doğrudan atayabilirsiniz)...';

  const cbLabel =
    cbOverride === 'disabled'
      ? 'Devre Kesici: Kapalı (Override)'
      : cbOverride === 'enabled'
        ? 'Devre Kesici: Açık (Override)'
        : `Devre Kesici: ${
            defaultCircuitBreakerMode === 'disabled' ? 'Varsayılan (Kapalı)' : 'Varsayılan'
          }`;

  return (
    <div className="relative rounded-2xl border border-slate-800 bg-slate-900/90 p-3 shadow-lg">
      {isPopupOpen && (
        <div
          role="listbox"
          aria-label="Ajan etiketleme önerileri"
          className="absolute bottom-full left-3 right-3 z-30 mb-2 max-h-56 overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-1.5 shadow-2xl"
        >
          {filteredAgents.map((agent, index) => {
            const formatted = formatSlug(agent.slug);
            const active = index === highlightedIndex;
            return (
              <button
                key={agent.id}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => applyMentionSelection(agent)}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                  active
                    ? 'bg-indigo-600/25 text-slate-100'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono font-semibold text-indigo-300">
                    {formatted}
                  </span>
                  <span className="text-slate-200">{agent.name}</span>
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                    {ROLE_LABELS[agent.roleKind]}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  {agent.provider} / {agent.model}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <textarea
        ref={textareaRef}
        rows={2}
        value={text}
        disabled={isUnavailable || isBusy}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder={resolvedPlaceholder}
        aria-label="Sohbet mesajı"
        className="w-full resize-none bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      />

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isUnavailable || isBusy}
            onClick={() => {
              const next = text.endsWith(' ') || text.length === 0 ? `${text}@` : `${text} @`;
              setText(next);
              setMentionRange(detectMentionContext(next, next.length));
              textareaRef.current?.focus();
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1 text-[11px] text-slate-300 transition-colors hover:border-slate-700 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <AtSign className="h-3 w-3 text-indigo-400" aria-hidden="true" />
            <span>Ajan Etiketle</span>
          </button>

          {!simpleMode && (
            <button
              type="button"
              disabled={isUnavailable || isBusy}
              onClick={cycleCircuitBreakerOverride}
              aria-label="Devre kesici modu değiştir"
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                cbOverride === 'disabled'
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                  : cbOverride === 'enabled'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              {cbOverride === 'disabled' ? (
                <ShieldOff className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Shield className="h-3 w-3" aria-hidden="true" />
              )}
              <span>{cbLabel}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] text-slate-500 sm:inline">
            Enter: Gönder · Shift+Enter: Yeni satır
          </span>
          <button
            type="button"
            disabled={isUnavailable || isBusy || text.trim().length === 0}
            onClick={() => void submitMessage().catch(() => {})}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isBusy ? 'Gönderiliyor...' : 'Gönder'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
