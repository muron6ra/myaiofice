import type {
  AgentProfile,
  ApprovalRequest,
  McpServerConfig,
  McpToolPolicy,
  ProjectConfig,
} from '@myaioffice/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { jsonSchema, tool, type ToolSet } from 'ai';
import type { ApprovalRepo, McpRepo } from '../db/index.js';
import { PolicyGate, SecretRedactor } from '../security/index.js';
import { enforcePolicyDecision } from '../tools/errors.js';

type AiJsonSchema = Parameters<typeof jsonSchema>[0];

export interface McpDiscoveredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
}

export interface McpClientLike {
  connect(transport: Transport): Promise<void>;
  getServerCapabilities?: () => { tools?: Record<string, unknown> } | undefined;
  listTools(): Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema: Record<string, unknown>;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
  }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>;
  close(): Promise<void>;
}

export type McpTransportFactory = (server: McpServerConfig) => Transport | Promise<Transport>;
export type McpClientFactory = (server: McpServerConfig) => McpClientLike | Promise<McpClientLike>;

export interface McpHubOptions {
  mcpRepo?: McpRepo;
  policyGate?: PolicyGate;
  approvalRepo?: ApprovalRepo;
  secretRedactor?: SecretRedactor;
  transportFactory?: McpTransportFactory;
  clientFactory?: McpClientFactory;
  strictToolPolicies?: boolean;
  env?: NodeJS.ProcessEnv;
  allowedEnvKeys?: readonly string[];
  clientInfo?: { name: string; version: string };
}

export interface GetToolsForAgentParams {
  agent: AgentProfile;
  project: ProjectConfig;
  taskRunId: string;
  subtaskId?: string | null;
  worktreePath?: string;
  approvalRepo?: ApprovalRepo;
  policyGate?: PolicyGate;
  onApprovalCreated?: (approval: ApprovalRequest) => void | Promise<void>;
  strictToolPolicies?: boolean;
}

interface ServerConnectionEntry {
  config: McpServerConfig;
  configFingerprint: string;
  client: McpClientLike;
  tools: McpDiscoveredTool[];
}

function sanitizeToolIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'tool';
}

function buildUniqueToolKey(
  serverName: string,
  toolName: string,
  usedKeys: Set<string>,
): string {
  const base = `mcp__${sanitizeToolIdentifier(serverName)}__${sanitizeToolIdentifier(toolName)}`;
  const truncated = base.slice(0, 64);
  if (!usedKeys.has(truncated)) {
    usedKeys.add(truncated);
    return truncated;
  }
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `_${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
  throw new Error(`Unable to allocate unique MCP tool key for "${toolName}"`);
}

function normalizeJsonSchema(rawSchema: Record<string, unknown>): AiJsonSchema {
  const schemaCopy: Record<string, unknown> = { ...rawSchema };
  if (!schemaCopy.type) {
    schemaCopy.type = 'object';
  }
  if (schemaCopy.type === 'object' && !schemaCopy.properties) {
    schemaCopy.properties = {};
  }
  return schemaCopy as AiJsonSchema;
}

const BLOCKED_HOST_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
]);

/**
 * Returns true if `key` refers to a sensitive host credential or internal `MYAIOFFICE_*`
 * setting that must not be forwarded to stdio MCP child processes unless explicitly allowed.
 */
export function isSensitiveHostEnvKey(
  key: string,
  allowedEnvKeys?: ReadonlySet<string>,
): boolean {
  const trimmed = key.trim();
  const upper = trimmed.toUpperCase();
  if (allowedEnvKeys?.has(trimmed) || allowedEnvKeys?.has(upper)) {
    return false;
  }
  if (BLOCKED_HOST_ENV_KEYS.has(upper)) {
    return true;
  }
  if (upper.startsWith('MYAIOFFICE_')) {
    return !upper.startsWith('MYAIOFFICE_PUBLIC_');
  }
  return false;
}

/**
 * Builds the filtered child environment for a stdio MCP server, blocking sensitive
 * host LLM keys and internal `MYAIOFFICE_*` variables unless explicitly non-secret.
 */
export function buildSafeStdioEnv(
  envKeys: readonly string[],
  sourceEnv: NodeJS.ProcessEnv,
  allowedEnvKeys?: ReadonlySet<string>,
): Record<string, string> {
  const filteredEnv: Record<string, string> = {
    ...getDefaultEnvironment(),
  };
  for (const existingKey of Object.keys(filteredEnv)) {
    if (isSensitiveHostEnvKey(existingKey, allowedEnvKeys)) {
      delete filteredEnv[existingKey];
    }
  }
  for (const key of envKeys) {
    if (isSensitiveHostEnvKey(key, allowedEnvKeys)) {
      delete filteredEnv[key];
      continue;
    }
    const value = sourceEnv[key];
    if (typeof value === 'string') {
      filteredEnv[key] = value;
    }
  }
  return filteredEnv;
}

function validateHttpMcpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MCP server URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported MCP server URL protocol "${parsed.protocol}"; only http: and https: are allowed`,
    );
  }
  return parsed;
}

function fingerprintConfig(config: McpServerConfig): string {
  return JSON.stringify({
    id: config.id,
    projectId: config.projectId,
    transport: config.transport,
    commandOrUrl: config.commandOrUrl,
    args: config.args,
    envKeys: config.envKeys,
    enabled: config.enabled,
  });
}

function formatMcpToolResult(result: unknown, redactor: SecretRedactor): unknown {
  if (result === null || result === undefined) {
    return { result: null };
  }
  if (typeof result === 'object') {
    const record = result as {
      content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
      structuredContent?: unknown;
      toolResult?: unknown;
      isError?: boolean;
    };
    if (Array.isArray(record.content)) {
      const texts = record.content
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => redactor.redact(part.text!));
      if (
        texts.length === record.content.length &&
        record.structuredContent === undefined &&
        !record.isError
      ) {
        return texts.join('\n');
      }
      return redactor.redactValue(result);
    }
  }
  return redactor.redactValue(result);
}

/**
 * Manages MCP client connections across stdio, SSE, and streamable HTTP transports,
 * caches discovered tool definitions, and wraps every tool invocation in PolicyGate + SecretRedactor.
 */
export class McpHub {
  private readonly mcpRepo?: McpRepo;
  private readonly policyGate: PolicyGate;
  private readonly approvalRepo?: ApprovalRepo;
  private readonly secretRedactor: SecretRedactor;
  private readonly transportFactory?: McpTransportFactory;
  private readonly clientFactory?: McpClientFactory;
  private readonly strictToolPolicies: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly allowedEnvKeys: ReadonlySet<string>;
  private readonly clientInfo: { name: string; version: string };

  private readonly registeredServers = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, ServerConnectionEntry>();
  private readonly connectLocks = new Map<string, Promise<ServerConnectionEntry>>();
  private readonly serverEpochs = new Map<string, number>();

  constructor(options?: McpHubOptions) {
    this.mcpRepo = options?.mcpRepo;
    this.policyGate = options?.policyGate ?? new PolicyGate();
    this.approvalRepo = options?.approvalRepo;
    this.secretRedactor = options?.secretRedactor ?? new SecretRedactor();
    this.transportFactory = options?.transportFactory;
    this.clientFactory = options?.clientFactory;
    this.strictToolPolicies = options?.strictToolPolicies ?? true;
    this.env = options?.env ?? process.env;
    this.allowedEnvKeys = new Set(
      (options?.allowedEnvKeys ?? []).map((k) => k.trim().toUpperCase()),
    );
    this.clientInfo = options?.clientInfo ?? {
      name: 'myaioffice-core',
      version: '0.1.0',
    };
  }

  private getServerEpoch(serverId: string): number {
    return this.serverEpochs.get(serverId) ?? 0;
  }

  private bumpServerEpoch(serverId: string): number {
    const next = this.getServerEpoch(serverId) + 1;
    this.serverEpochs.set(serverId, next);
    return next;
  }

  registerServer(config: McpServerConfig): void {
    this.registeredServers.set(config.id, config);
  }

  async unregisterServer(serverId: string): Promise<void> {
    this.registeredServers.delete(serverId);
    await this.disconnectServer(serverId);
  }

  getDiscoveredTools(serverId: string): McpDiscoveredTool[] {
    return [...(this.connections.get(serverId)?.tools ?? [])];
  }

  private async createDefaultTransport(server: McpServerConfig): Promise<Transport> {
    if (server.transport === 'sse' || server.transport === 'streamable_http') {
      validateHttpMcpUrl(server.commandOrUrl);
    }

    if (this.transportFactory) {
      return await this.transportFactory(server);
    }

    switch (server.transport) {
      case 'stdio': {
        const filteredEnv = buildSafeStdioEnv(server.envKeys, this.env, this.allowedEnvKeys);
        return new StdioClientTransport({
          command: server.commandOrUrl,
          args: server.args,
          env: filteredEnv,
          stderr: 'pipe',
        });
      }
      case 'sse':
        return new SSEClientTransport(validateHttpMcpUrl(server.commandOrUrl));
      case 'streamable_http':
        return new StreamableHTTPClientTransport(validateHttpMcpUrl(server.commandOrUrl));
    }
  }

  private async establishConnection(
    server: McpServerConfig,
    expectedEpoch: number,
  ): Promise<ServerConnectionEntry> {
    if (server.transport === 'sse' || server.transport === 'streamable_http') {
      validateHttpMcpUrl(server.commandOrUrl);
    }

    if (this.getServerEpoch(server.id) !== expectedEpoch) {
      throw new Error(`MCP server "${server.id}" was disconnected before connection started`);
    }

    const existing = this.connections.get(server.id);
    const nextFingerprint = fingerprintConfig(server);
    if (existing && existing.configFingerprint === nextFingerprint) {
      existing.config = server;
      return existing;
    }

    if (existing) {
      await existing.client.close().catch(() => {});
      this.connections.delete(server.id);
    }

    if (this.getServerEpoch(server.id) !== expectedEpoch) {
      throw new Error(`MCP server "${server.id}" was disconnected during connection`);
    }

    const client: McpClientLike = this.clientFactory
      ? await this.clientFactory(server)
      : (new Client(this.clientInfo, { capabilities: {} }) as unknown as McpClientLike);

    let transport: Transport | undefined;
    let tools: McpDiscoveredTool[];
    try {
      transport = await this.createDefaultTransport(server);
      if (this.getServerEpoch(server.id) !== expectedEpoch) {
        throw new Error(`MCP server "${server.id}" was disconnected during connection`);
      }
      await client.connect(transport);
      if (this.getServerEpoch(server.id) !== expectedEpoch) {
        throw new Error(`MCP server "${server.id}" was disconnected during connection`);
      }
      tools = await this.fetchClientTools(client);
      if (this.getServerEpoch(server.id) !== expectedEpoch) {
        throw new Error(`MCP server "${server.id}" was disconnected before connection completed`);
      }
    } catch (error) {
      await client.close().catch(() => {});
      if (transport) {
        await transport.close().catch(() => {});
      }
      throw error;
    }

    const entry: ServerConnectionEntry = {
      config: server,
      configFingerprint: nextFingerprint,
      client,
      tools,
    };
    this.connections.set(server.id, entry);
    return entry;
  }

  private async fetchClientTools(client: McpClientLike): Promise<McpDiscoveredTool[]> {
    const caps = client.getServerCapabilities?.();
    if (caps && !caps.tools) {
      return [];
    }
    try {
      const listed = await client.listTools();
      return listed.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        readOnlyHint: t.annotations?.readOnlyHint,
      }));
    } catch (error) {
      const code = (error as { code?: number } | null)?.code;
      if (code === -32601) {
        return [];
      }
      throw error;
    }
  }

  async connectServer(server: McpServerConfig): Promise<McpDiscoveredTool[]> {
    const inflight = this.connectLocks.get(server.id);
    if (inflight) {
      const entry = await inflight;
      return [...entry.tools];
    }

    const epoch = this.getServerEpoch(server.id);
    const promise = this.establishConnection(server, epoch).finally(() => {
      if (this.connectLocks.get(server.id) === promise) {
        this.connectLocks.delete(server.id);
      }
    });
    this.connectLocks.set(server.id, promise);

    const entry = await promise;
    return [...entry.tools];
  }

  async refreshServerTools(serverId: string): Promise<McpDiscoveredTool[]> {
    const entry = this.connections.get(serverId);
    if (!entry) {
      throw new Error(`MCP server "${serverId}" is not connected`);
    }
    const epoch = this.getServerEpoch(serverId);
    const tools = await this.fetchClientTools(entry.client);
    if (this.getServerEpoch(serverId) !== epoch || this.connections.get(serverId) !== entry) {
      throw new Error(`MCP server "${serverId}" was disconnected during tool refresh`);
    }
    entry.tools = tools;
    return [...entry.tools];
  }

  async disconnectServer(serverId: string): Promise<void> {
    this.bumpServerEpoch(serverId);
    this.connectLocks.delete(serverId);
    const entry = this.connections.get(serverId);
    if (!entry) {
      return;
    }
    this.connections.delete(serverId);
    await entry.client.close();
  }

  async closeAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map((id) => this.disconnectServer(id).catch(() => {})));
  }

  private resolveEligibleServers(
    agent: AgentProfile,
    project: ProjectConfig,
  ): McpServerConfig[] {
    const allowedIds = new Set(agent.mcpServerIds);
    if (allowedIds.size === 0) {
      return [];
    }

    const byId = new Map<string, McpServerConfig>();
    if (this.mcpRepo) {
      for (const server of this.mcpRepo.listForProject(project.id, { enabledOnly: true })) {
        byId.set(server.id, server);
      }
    }
    for (const server of this.registeredServers.values()) {
      byId.set(server.id, server);
    }

    const eligible: McpServerConfig[] = [];
    for (const server of byId.values()) {
      if (!server.enabled) {
        continue;
      }
      if (!allowedIds.has(server.id)) {
        continue;
      }
      if (server.projectId !== null && server.projectId !== project.id) {
        continue;
      }
      eligible.push(server);
    }

    return eligible;
  }

  /**
   * Executes a previously policy-blocked MCP tool call after explicit user approval.
   */
  async callApprovedTool(params: {
    serverId: string;
    projectId: string;
    toolName: string;
    args?: Record<string, unknown>;
  }): Promise<unknown> {
    let server = this.registeredServers.get(params.serverId);
    if (!server && this.mcpRepo) {
      server = this.mcpRepo
        .listForProject(params.projectId, { enabledOnly: true })
        .find((s) => s.id === params.serverId);
    }
    if (!server) {
      throw new Error(`MCP server "${params.serverId}" not found for approved tool execution`);
    }
    if (server.projectId !== null && server.projectId !== params.projectId) {
      throw new Error(
        `MCP server "${server.name}" belongs to project "${server.projectId}", not "${params.projectId}"`,
      );
    }
    if (!server.enabled) {
      throw new Error(`MCP server "${server.name}" is disabled`);
    }

    await this.connectServer(server);
    const conn = this.connections.get(server.id);
    if (!conn) {
      throw new Error(`Failed to connect to MCP server "${server.name}"`);
    }

    const rawResult = await conn.client.callTool({
      name: params.toolName,
      arguments: params.args ?? {},
    });
    return formatMcpToolResult(rawResult, this.secretRedactor);
  }

  /**
   * Builds an `ai`-compatible ToolSet containing only MCP tools from servers listed in
   * `agent.mcpServerIds` and scoped to `project.id` (or global `projectId === null`).
   */
  async getToolsForAgent(params: GetToolsForAgentParams): Promise<ToolSet> {
    const { agent, project } = params;
    const eligibleServers = this.resolveEligibleServers(agent, project);
    const approvalRepo = params.approvalRepo ?? this.approvalRepo;
    const policyGate = params.policyGate ?? this.policyGate;
    const strictMode = params.strictToolPolicies ?? this.strictToolPolicies;

    if (!approvalRepo) {
      throw new Error('McpHub.getToolsForAgent requires an ApprovalRepo instance');
    }

    const toolSet: ToolSet = {};
    const usedKeys = new Set<string>();

    for (const server of eligibleServers) {
      await this.connectServer(server);
      const conn = this.connections.get(server.id);
      if (!conn) {
        continue;
      }

      for (const toolDef of conn.tools) {
        const key = buildUniqueToolKey(server.name, toolDef.name, usedKeys);
        const configuredPolicy: McpToolPolicy | undefined =
          server.toolPolicies[toolDef.name] ?? server.toolPolicies['*'];

        toolSet[key] = tool({
          description:
            toolDef.description ??
            `MCP tool "${toolDef.name}" from server "${server.name}"`,
          parameters: jsonSchema<Record<string, unknown>>(
            normalizeJsonSchema(toolDef.inputSchema),
          ),
          execute: async (args) => {
            const decision = policyGate.evaluate({
              kind: 'mcp',
              serverId: server.id,
              serverName: server.name,
              toolName: toolDef.name,
              policy: configuredPolicy,
              readOnlyHint: toolDef.readOnlyHint,
              strictMode,
              args,
            });

            await enforcePolicyDecision({
              decision,
              approvalRepo,
              taskRunId: params.taskRunId,
              subtaskId: params.subtaskId ?? null,
              agentId: agent.id,
              defaultActionKind: 'external_mcp',
              payload: {
                serverId: server.id,
                serverName: server.name,
                toolName: toolDef.name,
                args,
                reason: decision.reason,
              },
              onApprovalCreated: params.onApprovalCreated,
            });

            const rawResult = await conn.client.callTool({
              name: toolDef.name,
              arguments: args,
            });
            return formatMcpToolResult(rawResult, this.secretRedactor);
          },
        });
      }
    }

    return toolSet;
  }
}
