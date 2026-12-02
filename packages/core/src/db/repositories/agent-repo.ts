import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import {
  AgentProfileSchema,
  CreateAgentInputSchema,
  UpdateAgentInputSchema,
  type AgentProfile,
  type CliAgentConfig,
  type CreateAgentInput,
  type LlmProvider,
  type RoleKind,
  type UpdateAgentInput,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asBoolean,
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface CreateAgentParams {
  id?: string;
  projectId?: string | null;
  slug: string;
  name: string;
  roleKind: RoleKind;
  systemPrompt: string;
  provider: LlmProvider;
  model: string;
  temperature?: number;
  maxContextTokens?: number;
  builtinTools?: string[];
  mcpServerIds?: string[];
  isActive?: boolean;
  cliConfig?: CliAgentConfig | null;
}

const DEFAULT_AGENT_TEMPLATES: readonly Omit<CreateAgentInput, 'projectId'>[] = [
  {
    slug: '@router',
    name: 'Router',
    roleKind: 'router',
    systemPrompt:
      'You are the AI Office Router. Classify incoming requests into DIRECT_ANSWER, ASSIGN_SPECIALIST, or ESCALATE_MANAGER using minimal tokens.',
    provider: 'openai',
    model: 'gpt-4o-mini',
    temperature: 0.1,
    maxContextTokens: 4000,
    builtinTools: [],
    mcpServerIds: [],
    isActive: true,
  },
  {
    slug: '@manager',
    name: 'Manager',
    roleKind: 'manager',
    systemPrompt:
      'You are the AI Office Engineering Manager. Decompose goals into an acyclic subtask DAG, assign specialists, resolve conflicts, and request user approvals when PolicyGate requires it.',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    temperature: 0.2,
    maxContextTokens: 32000,
    builtinTools: ['read_file', 'list_dir', 'ask_agent', 'propose_plan_update'],
    mcpServerIds: [],
    isActive: true,
  },
  {
    slug: '@backend',
    name: 'Backend Engineer',
    roleKind: 'specialist',
    systemPrompt:
      'You are the Backend Specialist. Implement server APIs, data persistence, and business logic cleanly inside your isolated subtask worktree and verify with automated tests.',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    temperature: 0.2,
    maxContextTokens: 32000,
    builtinTools: [
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'run_command',
      'ask_agent',
      'report_blocker',
      'complete_subtask',
    ],
    mcpServerIds: [],
    isActive: true,
  },
  {
    slug: '@frontend',
    name: 'Frontend Engineer',
    roleKind: 'specialist',
    systemPrompt:
      'You are the Frontend Specialist. Build accessible, responsive UI components and client state synchronization inside your isolated subtask worktree.',
    provider: 'openai',
    model: 'gpt-4o',
    temperature: 0.2,
    maxContextTokens: 32000,
    builtinTools: [
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'run_command',
      'ask_agent',
      'report_blocker',
      'complete_subtask',
    ],
    mcpServerIds: [],
    isActive: true,
  },
  {
    slug: '@qa',
    name: 'QA Engineer',
    roleKind: 'specialist',
    systemPrompt:
      'You are the QA Specialist. Write thorough integration and regression tests, verify acceptance criteria, and report reproducible failures accurately.',
    provider: 'google',
    model: 'gemini-2.5-flash',
    temperature: 0.1,
    maxContextTokens: 32000,
    builtinTools: [
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'run_command',
      'ask_agent',
      'report_blocker',
      'complete_subtask',
    ],
    mcpServerIds: [],
    isActive: true,
  },
];

function mapAgentRow(row: SqlRow): AgentProfile {
  const cliConfig =
    row.cli_config_json === null || row.cli_config_json === undefined
      ? null
      : parseJsonColumn<CliAgentConfig | null>(row.cli_config_json, 'cli_config_json');

  return AgentProfileSchema.parse({
    id: asString(row.id, 'id'),
    projectId: asNullableString(row.project_id, 'project_id'),
    slug: asString(row.slug, 'slug'),
    name: asString(row.name, 'name'),
    roleKind: asString(row.role_kind, 'role_kind'),
    systemPrompt: asString(row.system_prompt, 'system_prompt'),
    provider: asString(row.provider, 'provider'),
    model: asString(row.model, 'model'),
    temperature: asNumber(row.temperature, 'temperature'),
    maxContextTokens: asNumber(row.max_context_tokens, 'max_context_tokens'),
    builtinTools: parseJsonColumn<string[]>(row.builtin_tools_json, 'builtin_tools_json'),
    mcpServerIds: parseJsonColumn<string[]>(row.mcp_server_ids_json, 'mcp_server_ids_json'),
    isActive: asBoolean(row.is_active, 'is_active'),
    cliConfig,
  });
}

/** Persistence repository for AI office employee profiles, supporting live model/role hot-swaps. */
export class AgentRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  create(input: CreateAgentParams): AgentProfile {
    const parsed = CreateAgentInputSchema.parse(input);
    const agent = AgentProfileSchema.parse({
      id: input.id ?? randomUUID(),
      ...parsed,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO agents (
          id, project_id, slug, name, role_kind, system_prompt,
          provider, model, temperature, max_context_tokens,
          builtin_tools_json, mcp_server_ids_json, is_active, cli_config_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.projectId,
        agent.slug,
        agent.name,
        agent.roleKind,
        agent.systemPrompt,
        agent.provider,
        agent.model,
        agent.temperature,
        agent.maxContextTokens,
        JSON.stringify(agent.builtinTools),
        JSON.stringify(agent.mcpServerIds),
        agent.isActive ? 1 : 0,
        agent.cliConfig ? JSON.stringify(agent.cliConfig) : null,
      );

    return agent;
  }

  getById(id: string): AgentProfile | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM agents WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapAgentRow(row) : null;
  }

  getBySlug(projectId: string | null, slug: string): AgentProfile | null {
    if (projectId === null) {
      const row = this.officeDb.db
        .prepare('SELECT * FROM agents WHERE project_id IS NULL AND slug = ?')
        .get(slug) as SqlRow | undefined;
      return row ? mapAgentRow(row) : null;
    }

    const row = this.officeDb.db
      .prepare(
        `SELECT * FROM agents
         WHERE (project_id = ? OR project_id IS NULL) AND slug = ?
         ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END
         LIMIT 1`,
      )
      .get(projectId, slug, projectId) as SqlRow | undefined;
    return row ? mapAgentRow(row) : null;
  }

  listForProject(projectId: string | null, opts?: { activeOnly?: boolean }): AgentProfile[] {
    const activeClause = opts?.activeOnly ? 'AND is_active = 1' : '';
    if (projectId === null) {
      const rows = this.officeDb.db
        .prepare(`SELECT * FROM agents WHERE project_id IS NULL ${activeClause} ORDER BY rowid ASC`)
        .all() as SqlRow[];
      return rows.map(mapAgentRow);
    }

    const rows = this.officeDb.db
      .prepare(
        `SELECT * FROM agents
         WHERE (project_id = ? OR project_id IS NULL) ${activeClause}
         ORDER BY CASE WHEN project_id IS NULL THEN 1 ELSE 0 END, rowid ASC`,
      )
      .all(projectId) as SqlRow[];
    return rows.map(mapAgentRow);
  }

  update(id: string, patch: UpdateAgentInput): AgentProfile | null {
    const parsed = UpdateAgentInputSchema.parse(patch);
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const setClauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (parsed.slug !== undefined) {
      setClauses.push('slug = ?');
      params.push(parsed.slug);
    }
    if (parsed.name !== undefined) {
      setClauses.push('name = ?');
      params.push(parsed.name);
    }
    if (parsed.roleKind !== undefined) {
      setClauses.push('role_kind = ?');
      params.push(parsed.roleKind);
    }
    if (parsed.systemPrompt !== undefined) {
      setClauses.push('system_prompt = ?');
      params.push(parsed.systemPrompt);
    }
    if (parsed.provider !== undefined) {
      setClauses.push('provider = ?');
      params.push(parsed.provider);
    }
    if (parsed.model !== undefined) {
      setClauses.push('model = ?');
      params.push(parsed.model);
    }
    if (parsed.temperature !== undefined) {
      setClauses.push('temperature = ?');
      params.push(parsed.temperature);
    }
    if (parsed.maxContextTokens !== undefined) {
      setClauses.push('max_context_tokens = ?');
      params.push(parsed.maxContextTokens);
    }
    if (parsed.builtinTools !== undefined) {
      setClauses.push('builtin_tools_json = ?');
      params.push(JSON.stringify(parsed.builtinTools));
    }
    if (parsed.mcpServerIds !== undefined) {
      setClauses.push('mcp_server_ids_json = ?');
      params.push(JSON.stringify(parsed.mcpServerIds));
    }
    if (parsed.isActive !== undefined) {
      setClauses.push('is_active = ?');
      params.push(parsed.isActive ? 1 : 0);
    }
    if (parsed.cliConfig !== undefined) {
      setClauses.push('cli_config_json = ?');
      params.push(parsed.cliConfig ? JSON.stringify(parsed.cliConfig) : null);
    }

    if (setClauses.length === 0) {
      return existing;
    }

    params.push(id);
    this.officeDb.db
      .prepare(`UPDATE agents SET ${setClauses.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getById(id);
  }

  /**
   * Idempotently ensures the default roster (`@router`, `@manager`, `@backend`, `@frontend`, `@qa`)
   * exists for the given `projectId` scope (`null` for global shared agents).
   */
  seedDefaultAgents(projectId: string | null = null): AgentProfile[] {
    return this.officeDb.transaction(() => {
      const result: AgentProfile[] = [];
      for (const template of DEFAULT_AGENT_TEMPLATES) {
        const existingRow =
          projectId === null
            ? (this.officeDb.db
                .prepare('SELECT * FROM agents WHERE project_id IS NULL AND slug = ?')
                .get(template.slug) as SqlRow | undefined)
            : (this.officeDb.db
                .prepare('SELECT * FROM agents WHERE project_id = ? AND slug = ?')
                .get(projectId, template.slug) as SqlRow | undefined);

        if (existingRow) {
          result.push(mapAgentRow(existingRow));
        } else {
          result.push(
            this.create({
              ...template,
              projectId,
            }),
          );
        }
      }
      return result;
    });
  }

  delete(id: string): boolean {
    const result = this.officeDb.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}
