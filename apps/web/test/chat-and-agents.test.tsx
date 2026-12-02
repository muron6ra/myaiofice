import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  AgentProfile,
  CliBackendStatus,
  McpServerConfig,
  MessageRecord,
  ProjectConfig,
  TaskRun,
  ThreadRecord,
  WsToolTraceEvent,
} from '@myaioffice/shared';
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from '@myaioffice/shared';
import {
  CollapsibleDiscussionCard,
  MentionInput,
  RouterBadge,
  UnifiedChatStream,
} from '@/components/chat';
import {
  AgentRosterSidebar,
  McpServersModal,
  ModelRoleEditorModal,
  ProjectSwitcherModal,
} from '@/components/agents';

afterEach(() => {
  cleanup();
});

const SAMPLE_AGENTS: AgentProfile[] = [
  {
    id: 'agent-router',
    projectId: null,
    slug: '@router',
    name: 'Router',
    roleKind: 'router',
    systemPrompt: 'Route messages',
    provider: 'openai',
    model: 'gpt-4o-mini',
    temperature: 0.1,
    maxContextTokens: 4000,
    builtinTools: [],
    mcpServerIds: [],
    isActive: true,
  },
  {
    id: 'agent-manager',
    projectId: null,
    slug: '@manager',
    name: 'Manager',
    roleKind: 'manager',
    systemPrompt: 'Plan tasks',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    temperature: 0.2,
    maxContextTokens: 32000,
    builtinTools: ['read_file', 'list_dir', 'ask_agent', 'propose_plan_update'],
    mcpServerIds: [],
    isActive: true,
  },
  {
    id: 'agent-backend',
    projectId: null,
    slug: '@backend',
    name: 'Backend Engineer',
    roleKind: 'specialist',
    systemPrompt: 'Implement backend APIs',
    provider: 'openai',
    model: 'gpt-4o',
    temperature: 0.2,
    maxContextTokens: 32000,
    builtinTools: ['read_file', 'write_file', 'run_command', 'ask_agent'],
    mcpServerIds: [],
    isActive: true,
  },
  {
    id: 'agent-qa',
    projectId: null,
    slug: '@qa',
    name: 'QA Engineer',
    roleKind: 'specialist',
    systemPrompt: 'Verify tests',
    provider: 'google',
    model: 'gemini-2.5-flash',
    temperature: 0.1,
    maxContextTokens: 32000,
    builtinTools: ['read_file', 'run_command'],
    mcpServerIds: [],
    isActive: true,
  },
  {
    id: 'agent-inactive',
    projectId: null,
    slug: '@archived',
    name: 'Archived Agent',
    roleKind: 'specialist',
    systemPrompt: 'Disabled',
    provider: 'ollama',
    model: 'qwen2.5-coder:14b',
    temperature: 0.2,
    maxContextTokens: 16000,
    builtinTools: [],
    mcpServerIds: [],
    isActive: false,
  },
];

const SAMPLE_PROJECTS: ProjectConfig[] = [
  {
    id: 'proj-1',
    name: 'MyAiOffice',
    rootPath: 'C:\\Projects\\MyAiOffice',
    protectedBranches: ['main', 'develop'],
    projectDigest: '',
    digestCommitSha: null,
    defaultCbConfig: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
    telegramChatId: null,
    createdAt: 1000,
  },
];

const SAMPLE_THREADS: ThreadRecord[] = [
  {
    id: 'thread-1',
    projectId: 'proj-1',
    title: 'Ana Görev Akışı',
    rollingSummary: '',
    summarizedUpToMsgId: null,
    createdAt: 1000,
  },
];

const SAMPLE_MCP_SERVERS: McpServerConfig[] = [
  {
    id: 'mcp-1',
    projectId: null,
    name: 'github',
    transport: 'stdio',
    commandOrUrl: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envKeys: ['GITHUB_TOKEN'],
    toolPolicies: {
      get_issue: 'read_only',
      create_pull_request: 'external_approval',
    },
    enabled: true,
  },
];

describe('Chat Components', () => {
  it('renders main_chat visibly and collapses internal_discussion + tool_trace until clicked', () => {
    const messages: MessageRecord[] = [
      {
        id: 'm1',
        threadId: 'thread-1',
        taskRunId: null,
        subtaskId: null,
        senderType: 'user',
        senderAgentId: null,
        visibility: 'main_chat',
        content: 'REST API endpointlerini düzelt.',
        metadata: {
          route: 'ASSIGN_SPECIALIST',
          targetAgentSlug: '@backend',
          usedRouterLlm: true,
          modelLabel: 'Ucuz Model',
        },
        createdAt: 1000,
      },
      {
        id: 'm2',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: 'sub-1',
        senderType: 'agent',
        senderAgentId: 'agent-backend',
        visibility: 'internal_discussion',
        content: 'Auth middleware token süresi ne olmalı?',
        metadata: {
          direction: 'question',
          round: 1,
          fromAgentSlug: '@backend',
          targetAgentSlug: '@qa',
        },
        createdAt: 1100,
      },
      {
        id: 'm3',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: 'sub-1',
        senderType: 'agent',
        senderAgentId: 'agent-qa',
        visibility: 'internal_discussion',
        content: 'Testlerde 15 dakika bekleniyor.',
        metadata: {
          direction: 'answer',
          round: 1,
          fromAgentSlug: '@qa',
          toAgentSlug: '@backend',
        },
        createdAt: 1200,
      },
      {
        id: 'm4',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: 'sub-1',
        senderType: 'agent',
        senderAgentId: 'agent-backend',
        visibility: 'main_chat',
        content: 'Auth endpointleri güncellendi ve testler geçti.',
        metadata: {},
        createdAt: 1500,
      },
    ];

    const toolTraces: WsToolTraceEvent[] = [
      {
        type: 'tool_trace',
        projectId: 'proj-1',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: 'sub-1',
        agentId: 'agent-backend',
        toolName: 'run_command',
        status: 'completed',
        summary: 'npm test exited 0 (12 passed)',
        createdAt: 1300,
      },
      {
        type: 'tool_trace',
        projectId: 'proj-1',
        threadId: 'thread-1',
        taskRunId: 'task-1',
        subtaskId: 'sub-1',
        agentId: 'agent-backend',
        toolName: 'run_command',
        status: 'approval_required',
        summary: 'git push origin task/1 requires user approval',
        createdAt: 1350,
      },
    ];

    render(
      <UnifiedChatStream
        messages={messages}
        toolTraces={toolTraces}
        agents={SAMPLE_AGENTS}
        streamingByAgent={{ 'agent-qa': 'Son doğrulama raporu hazırlanıyor...' }}
      />,
    );

    // Main chat messages and router badge are visible
    expect(screen.getByText('REST API endpointlerini düzelt.')).toBeTruthy();
    expect(screen.getByText('Auth endpointleri güncellendi ve testler geçti.')).toBeTruthy();
    expect(screen.getByText(/Yönlendirici -> @backend \(Ucuz Model\)/i)).toBeTruthy();

    // Streaming agent preview bubble is visible
    expect(screen.getByText('Son doğrulama raporu hazırlanıyor...')).toBeTruthy();

    // Collapsible card header shows total step count (2 internal messages + 2 tool traces = 4 adım)
    const toggleBtn = screen.getByRole('button', {
      name: /Ajan İç Tartışması & Araç Çağrıları \(4 adım\)/i,
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // Internal details are hidden while collapsed
    expect(screen.queryByText('Auth middleware token süresi ne olmalı?')).toBeNull();
    expect(screen.queryByText('npm test exited 0 (12 passed)')).toBeNull();

    // Clicking expands the card and reveals discussion Q&A and tool traces
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Auth middleware token süresi ne olmalı?')).toBeTruthy();
    expect(screen.getByText('Testlerde 15 dakika bekleniyor.')).toBeTruthy();
    expect(screen.getByText('npm test exited 0 (12 passed)')).toBeTruthy();
    expect(screen.getByText('git push origin task/1 requires user approval')).toBeTruthy();
    expect(screen.getByText('@backend -> @qa')).toBeTruthy();
    expect(screen.getByText(/approval_required/i)).toBeTruthy();
  });

  it('renders RouterBadge variants and onboarding prompts when empty', () => {
    const onSelectPrompt = vi.fn();
    render(
      <div>
        <RouterBadge route="ASSIGN_SPECIALIST" targetAgentSlug="@qa" usedRouterLlm={false} />
        <RouterBadge route="ESCALATE_MANAGER" usedRouterLlm={true} />
        <UnifiedChatStream
          messages={[]}
          agents={SAMPLE_AGENTS}
          onSelectPrompt={onSelectPrompt}
        />
      </div>,
    );

    expect(screen.getByText('@qa Doğrudan Atandı')).toBeTruthy();
    expect(screen.getByText('Yönlendirici -> Yönetici DAG Planı')).toBeTruthy();

    const promptBtn = screen.getByRole('button', { name: /Proje mimarisini özetle/i });
    fireEvent.click(promptBtn);
    expect(onSelectPrompt).toHaveBeenCalledTimes(1);
  });

  it('supports CollapsibleDiscussionCard standalone defaultCollapsed and statuses', () => {
    const trace: WsToolTraceEvent = {
      type: 'tool_trace',
      projectId: 'proj-1',
      threadId: 'thread-1',
      taskRunId: 'task-9',
      agentId: 'agent-qa',
      toolName: 'write_file',
      status: 'failed',
      summary: 'Permission denied on protected path',
      createdAt: 2000,
    };
    render(
      <CollapsibleDiscussionCard
        taskRunId="task-9"
        discussionMessages={[]}
        toolTraces={[trace]}
        agents={SAMPLE_AGENTS}
      />,
    );
    const btn = screen.getByRole('button', {
      name: /Ajan İç Tartışması & Araç Çağrıları \(1 adım\)/i,
    });
    expect(screen.queryByText('Permission denied on protected path')).toBeNull();
    fireEvent.click(btn);
    expect(screen.getByText('Permission denied on protected path')).toBeTruthy();
    expect(screen.getByText(/failed/i)).toBeTruthy();
  });

  it('MentionInput shows @ autocomplete for active agents and submits { content, targetAgentSlug }', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(
      <MentionInput
        agents={SAMPLE_AGENTS}
        hasActiveProject={true}
        hasActiveThread={true}
        onSend={onSend}
      />,
    );

    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: '@back', selectionStart: 5 } });

    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getByText('@backend')).toBeTruthy();
    expect(within(listbox).getByText(/openai \/ gpt-4o/i)).toBeTruthy();
    // Inactive agent must not appear in autocomplete
    expect(within(listbox).queryByText('@archived')).toBeNull();

    // Select @backend
    fireEvent.click(within(listbox).getByRole('option', { name: /@backend/i }));

    // Add task text and press Enter to send
    fireEvent.change(textarea, {
      target: { value: '@backend kullanıcı rotasını ekle', selectionStart: 31 },
    });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    expect(onSend).toHaveBeenCalledWith({
      content: '@backend kullanıcı rotasını ekle',
      targetAgentSlug: '@backend',
    });
  });

  it('MentionInput disables input when no active project or thread and supports Shift+Enter newline', async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <MentionInput
        agents={SAMPLE_AGENTS}
        hasActiveProject={false}
        hasActiveThread={false}
        onSend={onSend}
      />,
    );

    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Gönder/i }) as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <MentionInput
        agents={SAMPLE_AGENTS}
        hasActiveProject={true}
        hasActiveThread={true}
        onSend={onSend}
      />,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    fireEvent.change(textarea, { target: { value: 'İlk satır', selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();

    // Toggle circuitBreakerMode override to disabled and send
    fireEvent.click(screen.getByRole('button', { name: /Devre kesici modu değiştir/i }));
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith({
        content: 'İlk satır',
        circuitBreakerMode: 'disabled',
      });
    });
    await waitFor(() => {
      expect(textarea.value).toBe('');
    });
  });

  it('MentionInput handles failed onSend via Enter and click without unhandled rejection and preserves draft', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('Network offline'));
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      render(
        <MentionInput
          agents={SAMPLE_AGENTS}
          hasActiveProject={true}
          hasActiveThread={true}
          onSend={onSend}
        />,
      );

      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
      const sendBtn = screen.getByRole('button', { name: /^Gönder$/i }) as HTMLButtonElement;

      fireEvent.change(textarea, { target: { value: 'Deneme mesajı', selectionStart: 13 } });
      fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
      await waitFor(() => {
        expect(onSend).toHaveBeenCalledTimes(1);
        expect(sendBtn.disabled).toBe(false);
      });
      expect(textarea.value).toBe('Deneme mesajı');

      fireEvent.click(sendBtn);
      await waitFor(() => {
        expect(onSend).toHaveBeenCalledTimes(2);
        expect(sendBtn.disabled).toBe(false);
      });
      expect(textarea.value).toBe('Deneme mesajı');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

describe('Agent, Project & MCP Modals and Sidebar', () => {
  it('AgentRosterSidebar displays grouped employees, working indicator, project/MCP/thread actions', async () => {
    const onOpenProjectSwitcher = vi.fn();
    const onSelectThread = vi.fn();
    const onCreateThread = vi.fn();
    const onOpenMcpModal = vi.fn();
    const onAddAgent = vi.fn();
    const onEditAgent = vi.fn();

    render(
      <AgentRosterSidebar
        projects={SAMPLE_PROJECTS}
        activeProjectId="proj-1"
        threads={SAMPLE_THREADS}
        activeThreadId="thread-1"
        agents={SAMPLE_AGENTS}
        mcpServers={SAMPLE_MCP_SERVERS}
        workingAgentIds={['agent-backend']}
        onOpenProjectSwitcher={onOpenProjectSwitcher}
        onSelectThread={onSelectThread}
        onCreateThread={onCreateThread}
        onOpenMcpModal={onOpenMcpModal}
        onAddAgent={onAddAgent}
        onEditAgent={onEditAgent}
      />,
    );

    expect(screen.getByText('MyAiOffice')).toBeTruthy();
    expect(screen.getByText('Ana Görev Akışı')).toBeTruthy();
    expect(screen.getByText('Backend Engineer')).toBeTruthy();
    expect(screen.getByText('openai / gpt-4o')).toBeTruthy();

    // Live working indicator for Backend Engineer
    expect(screen.getByLabelText(/Backend Engineer çalışıyor/i)).toBeTruthy();

    const newThreadBtn = screen.getByRole('button', {
      name: /\+ Yeni Sohbet/i,
    }) as HTMLButtonElement;
    fireEvent.click(newThreadBtn);
    await waitFor(() => {
      expect(onCreateThread).toHaveBeenCalledTimes(1);
      expect(newThreadBtn.disabled).toBe(false);
    });

    fireEvent.click(screen.getByRole('button', { name: /MCP Sunucuları/i }));
    expect(onOpenMcpModal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /\+ Çalışan Ekle/i }));
    expect(onAddAgent).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Backend Engineer düzenle/i }));
    expect(onEditAgent).toHaveBeenCalledWith(SAMPLE_AGENTS[2]);
  });

  it('ModelRoleEditorModal edits provider + model + maxContextTokens and submits exact partial hot-swap payload', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={SAMPLE_AGENTS[2]} // @backend (openai / gpt-4o / 32000)
        mcpServers={SAMPLE_MCP_SERVERS}
        onClose={onClose}
        onSave={onSave}
        onDelete={onDelete}
      />,
    );

    const providerSelect = screen.getByLabelText(/Sağlayıcı/i);
    const modelInput = screen.getByLabelText(/^Model/i);
    const maxTokensInput = screen.getByLabelText(/Maksimum Bağlam Token/i);

    fireEvent.change(providerSelect, { target: { value: 'anthropic' } });
    fireEvent.change(modelInput, { target: { value: 'claude-sonnet-4-20250514' } });
    fireEvent.change(maxTokensInput, { target: { value: '64000' } });

    fireEvent.click(screen.getByRole('button', { name: /Değişiklikleri Kaydet|Kaydet/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith({
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      maxContextTokens: 64000,
    });

    // Non-core specialist can be deleted
    fireEvent.click(screen.getByRole('button', { name: /Çalışanı Sil/i }));
    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith('agent-backend');
    });
  });

  it('ModelRoleEditorModal protects core router/manager roles from deletion', () => {
    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={SAMPLE_AGENTS[0]} // @router
        mcpServers={SAMPLE_MCP_SERVERS}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: /Çalışanı Sil/i })).toBeNull();
    expect(screen.getByText(/Çekirdek roller \(Router\/Yönetici\) silinemez/i)).toBeTruthy();
  });

  it('ProjectSwitcherModal validates and submits new project payload', async () => {
    const onSelectProject = vi.fn();
    const onCreateProject = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <ProjectSwitcherModal
        isOpen={true}
        projects={SAMPLE_PROJECTS}
        activeProjectId="proj-1"
        onClose={onClose}
        onSelectProject={onSelectProject}
        onCreateProject={onCreateProject}
      />,
    );

    // Invalid empty submit shows validation error and does not invoke callback
    fireEvent.click(screen.getByRole('button', { name: /Proje Oluştur/i }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onCreateProject).not.toHaveBeenCalled();

    // Fill valid project fields
    fireEvent.change(screen.getByLabelText(/Proje Adı/i), {
      target: { value: 'Yeni Servis' },
    });
    fireEvent.change(screen.getByLabelText(/Kök Dizin Yolu/i), {
      target: { value: 'C:\\Repos\\yeni-servis' },
    });
    fireEvent.change(screen.getByLabelText(/Korumalı Dallar/i), {
      target: { value: 'main, release' },
    });
    fireEvent.change(screen.getByLabelText(/Maksimum Bütçe/i), {
      target: { value: '5' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Proje Oluştur/i }));

    await waitFor(() => {
      expect(onCreateProject).toHaveBeenCalledTimes(1);
    });
    expect(onCreateProject).toHaveBeenCalledWith({
      name: 'Yeni Servis',
      rootPath: 'C:\\Repos\\yeni-servis',
      protectedBranches: ['main', 'release'],
      defaultCbConfig: {
        mode: 'enabled',
        maxBudgetUsd: 5,
        maxTurns: 40,
        maxDiscussionRounds: 6,
        maxIdenticalFailures: 3,
      },
      telegramChatId: null,
    });
  });

  it('McpServersModal validates and submits new MCP server payload and toggles enablement', async () => {
    const onCreateServer = vi.fn().mockResolvedValue(undefined);
    const onUpdateServer = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <McpServersModal
        isOpen={true}
        mcpServers={SAMPLE_MCP_SERVERS}
        activeProjectId="proj-1"
        onClose={onClose}
        onCreateServer={onCreateServer}
        onUpdateServer={onUpdateServer}
      />,
    );

    // Toggle existing server enablement
    fireEvent.click(screen.getByRole('button', { name: /github devre dışı bırak/i }));
    expect(onUpdateServer).toHaveBeenCalledWith('mcp-1', { enabled: false });

    // Empty submit fails validation
    fireEvent.click(screen.getByRole('button', { name: /MCP Sunucusu Ekle/i }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(onCreateServer).not.toHaveBeenCalled();

    // Fill valid new MCP server
    fireEvent.change(screen.getByLabelText(/Sunucu Adı/i), {
      target: { value: 'linear' },
    });
    fireEvent.change(screen.getByLabelText(/Taşıma Protokolü/i), {
      target: { value: 'streamable_http' },
    });
    fireEvent.change(screen.getByLabelText(/Komut veya URL/i), {
      target: { value: 'https://mcp.linear.app/mcp' },
    });
    fireEvent.change(screen.getByLabelText(/Ortam Değişkeni Anahtarları/i), {
      target: { value: 'LINEAR_API_KEY' },
    });

    // Add per-tool policy
    fireEvent.change(screen.getByLabelText(/Araç Adı/i), {
      target: { value: 'create_issue' },
    });
    fireEvent.change(screen.getByLabelText(/Araç Politikası/i), {
      target: { value: 'external_approval' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Politika Ekle/i }));

    fireEvent.click(screen.getByRole('button', { name: /MCP Sunucusu Ekle/i }));

    await waitFor(() => {
      expect(onCreateServer).toHaveBeenCalledTimes(1);
    });
    expect(onCreateServer).toHaveBeenCalledWith({
      projectId: 'proj-1',
      name: 'linear',
      transport: 'streamable_http',
      commandOrUrl: 'https://mcp.linear.app/mcp',
      args: [],
      envKeys: ['LINEAR_API_KEY'],
      toolPolicies: {
        create_issue: 'external_approval',
      },
      enabled: true,
    });
  });

  it('AgentRosterSidebar disables + Yeni Sohbet while pending and catches rejected onCreateThread', async () => {
    let rejectFirst!: (err: Error) => void;
    const onCreateThread = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    render(
      <AgentRosterSidebar
        projects={SAMPLE_PROJECTS}
        activeProjectId="proj-1"
        threads={SAMPLE_THREADS}
        activeThreadId="thread-1"
        agents={SAMPLE_AGENTS}
        mcpServers={SAMPLE_MCP_SERVERS}
        onOpenProjectSwitcher={vi.fn()}
        onSelectThread={vi.fn()}
        onCreateThread={onCreateThread}
        onOpenMcpModal={vi.fn()}
        onAddAgent={vi.fn()}
        onEditAgent={vi.fn()}
      />,
    );

    const newThreadBtn = screen.getByRole('button', {
      name: /\+ Yeni Sohbet/i,
    }) as HTMLButtonElement;

    fireEvent.click(newThreadBtn);
    expect(newThreadBtn.disabled).toBe(true);
    fireEvent.click(newThreadBtn);
    expect(onCreateThread).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('Thread create failed'));
    await waitFor(() => {
      expect(newThreadBtn.disabled).toBe(false);
    });
  });

  it('ProjectSwitcherModal catches rejected onDeleteProject with inline alert and closes on Escape', async () => {
    const onDeleteProject = vi
      .fn()
      .mockRejectedValueOnce(new Error('Proje silinemedi: aktif görev var'));
    const onClose = vi.fn();

    render(
      <ProjectSwitcherModal
        isOpen={true}
        projects={SAMPLE_PROJECTS}
        activeProjectId="proj-1"
        onClose={onClose}
        onSelectProject={vi.fn()}
        onCreateProject={vi.fn()}
        onDeleteProject={onDeleteProject}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /MyAiOffice sil/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        'Proje silinemedi: aktif görev var',
      );
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('McpServersModal preserves comma-containing args on round-trip, handles toggle failure, and closes on Escape', async () => {
    const serverWithCommaArg: McpServerConfig = {
      id: 'mcp-comma',
      projectId: 'proj-1',
      name: 'custom-cli',
      transport: 'stdio',
      commandOrUrl: 'npx',
      args: ['-y', '--filter=a,b', '--dir', 'C:\\My Folder\\mcp'],
      envKeys: [],
      toolPolicies: {},
      enabled: true,
    };

    const onUpdateServer = vi
      .fn()
      .mockRejectedValueOnce(new Error('MCP sunucusu güncellenemedi'))
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    render(
      <McpServersModal
        isOpen={true}
        mcpServers={[serverWithCommaArg]}
        activeProjectId="proj-1"
        onClose={onClose}
        onCreateServer={vi.fn()}
        onUpdateServer={onUpdateServer}
        onDeleteServer={vi.fn()}
      />,
    );

    // Toggle rejection shows inline alert without unhandled rejection
    fireEvent.click(screen.getByRole('button', { name: /custom-cli devre dışı bırak/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('MCP sunucusu güncellenemedi');
    });

    // Edit and re-save round-trip preserves '--filter=a,b' and quoted space arg as intact items
    fireEvent.click(screen.getByRole('button', { name: /custom-cli düzenle/i }));
    fireEvent.click(screen.getByRole('button', { name: /Sunucuyu Güncelle/i }));

    await waitFor(() => {
      expect(onUpdateServer).toHaveBeenCalledTimes(2);
      const submitBtn = screen.getByRole('button', {
        name: /MCP Sunucusu Ekle/i,
      }) as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(false);
    });
    expect(onUpdateServer).toHaveBeenLastCalledWith('mcp-comma', {
      name: 'custom-cli',
      transport: 'stdio',
      commandOrUrl: 'npx',
      args: ['-y', '--filter=a,b', '--dir', 'C:\\My Folder\\mcp'],
      envKeys: [],
      toolPolicies: {},
      enabled: true,
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ModelRoleEditorModal closes on Escape when open', () => {
    const onClose = vi.fn();
    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={SAMPLE_AGENTS[2]}
        mcpServers={SAMPLE_MCP_SERVERS}
        onClose={onClose}
        onSave={vi.fn()}
      />,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ModelRoleEditorModal supports cli_agent creation with live backend badges, executionMode, reuseSession, subModel, and effort', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const cliBackends: CliBackendStatus[] = [
      {
        backend: 'agy',
        installed: true,
        executablePath: 'C:\\Tools\\agy.cmd',
        supportsResume: true,
        supportsJsonOutput: true,
      },
      {
        backend: 'gemini',
        installed: false,
        executablePath: null,
        supportsResume: true,
        supportsJsonOutput: true,
      },
      {
        backend: 'claude',
        installed: false,
        executablePath: null,
        supportsResume: true,
        supportsJsonOutput: true,
      },
      {
        backend: 'codex',
        installed: false,
        executablePath: null,
        supportsResume: true,
        supportsJsonOutput: true,
      },
    ];

    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={null}
        projectId="proj-1"
        mcpServers={SAMPLE_MCP_SERVERS}
        cliBackends={cliBackends}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Çalışan Adı/i), {
      target: { value: 'Yerel CLI Kodlayıcı' },
    });
    fireEvent.change(screen.getByLabelText(/Kısa Ad/i), {
      target: { value: '@clicoder' },
    });
    fireEvent.change(screen.getByLabelText(/Sağlayıcı/i), {
      target: { value: 'cli_agent' },
    });

    const modelInput = screen.getByLabelText(/^Model$/i) as HTMLInputElement;
    expect(modelInput.value).toBe('agy');
    expect(screen.getByText('Kurulu')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/CLI Aracı/i), {
      target: { value: 'gemini' },
    });
    expect(modelInput.value).toBe('gemini');
    expect(screen.getByText('Kurulu Değil')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Çalışma Modu/i), {
      target: { value: 'autonomous_subprocess' },
    });

    const reuseCheckbox = screen.getByLabelText(/Oturum Devamlılığı/i) as HTMLInputElement;
    expect(reuseCheckbox.checked).toBe(true);
    fireEvent.click(reuseCheckbox);
    expect(reuseCheckbox.checked).toBe(false);

    fireEvent.change(screen.getByLabelText(/Alt Model/i), {
      target: { value: 'gemini-2.5-pro' },
    });
    fireEvent.change(screen.getByLabelText(/Akıl Yürütme Eforu/i), {
      target: { value: 'high' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Çalışanı Oluştur/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        name: 'Yerel CLI Kodlayıcı',
        slug: '@clicoder',
        provider: 'cli_agent',
        model: 'gemini',
        cliConfig: {
          backend: 'gemini',
          executionMode: 'autonomous_subprocess',
          reuseSession: false,
          extraArgs: [],
          subModel: 'gemini-2.5-pro',
          effort: 'high',
        },
      }),
    );
  });

  it('ModelRoleEditorModal hot-swaps cliConfig including custom command and extraArgs cleanly', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const cliAgent: AgentProfile = {
      id: 'agent-cli-1',
      projectId: 'proj-1',
      slug: '@cli',
      name: 'CLI Specialist',
      roleKind: 'specialist',
      systemPrompt: 'Use local CLI.',
      provider: 'cli_agent',
      model: 'agy',
      temperature: 0.2,
      maxContextTokens: 32000,
      builtinTools: ['read_file'],
      mcpServerIds: [],
      isActive: true,
      cliConfig: {
        backend: 'agy',
        executionMode: 'hybrid',
        extraArgs: [],
        reuseSession: true,
      },
    };

    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={cliAgent}
        mcpServers={SAMPLE_MCP_SERVERS}
        cliBackends={[
          {
            backend: 'agy',
            installed: true,
            executablePath: '/usr/bin/agy',
            supportsResume: true,
            supportsJsonOutput: true,
          },
        ]}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    expect(screen.getByText('Kurulu')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/CLI Aracı/i), {
      target: { value: 'custom' },
    });
    const customReuseCheckbox = screen.getByLabelText(/Oturum Devamlılığı/i) as HTMLInputElement;
    expect(customReuseCheckbox.disabled).toBe(true);
    expect(customReuseCheckbox.checked).toBe(false);

    // Submitting custom backend with empty command fails inline validation
    fireEvent.click(screen.getByRole('button', { name: /Değişiklikleri Kaydet/i }));
    expect(screen.getByRole('alert').textContent).toContain('komut');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Özel Komut/i), {
      target: { value: 'my-local-agent' },
    });
    fireEvent.change(screen.getByLabelText(/Ek Argümanlar/i), {
      target: { value: '--mode "fast run"' },
    });
    fireEvent.change(screen.getByLabelText(/Çalışma Modu/i), {
      target: { value: 'autonomous_subprocess' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Değişiklikleri Kaydet/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith({
      model: 'custom',
      cliConfig: {
        backend: 'custom',
        executionMode: 'autonomous_subprocess',
        command: 'my-local-agent',
        extraArgs: ['--mode', 'fast run'],
        reuseSession: false,
      },
    });
  });

  it('ModelRoleEditorModal disables reuseSession for codex and requires non-empty command for custom on create', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelRoleEditorModal
        isOpen={true}
        agent={null}
        projectId="proj-1"
        mcpServers={SAMPLE_MCP_SERVERS}
        cliBackends={[
          {
            backend: 'codex',
            installed: true,
            executablePath: '/usr/bin/codex',
            supportsResume: false,
            supportsJsonOutput: true,
          },
          {
            backend: 'custom',
            installed: true,
            executablePath: null,
            supportsResume: false,
            supportsJsonOutput: false,
          },
        ]}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Çalışan Adı/i), { target: { value: 'Codex Bot' } });
    fireEvent.change(screen.getByLabelText(/Kısa Ad/i), { target: { value: '@codex' } });
    fireEvent.change(screen.getByLabelText(/Sağlayıcı/i), { target: { value: 'cli_agent' } });
    fireEvent.change(screen.getByLabelText(/CLI Aracı/i), { target: { value: 'codex' } });

    const reuseCheckbox = screen.getByLabelText(/Oturum Devamlılığı/i) as HTMLInputElement;
    expect(reuseCheckbox.disabled).toBe(true);
    expect(reuseCheckbox.checked).toBe(false);

    fireEvent.change(screen.getByLabelText(/CLI Aracı/i), { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: /Çalışanı Oluştur/i }));
    expect(screen.getByRole('alert').textContent).toContain('komut');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Özel Komut/i), { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: /Çalışanı Oluştur/i }));
    expect(screen.getByRole('alert').textContent).toContain('komut');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/CLI Aracı/i), { target: { value: 'codex' } });
    fireEvent.click(screen.getByRole('button', { name: /Çalışanı Oluştur/i }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        cliConfig: expect.objectContaining({
          backend: 'codex',
          reuseSession: false,
        }),
      }),
    );
  });
});
