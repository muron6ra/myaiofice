import type {
  AgentProfile,
  ApprovalRequest,
  ApprovalStatus,
  CliBackendStatus,
  CreateAgentInputSchema,
  CreateMcpServerInputSchema,
  CreateProjectInputSchema,
  CreateThreadInput,
  McpServerConfig,
  MessageRecord,
  MessageVisibility,
  NotificationSettingsDto,
  OllamaDiscoveryResult,
  PostMessageInput,
  PostMessageResponseDto,
  ProjectConfig,
  ResolveApprovalInput,
  SubtaskNode,
  TaskDiffResponseDto,
  TaskRun,
  ThreadRecord,
  TokenMetricsSummaryDto,
  UpdateAgentInput,
  UpdateMcpServerInput,
  UpdateNotificationSettingsInput,
  UpdateProjectInput,
  UpdateTaskCircuitBreakerInput,
} from '@myaioffice/shared';

/** Input payload for project creation (allows defaulted fields to be omitted). */
export type CreateProjectPayload = (typeof CreateProjectInputSchema)['_input'];

/** Input payload for agent creation (allows defaulted fields to be omitted). */
export type CreateAgentPayload = (typeof CreateAgentInputSchema)['_input'];

/** Input payload for MCP server creation (allows defaulted fields to be omitted). */
export type CreateMcpServerPayload = (typeof CreateMcpServerInputSchema)['_input'];

/** Daemon health check payload. */
export interface HealthResponse {
  status: string;
  version: string;
  uptimeMs: number;
}

/** Detailed task state including its DAG subtasks. */
export interface TaskDetailResponse {
  taskRun: TaskRun;
  subtasks: SubtaskNode[];
}

/** Query filters for listing thread messages. */
export interface ListMessagesParams {
  visibility?: MessageVisibility;
  limit?: number;
  afterMessageId?: string;
}

/** Query filters for listing approval requests. */
export interface ListApprovalsParams {
  projectId?: string;
  status?: ApprovalStatus;
}

/** Query filters for fetching aggregated token metrics. */
export interface GetTokenMetricsParams {
  projectId?: string;
  taskRunId?: string;
}

/** Configuration options for OfficeApiClient. */
export interface OfficeApiClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Structured HTTP error thrown when the daemon returns a non-2xx response. */
export class ApiClientError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.details = details;
  }
}

function resolveDefaultBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_DAEMON_URL?.trim();
  return (configured && configured.length > 0 ? configured : 'http://127.0.0.1:4310').replace(/\/+$/, '');
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    rawText = '';
  }

  let message = response.statusText || `HTTP ${response.status}`;
  let details: unknown;

  if (rawText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        if (typeof record.message === 'string' && record.message.trim().length > 0) {
          message = record.message;
        } else if (typeof record.error === 'string' && record.error.trim().length > 0) {
          message = record.error;
        }
        details = 'details' in record ? record.details ?? parsed : parsed;
      } else {
        message = rawText.trim();
      }
    } catch {
      message = rawText.trim();
    }
  }

  return new ApiClientError(response.status, message, details);
}

/** Typed REST client for all MyAiOffice daemon endpoints. */
export class OfficeApiClient {
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options?: OfficeApiClientOptions) {
    this.baseUrl = (options?.baseUrl?.trim() || resolveDefaultBaseUrl()).replace(/\/+$/, '');
    this.fetchFn = options?.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    };

    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    if (text.trim().length === 0) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/api/health');
  }

  listProjects(): Promise<ProjectConfig[]> {
    return this.request<ProjectConfig[]>('/api/projects');
  }

  createProject(input: CreateProjectPayload): Promise<ProjectConfig> {
    return this.request<ProjectConfig>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateProject(id: string, input: UpdateProjectInput): Promise<ProjectConfig> {
    return this.request<ProjectConfig>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  deleteProject(id: string): Promise<void> {
    return this.request<void>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listAgents(projectId?: string): Promise<AgentProfile[]> {
    const query = buildQuery({ projectId });
    return this.request<AgentProfile[]>(`/api/agents${query}`);
  }

  createAgent(input: CreateAgentPayload): Promise<AgentProfile> {
    return this.request<AgentProfile>('/api/agents', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateAgent(id: string, input: UpdateAgentInput): Promise<AgentProfile> {
    return this.request<AgentProfile>(`/api/agents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  deleteAgent(id: string): Promise<void> {
    return this.request<void>(`/api/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listMcpServers(projectId?: string): Promise<McpServerConfig[]> {
    const query = buildQuery({ projectId });
    return this.request<McpServerConfig[]>(`/api/mcp-servers${query}`);
  }

  createMcpServer(input: CreateMcpServerPayload): Promise<McpServerConfig> {
    return this.request<McpServerConfig>('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateMcpServer(id: string, input: UpdateMcpServerInput): Promise<McpServerConfig> {
    return this.request<McpServerConfig>(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  deleteMcpServer(id: string): Promise<void> {
    return this.request<void>(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listThreads(projectId: string): Promise<ThreadRecord[]> {
    const query = buildQuery({ projectId });
    return this.request<ThreadRecord[]>(`/api/threads${query}`);
  }

  createThread(input: CreateThreadInput): Promise<ThreadRecord> {
    return this.request<ThreadRecord>('/api/threads', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  listMessages(threadId: string, params?: ListMessagesParams): Promise<MessageRecord[]> {
    const query = buildQuery({
      visibility: params?.visibility,
      limit: params?.limit,
      afterMessageId: params?.afterMessageId,
    });
    return this.request<MessageRecord[]>(`/api/threads/${encodeURIComponent(threadId)}/messages${query}`);
  }

  postMessage(threadId: string, input: PostMessageInput): Promise<PostMessageResponseDto> {
    return this.request<PostMessageResponseDto>(
      `/api/threads/${encodeURIComponent(threadId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  listTasks(projectId: string): Promise<TaskRun[]> {
    const query = buildQuery({ projectId });
    return this.request<TaskRun[]>(`/api/tasks${query}`);
  }

  getTask(id: string): Promise<TaskDetailResponse> {
    return this.request<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(id)}`);
  }

  updateTaskCircuitBreaker(id: string, input: UpdateTaskCircuitBreakerInput): Promise<TaskRun> {
    return this.request<TaskRun>(`/api/tasks/${encodeURIComponent(id)}/circuit-breaker`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  getTaskDiff(id: string): Promise<TaskDiffResponseDto> {
    return this.request<TaskDiffResponseDto>(`/api/tasks/${encodeURIComponent(id)}/diff`);
  }

  listApprovals(
    paramsOrProjectId?: ListApprovalsParams | string,
    status?: ApprovalStatus,
  ): Promise<ApprovalRequest[]> {
    const params: ListApprovalsParams =
      typeof paramsOrProjectId === 'string'
        ? { projectId: paramsOrProjectId, status }
        : (paramsOrProjectId ?? {});
    const query = buildQuery({ projectId: params.projectId, status: params.status });
    return this.request<ApprovalRequest[]>(`/api/approvals${query}`);
  }

  resolveApproval(id: string, input: ResolveApprovalInput): Promise<ApprovalRequest> {
    return this.request<ApprovalRequest>(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getTokenMetrics(
    paramsOrProjectId?: GetTokenMetricsParams | string,
    taskRunId?: string,
  ): Promise<TokenMetricsSummaryDto> {
    const params: GetTokenMetricsParams =
      typeof paramsOrProjectId === 'string'
        ? { projectId: paramsOrProjectId, taskRunId }
        : (paramsOrProjectId ?? {});
    const query = buildQuery({ projectId: params.projectId, taskRunId: params.taskRunId });
    return this.request<TokenMetricsSummaryDto>(`/api/metrics/tokens${query}`);
  }

  getNotificationSettings(): Promise<NotificationSettingsDto> {
    return this.request<NotificationSettingsDto>('/api/settings/notifications');
  }

  updateNotificationSettings(
    input: UpdateNotificationSettingsInput,
  ): Promise<NotificationSettingsDto> {
    return this.request<NotificationSettingsDto>('/api/settings/notifications', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  listCliBackends(): Promise<CliBackendStatus[]> {
    return this.request<CliBackendStatus[]>('/api/system/cli-backends');
  }

  listOllamaModels(): Promise<OllamaDiscoveryResult> {
    return this.request<OllamaDiscoveryResult>('/api/system/ollama-models');
  }
}

/** Default shared API client singleton targeting the configured daemon URL. */
export const officeApi = new OfficeApiClient();
