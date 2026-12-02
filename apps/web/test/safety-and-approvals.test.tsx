import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  AgentProfile,
  ApprovalRequest,
  NotificationSettingsDto,
  SubtaskNode,
  TaskDiffResponseDto,
  TaskRun,
  TokenMetricsSummaryDto,
} from '@myaioffice/shared';
import {
  CircuitBreakerToggle,
  TaskDagVisualizer,
  TokenCostBar,
} from '@/components/status';
import {
  ApprovalBanner,
  DiffReviewModal,
  NotificationSettingsModal,
} from '@/components/approvals';

afterEach(() => {
  cleanup();
});

const sampleAgents: AgentProfile[] = [
  {
    id: 'agent-backend',
    projectId: 'proj-1',
    slug: 'backend',
    name: 'Backend Uzmanı',
    roleKind: 'specialist',
    systemPrompt: 'Backend API geliştir.',
    provider: 'anthropic',
    model: 'claude-3-7-sonnet',
    temperature: 0.2,
    maxContextTokens: 16000,
    builtinTools: ['read_file', 'write_file', 'run_shell'],
    mcpServerIds: [],
    isActive: true,
  },
  {
    id: 'agent-frontend',
    projectId: 'proj-1',
    slug: 'frontend',
    name: 'Frontend Uzmanı',
    roleKind: 'specialist',
    systemPrompt: 'UI geliştir.',
    provider: 'openai',
    model: 'gpt-4o',
    temperature: 0.2,
    maxContextTokens: 16000,
    builtinTools: ['read_file', 'write_file'],
    mcpServerIds: [],
    isActive: true,
  },
];

function makeTaskRun(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    id: 'task-1',
    projectId: 'proj-1',
    threadId: 'thread-1',
    goal: 'OAuth2 giriş akışını uygula',
    status: 'RUNNING',
    taskBranch: 'ai-office/task-auth',
    baseBranch: 'main',
    workingState: {},
    cbConfig: {
      mode: 'enabled',
      maxBudgetUsd: 2.0,
      maxTurns: 40,
      maxDiscussionRounds: 6,
      maxIdenticalFailures: 3,
    },
    spentUsd: 0.45,
    turnCount: 12,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

describe('Web Safety, DAG & Approvals UI', () => {
  describe('TokenCostBar', () => {
    it('renders cache hit ratio percentage, token counts, cost, WS badge, and triggers notifications callback', () => {
      const metrics: TokenMetricsSummaryDto = {
        projectId: 'proj-1',
        taskRunId: 'task-1',
        totalInputTokens: 12000,
        totalCachedInputTokens: 7800,
        totalOutputTokens: 1450,
        totalCostUsd: 0.0425,
        cacheHitRatio: 0.65,
        callCount: 7,
        byAgent: [],
      };
      const onOpenNotifications = vi.fn();

      const { rerender } = render(
        <TokenCostBar
          metrics={metrics}
          wsConnected={true}
          onOpenNotifications={onOpenNotifications}
        />,
      );

      expect(screen.getByText(/12,000/)).toBeTruthy();
      expect(screen.getByText(/7,800/)).toBeTruthy();
      expect(screen.getByText(/65%/)).toBeTruthy();
      expect(screen.getByText(/1,450/)).toBeTruthy();
      expect(screen.getByText('$0.0425')).toBeTruthy();
      expect(screen.getByText('Canlı')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /bildirim/i }));
      expect(onOpenNotifications).toHaveBeenCalledTimes(1);

      rerender(
        <TokenCostBar
          metrics={null}
          wsConnected={false}
          onOpenNotifications={onOpenNotifications}
        />,
      );

      expect(screen.getByText('$0.0000')).toBeTruthy();
      expect(screen.getByText('Bağlantı Yok')).toBeTruthy();
    });
  });

  describe('CircuitBreakerToggle', () => {
    it('toggles between enabled and disabled modes and always preserves the PolicyGate safety notice', () => {
      const onUpdateCircuitBreaker = vi.fn();
      const task = makeTaskRun();

      const { rerender } = render(
        <CircuitBreakerToggle
          taskRun={task}
          onUpdateCircuitBreaker={onUpdateCircuitBreaker}
        />,
      );

      expect(screen.getByText('RUNNING')).toBeTruthy();
      expect(screen.getByText(/ai-office\/task-auth/)).toBeTruthy();
      expect(screen.getByText(/\$0\.4500 \/ \$2\.00/)).toBeTruthy();
      expect(screen.getByText(/12 \/ 40/)).toBeTruthy();
      expect(screen.getByText('Koruma Açık')).toBeTruthy();
      expect(
        screen.getByText(/Devre kesiciler kapansa dahi git push \/ ana dala merge \/ deploy onay kapısı aktif kalır\./i),
      ).toBeTruthy();

      fireEvent.click(screen.getByRole('switch'));
      expect(onUpdateCircuitBreaker).toHaveBeenCalledWith('task-1', { mode: 'disabled' });

      const disabledTask = makeTaskRun({
        cbConfig: { ...task.cbConfig, mode: 'disabled' },
      });
      rerender(
        <CircuitBreakerToggle
          taskRun={disabledTask}
          onUpdateCircuitBreaker={onUpdateCircuitBreaker}
        />,
      );

      expect(screen.getByText('Devre Kesici Kapalı / Tam Otonom')).toBeTruthy();
      expect(
        screen.getByText(/Devre kesiciler kapansa dahi git push \/ ana dala merge \/ deploy onay kapısı aktif kalır\./i),
      ).toBeTruthy();

      fireEvent.click(screen.getByRole('switch'));
      expect(onUpdateCircuitBreaker).toHaveBeenLastCalledWith('task-1', { mode: 'enabled' });
    });

    it('shows CIRCUIT_BROKEN quick-resume actions and saves inline limit edits', () => {
      const onUpdateCircuitBreaker = vi.fn();
      const brokenTask = makeTaskRun({
        status: 'CIRCUIT_BROKEN',
        spentUsd: 2.05,
        turnCount: 40,
      });

      render(
        <CircuitBreakerToggle
          taskRun={brokenTask}
          onUpdateCircuitBreaker={onUpdateCircuitBreaker}
        />,
      );

      expect(screen.getByText('CIRCUIT_BROKEN')).toBeTruthy();

      const disableAndContinueBtn = screen.getByRole('button', {
        name: /Devre Kesiciyi Kapat ve Devam Et/i,
      });
      fireEvent.click(disableAndContinueBtn);
      expect(onUpdateCircuitBreaker).toHaveBeenCalledWith('task-1', { mode: 'disabled' });

      const raiseLimitsBtn = screen.getByRole('button', {
        name: /Limiti Artırıp Sürdür/i,
      });
      fireEvent.click(raiseLimitsBtn);
      const lastCall = onUpdateCircuitBreaker.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe('task-1');
      expect(lastCall?.[1]).toMatchObject({ mode: 'enabled' });
      expect(lastCall?.[1].maxBudgetUsd).toBeGreaterThan(2.05);
      expect(lastCall?.[1].maxTurns).toBeGreaterThan(40);

      const budgetInput = screen.getByLabelText(/Maks\. Bütçe/i) as HTMLInputElement;
      fireEvent.change(budgetInput, { target: { value: '5.5' } });
      fireEvent.click(screen.getByRole('button', { name: /Limitleri Kaydet/i }));

      expect(onUpdateCircuitBreaker).toHaveBeenLastCalledWith('task-1', {
        maxBudgetUsd: 5.5,
        maxTurns: 40,
        maxDiscussionRounds: 6,
        maxIdenticalFailures: 3,
      });
    });

    it('renders idle guidance with PolicyGate notice when taskRun is null and rejects invalid limit edits', () => {
      const onUpdateCircuitBreaker = vi.fn();
      const { rerender } = render(
        <CircuitBreakerToggle
          taskRun={null}
          onUpdateCircuitBreaker={onUpdateCircuitBreaker}
        />,
      );

      expect(screen.getByText(/Beklemede/i)).toBeTruthy();
      expect(
        screen.getByText(/Devre kesiciler kapansa dahi git push \/ ana dala merge \/ deploy onay kapısı aktif kalır\./i),
      ).toBeTruthy();

      rerender(
        <CircuitBreakerToggle
          taskRun={makeTaskRun()}
          onUpdateCircuitBreaker={onUpdateCircuitBreaker}
        />,
      );

      const budgetInput = screen.getByLabelText(/Maks\. Bütçe/i) as HTMLInputElement;
      fireEvent.change(budgetInput, { target: { value: '0' } });
      fireEvent.click(screen.getByRole('button', { name: /Limitleri Kaydet/i }));

      expect(screen.getByRole('alert')).toBeTruthy();
      expect(onUpdateCircuitBreaker).not.toHaveBeenCalled();
    });
  });

  describe('TaskDagVisualizer', () => {
    it('renders empty state when subtasks are missing and survives cyclic dependencies safely', () => {
      const task = makeTaskRun();
      const { rerender } = render(
        <TaskDagVisualizer taskRun={task} subtasks={[]} agents={sampleAgents} />,
      );

      expect(screen.getByText(/henüz DAG alt görevi planlanmadı/i)).toBeTruthy();

      const cyclicNodes: SubtaskNode[] = [
        {
          id: 'sub-a',
          taskRunId: 'task-1',
          assignedAgentId: 'unknown-agent',
          title: 'Döngüsel Düğüm A',
          acceptanceCriteria: 'Kriter A',
          dependsOnIds: ['sub-b'],
          status: 'BLOCKED',
          worktreePath: null,
          lastErrorHash: null,
          identicalFailureCount: 0,
          resultSummary: null,
        },
        {
          id: 'sub-b',
          taskRunId: 'task-1',
          assignedAgentId: 'agent-backend',
          title: 'Döngüsel Düğüm B',
          acceptanceCriteria: 'Kriter B',
          dependsOnIds: ['sub-a'],
          status: 'PENDING',
          worktreePath: null,
          lastErrorHash: null,
          identicalFailureCount: 0,
          resultSummary: null,
        },
      ];

      rerender(
        <TaskDagVisualizer taskRun={task} subtasks={cyclicNodes} agents={sampleAgents} />,
      );

      expect(screen.getByText('unknown-agent')).toBeTruthy();
      expect(screen.getByText('BLOCKED')).toBeTruthy();
      expect(screen.getByText('PENDING')).toBeTruthy();
    });
    it('renders subtask nodes, dependency tags, status badges, worktree badge, and identical failure pill', () => {
      const task = makeTaskRun();
      const subtasks: SubtaskNode[] = [
        {
          id: 'sub-1',
          taskRunId: 'task-1',
          assignedAgentId: 'agent-backend',
          title: 'JWT Doğrulama Middleware',
          acceptanceCriteria: 'Token doğrulama ve 401 testi geçmeli',
          dependsOnIds: [],
          status: 'COMPLETED',
          worktreePath: 'C:/repo/.worktrees/sub-1',
          lastErrorHash: null,
          identicalFailureCount: 0,
          resultSummary: 'Middleware tamamlandı ve testler geçti.',
        },
        {
          id: 'sub-2',
          taskRunId: 'task-1',
          assignedAgentId: 'agent-frontend',
          title: 'Giriş Formu Entegrasyonu',
          acceptanceCriteria: 'Login formu API ile bağlanmalı',
          dependsOnIds: ['sub-1'],
          status: 'FAILED',
          worktreePath: 'C:/repo/.worktrees/sub-2',
          lastErrorHash: 'err-hash-1',
          identicalFailureCount: 2,
          resultSummary: null,
        },
      ];

      render(
        <TaskDagVisualizer
          taskRun={task}
          subtasks={subtasks}
          agents={sampleAgents}
        />,
      );

      expect(screen.getAllByText('JWT Doğrulama Middleware')).toHaveLength(2);
      expect(screen.getByText('Giriş Formu Entegrasyonu')).toBeTruthy();
      expect(screen.getByText('COMPLETED')).toBeTruthy();
      expect(screen.getByText('FAILED')).toBeTruthy();
      expect(screen.getByText(/@backend/)).toBeTruthy();
      expect(screen.getByText(/@frontend/)).toBeTruthy();
      expect(screen.getByText(/Bağımlılıklar/i)).toBeTruthy();
      const secondCard = screen.getByText('Giriş Formu Entegrasyonu').closest('article');
      expect(secondCard).not.toBeNull();
      expect(within(secondCard!).getByText('JWT Doğrulama Middleware')).toBeTruthy();
      expect(screen.getByText(/C:\/repo\/\.worktrees\/sub-1/)).toBeTruthy();
      expect(screen.getByText(/2x/)).toBeTruthy();
    });
  });

  describe('ApprovalBanner & DiffReviewModal', () => {
    const pendingApproval: ApprovalRequest = {
      id: 'app-1',
      taskRunId: 'task-1',
      subtaskId: 'sub-1',
      agentId: 'agent-backend',
      actionKind: 'git_push',
      payload: {
        command: 'git push origin ai-office/task-auth',
        targetBranch: 'main',
        sourceBranch: 'ai-office/task-auth',
        reason: 'Uzak repoya dal gönderimi kullanıcı onayı gerektirir.',
      },
      status: 'PENDING',
      reviewerNote: null,
      createdAt: 1_700_000_002_000,
      resolvedAt: null,
    };

    const resolvedApproval: ApprovalRequest = {
      ...pendingApproval,
      id: 'app-old',
      status: 'APPROVED',
      resolvedAt: 1_700_000_003_000,
    };

    const sampleDiff: TaskDiffResponseDto = {
      taskRunId: 'task-1',
      taskBranch: 'ai-office/task-auth',
      baseBranch: 'main',
      files: [
        {
          path: 'src/auth.ts',
          additions: 12,
          deletions: 3,
          status: 'modified',
        },
      ],
      diff: [
        'diff --git a/src/auth.ts b/src/auth.ts',
        '--- a/src/auth.ts',
        '+++ b/src/auth.ts',
        '@@ -1,4 +1,5 @@',
        '-export const mode = "legacy";',
        '+export const mode = "oauth2";',
      ].join('\n'),
    };

    it('renders pending approvals in ApprovalBanner and dispatches approve, reject, and inspect diff callbacks', () => {
      const onResolve = vi.fn();
      const onInspectDiff = vi.fn();

      render(
        <ApprovalBanner
          approvals={[pendingApproval, resolvedApproval]}
          agents={sampleAgents}
          onResolve={onResolve}
          onInspectDiff={onInspectDiff}
        />,
      );

      expect(screen.getByText('git_push')).toBeTruthy();
      expect(screen.getByText(/git push origin ai-office\/task-auth/)).toBeTruthy();
      expect(screen.getByText(/@backend/)).toBeTruthy();
      expect(screen.getByText(/1 Onay Bekliyor/i)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /Diff İncele/i }));
      expect(onInspectDiff).toHaveBeenCalledWith(pendingApproval);

      fireEvent.click(screen.getByRole('button', { name: /^Onayla$/i }));
      expect(onResolve).toHaveBeenCalledWith('app-1', { approved: true });

      fireEvent.click(screen.getByRole('button', { name: /^Reddet$/i }));
      expect(onResolve).toHaveBeenLastCalledWith('app-1', { approved: false });
    });

    it('renders DiffReviewModal diff lines, captures reviewerNote, and dispatches reject/approve decisions', async () => {
      const fetchDiff = vi.fn().mockResolvedValue(sampleDiff);
      const onResolve = vi.fn().mockResolvedValue(undefined);
      const onClose = vi.fn();

      const { rerender } = render(
        <DiffReviewModal
          isOpen={true}
          onClose={onClose}
          approval={pendingApproval}
          fetchDiff={fetchDiff}
          onResolve={onResolve}
        />,
      );

      await waitFor(() => {
        expect(fetchDiff).toHaveBeenCalledWith('task-1');
        expect(screen.getByText('src/auth.ts')).toBeTruthy();
      });

      expect(screen.getByText(/\+12/)).toBeTruthy();
      expect(screen.getByText(/-3/)).toBeTruthy();
      expect(screen.getByText(/@@ -1,4 \+1,5 @@/)).toBeTruthy();
      expect(screen.getByText(/\+export const mode = "oauth2";/)).toBeTruthy();
      expect(screen.getByText(/-export const mode = "legacy";/)).toBeTruthy();

      const noteInput = screen.getByLabelText(/İnceleme Notu/i) as HTMLTextAreaElement;
      fireEvent.change(noteInput, { target: { value: 'Önce entegrasyon testini ekleyin.' } });
      fireEvent.click(screen.getByRole('button', { name: /Reddet ve Geri Bildirim Gönder/i }));

      await waitFor(() => {
        expect(onResolve).toHaveBeenCalledWith('app-1', {
          approved: false,
          reviewerNote: 'Önce entegrasyon testini ekleyin.',
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      rerender(
        <DiffReviewModal
          isOpen={true}
          onClose={onClose}
          approval={pendingApproval}
          diffData={sampleDiff}
          onResolve={onResolve}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Onayla ve Uygula/i }));
      await waitFor(() => {
        expect(onResolve).toHaveBeenLastCalledWith('app-1', {
          approved: true,
        });
      });
    });

    it('hides ApprovalBanner when no approvals are pending and supports diff retry on fetch failure', async () => {
      const onResolve = vi.fn();
      const onInspectDiff = vi.fn();
      const { container } = render(
        <ApprovalBanner
          approvals={[resolvedApproval]}
          onResolve={onResolve}
          onInspectDiff={onInspectDiff}
        />,
      );
      expect(container.firstChild).toBeNull();

      const fetchDiff = vi
        .fn()
        .mockRejectedValueOnce(new Error('Daemon geçici olarak yanıt vermiyor'))
        .mockResolvedValueOnce(sampleDiff);

      render(
        <DiffReviewModal
          isOpen={true}
          onClose={vi.fn()}
          approval={pendingApproval}
          fetchDiff={fetchDiff}
          onResolve={onResolve}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText(/Daemon geçici olarak yanıt vermiyor/i)).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: /Tekrar Dene/i }));

      await waitFor(() => {
        expect(screen.getByText('src/auth.ts')).toBeTruthy();
      });
    });
  });

  describe('NotificationSettingsModal', () => {
    it('masks configured Telegram token without leaking secrets and submits validated updates', async () => {
      const settings: NotificationSettingsDto = {
        telegramBotTokenConfigured: true,
        telegramChatId: '-100123456',
        webhookUrl: 'https://hooks.example.com/office',
        desktopNotificationsEnabled: true,
      };
      const onSave = vi.fn().mockResolvedValue(undefined);
      const onClose = vi.fn();

      render(
        <NotificationSettingsModal
          isOpen={true}
          onClose={onClose}
          settings={settings}
          onSave={onSave}
        />,
      );

      expect(screen.getByText('Kayıtlı (Gizli)')).toBeTruthy();
      const tokenInput = screen.getByLabelText(/Telegram Bot Token/i) as HTMLInputElement;
      expect(tokenInput.type).toBe('password');
      expect(tokenInput.value).toBe('');

      const webhookInput = screen.getByLabelText(/Webhook URL/i) as HTMLInputElement;
      fireEvent.change(webhookInput, { target: { value: 'invalid-url' } });
      fireEvent.click(screen.getByRole('button', { name: /Kaydet/i }));

      expect(screen.getByText(/Geçerli bir Webhook URL/i)).toBeTruthy();
      expect(onSave).not.toHaveBeenCalled();

      fireEvent.change(webhookInput, { target: { value: 'https://hooks.example.com/new' } });
      const desktopToggle = screen.getByLabelText(/Masaüstü Bildirimleri/i) as HTMLInputElement;
      fireEvent.click(desktopToggle);

      fireEvent.click(screen.getByRole('button', { name: /Kaydet/i }));

      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith({
          desktopNotificationsEnabled: false,
          telegramChatId: '-100123456',
          webhookUrl: 'https://hooks.example.com/new',
        });
      });
    });

    it('supports clearing or rotating the write-only Telegram bot token', async () => {
      const settings: NotificationSettingsDto = {
        telegramBotTokenConfigured: true,
        telegramChatId: null,
        webhookUrl: null,
        desktopNotificationsEnabled: false,
      };
      const onSave = vi.fn().mockResolvedValue(undefined);
      const onClose = vi.fn();

      const { rerender } = render(
        <NotificationSettingsModal
          isOpen={true}
          onClose={onClose}
          settings={settings}
          onSave={onSave}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Tokenı Temizle/i }));
      fireEvent.click(screen.getByRole('button', { name: /Kaydet/i }));

      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith({
          desktopNotificationsEnabled: false,
          telegramChatId: null,
          webhookUrl: null,
          telegramBotToken: null,
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      rerender(
        <NotificationSettingsModal
          isOpen={true}
          onClose={onClose}
          settings={{ ...settings, telegramBotTokenConfigured: false }}
          onSave={onSave}
        />,
      );

      const tokenInput = screen.getByLabelText(/Telegram Bot Token/i) as HTMLInputElement;
      fireEvent.change(tokenInput, { target: { value: '987654:NEW-SECRET' } });
      fireEvent.click(screen.getByRole('button', { name: /Kaydet/i }));

      await waitFor(() => {
        expect(onSave).toHaveBeenLastCalledWith({
          desktopNotificationsEnabled: false,
          telegramChatId: null,
          webhookUrl: null,
          telegramBotToken: '987654:NEW-SECRET',
        });
      });
    });
  });
});
