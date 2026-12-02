import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  CreateMcpServerInputSchema,
  McpServerConfigSchema,
  UpdateMcpServerInputSchema,
  type McpServerConfig,
  type McpToolPolicy,
  type McpTransport,
  type UpdateMcpServerInput,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asBoolean,
  asNullableString,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface CreateMcpServerParams {
  id?: string;
  projectId?: string | null;
  name: string;
  transport: McpTransport;
  commandOrUrl: string;
  args?: string[];
  envKeys?: string[];
  toolPolicies?: Record<string, McpToolPolicy>;
  enabled?: boolean;
}

function mapMcpRow(row: SqlRow): McpServerConfig {
  return McpServerConfigSchema.parse({
    id: asString(row.id, 'id'),
    projectId: asNullableString(row.project_id, 'project_id'),
    name: asString(row.name, 'name'),
    transport: asString(row.transport, 'transport'),
    commandOrUrl: asString(row.command_or_url, 'command_or_url'),
    args: parseJsonColumn<string[]>(row.args_json, 'args_json'),
    envKeys: parseJsonColumn<string[]>(row.env_keys_json, 'env_keys_json'),
    toolPolicies: parseJsonColumn<Record<string, McpToolPolicy>>(
      row.tool_policies_json,
      'tool_policies_json',
    ),
    enabled: asBoolean(row.enabled, 'enabled'),
  });
}

/** Persistence repository for configured MCP server connections and per-tool security policies. */
export class McpRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  create(input: CreateMcpServerParams): McpServerConfig {
    const parsed = CreateMcpServerInputSchema.parse(input);
    const server = McpServerConfigSchema.parse({
      id: input.id ?? randomUUID(),
      ...parsed,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO mcp_servers (
          id, project_id, name, transport, command_or_url,
          args_json, env_keys_json, tool_policies_json, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        server.id,
        server.projectId,
        server.name,
        server.transport,
        server.commandOrUrl,
        JSON.stringify(server.args),
        JSON.stringify(server.envKeys),
        JSON.stringify(server.toolPolicies),
        server.enabled ? 1 : 0,
      );

    return server;
  }

  getById(id: string): McpServerConfig | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapMcpRow(row) : null;
  }

  listForProject(projectId: string | null, opts?: { enabledOnly?: boolean }): McpServerConfig[] {
    const enabledClause = opts?.enabledOnly ? 'AND enabled = 1' : '';
    if (projectId === null) {
      const rows = this.officeDb.db
        .prepare(
          `SELECT * FROM mcp_servers WHERE project_id IS NULL ${enabledClause} ORDER BY rowid ASC`,
        )
        .all() as SqlRow[];
      return rows.map(mapMcpRow);
    }

    const rows = this.officeDb.db
      .prepare(
        `SELECT * FROM mcp_servers
         WHERE (project_id = ? OR project_id IS NULL) ${enabledClause}
         ORDER BY CASE WHEN project_id IS NULL THEN 1 ELSE 0 END, rowid ASC`,
      )
      .all(projectId) as SqlRow[];
    return rows.map(mapMcpRow);
  }

  update(id: string, patch: UpdateMcpServerInput): McpServerConfig | null {
    const parsed = UpdateMcpServerInputSchema.parse(patch);
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const setClauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (parsed.name !== undefined) {
      setClauses.push('name = ?');
      params.push(parsed.name);
    }
    if (parsed.transport !== undefined) {
      setClauses.push('transport = ?');
      params.push(parsed.transport);
    }
    if (parsed.commandOrUrl !== undefined) {
      setClauses.push('command_or_url = ?');
      params.push(parsed.commandOrUrl);
    }
    if (parsed.args !== undefined) {
      setClauses.push('args_json = ?');
      params.push(JSON.stringify(parsed.args));
    }
    if (parsed.envKeys !== undefined) {
      setClauses.push('env_keys_json = ?');
      params.push(JSON.stringify(parsed.envKeys));
    }
    if (parsed.toolPolicies !== undefined) {
      setClauses.push('tool_policies_json = ?');
      params.push(JSON.stringify(parsed.toolPolicies));
    }
    if (parsed.enabled !== undefined) {
      setClauses.push('enabled = ?');
      params.push(parsed.enabled ? 1 : 0);
    }

    if (setClauses.length === 0) {
      return existing;
    }

    params.push(id);
    this.officeDb.db
      .prepare(`UPDATE mcp_servers SET ${setClauses.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getById(id);
  }

  delete(id: string): boolean {
    const result = this.officeDb.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}
