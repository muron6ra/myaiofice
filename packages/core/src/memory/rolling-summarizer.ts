import type { MessageRecord } from '@myaioffice/shared';
import type { MessageRepo, ThreadRepo } from '../db/index.js';

/** Dependencies injected into {@link RollingSummarizer}. */
export interface RollingSummarizerDependencies {
  threadRepo: ThreadRepo;
  messageRepo: MessageRepo;
}

/** Options controlling incremental `main_chat` compression. */
export interface MaybeSummarizeOptions {
  keepRecentCount?: number;
  maxSummaryChars?: number;
  summarizerFn?: (oldMessages: MessageRecord[], prevSummary: string) => Promise<string>;
}

const DEFAULT_KEEP_RECENT_COUNT = 6;
const DEFAULT_MAX_SUMMARY_CHARS = 2400;

function formatCompactLine(msg: MessageRecord): string {
  const speaker = msg.senderType === 'user' ? 'User' : msg.senderType === 'agent' ? 'Agent' : 'System';
  const cleaned = msg.content.replace(/\s+/g, ' ').trim();
  const snippet = cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
  return `- [${speaker}] ${snippet}`;
}

function buildDeterministicRollingSummary(
  oldMessages: MessageRecord[],
  prevSummary: string,
  maxChars: number,
): string {
  const prevLines = prevSummary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('... (older summary trimmed)'));
  const newLines = oldMessages.map(formatCompactLine);
  const combined = [...prevLines, ...newLines];

  // Keep most recent summary entries within the character cap so rolling summary stays bounded.
  const kept: string[] = [];
  let totalLen = 0;
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const line = combined[i]!;
    const added = line.length + (kept.length > 0 ? 1 : 0);
    if (totalLen + added > maxChars) {
      break;
    }
    kept.unshift(line);
    totalLen += added;
  }

  if (kept.length < combined.length && kept.length > 0) {
    return `... (older summary trimmed)\n${kept.join('\n')}`.slice(0, maxChars);
  }
  if (kept.length === 0 && newLines.length > 0) {
    return newLines[newLines.length - 1]!.slice(0, maxChars);
  }
  return kept.join('\n');
}

/**
 * Incrementally compresses older `main_chat` thread messages beyond window `K`
 * into `threads.rolling_summary` while keeping the last `K` messages verbatim.
 */
export class RollingSummarizer {
  private readonly threadRepo: ThreadRepo;
  private readonly messageRepo: MessageRepo;

  constructor(deps: RollingSummarizerDependencies) {
    this.threadRepo = deps.threadRepo;
    this.messageRepo = deps.messageRepo;
  }

  async maybeSummarizeThread(threadId: string, opts?: MaybeSummarizeOptions): Promise<string> {
    const thread = this.threadRepo.getById(threadId);
    if (!thread) {
      throw new Error(`Thread "${threadId}" not found`);
    }

    const keepRecentCount = Math.max(0, opts?.keepRecentCount ?? DEFAULT_KEEP_RECENT_COUNT);
    const maxSummaryChars = Math.max(200, opts?.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS);

    let unsummarized: MessageRecord[];
    try {
      unsummarized = this.messageRepo.listByThread(threadId, {
        visibility: 'main_chat',
        ...(thread.summarizedUpToMsgId ? { afterMessageId: thread.summarizedUpToMsgId } : {}),
      });
    } catch {
      unsummarized = this.messageRepo.listByThread(threadId, { visibility: 'main_chat' });
    }

    if (unsummarized.length <= keepRecentCount) {
      return thread.rollingSummary;
    }

    const splitIndex = unsummarized.length - keepRecentCount;
    const olderSlice = unsummarized.slice(0, splitIndex);
    if (olderSlice.length === 0) {
      return thread.rollingSummary;
    }

    const newCursorMsgId = olderSlice[olderSlice.length - 1]!.id;
    let nextSummary = '';

    if (opts?.summarizerFn) {
      const llmSummary = (await opts.summarizerFn(olderSlice, thread.rollingSummary)).trim();
      nextSummary = llmSummary;
    }

    if (!nextSummary) {
      nextSummary = buildDeterministicRollingSummary(
        olderSlice,
        thread.rollingSummary,
        maxSummaryChars,
      );
    }

    this.threadRepo.updateSummary(threadId, nextSummary, newCursorMsgId);
    return nextSummary;
  }
}
