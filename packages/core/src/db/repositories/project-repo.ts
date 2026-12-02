import { randomUUID } from 'node:crypto';
import {
  CircuitBreakerConfigSchema,
  CreateProjectInputSchema,
  ProjectConfigSchema,
  UpdateProjectInputSchema,
  type CircuitBreakerConfig,
  type CreateProjectInput,
  type ProjectConfig,
  type UpdateProjectInput,
} from '@myaioffice/shared';
import type { OfficeDatabase } from '../database.js';
import {
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  type SqlRow,
} from './shared.js';

export interface CreateProjectParams extends Omit<CreateProjectInput, 'protectedBranches' | 'telegramChatId'> {
  id?: string;
  protectedBranches?: string[];
  projectDigest?: string;
  digestCommitSha?: string | null;
  telegramChatId?: string | null;
  createdAt?: number;
}

function mapProjectRow(row: SqlRow): ProjectConfig {
  return ProjectConfigSchema.parse({
    id: asString(row.id, 'id'),
    name: asString(row.name, 'name'),
    rootPath: asString(row.root_path, 'root_path'),
    protectedBranches: parseJsonColumn<string[]>(row.protected_branches_json, 'protected_branches_json'),
    projectDigest: asString(row.project_digest, 'project_digest'),
    digestCommitSha: asNullableString(row.digest_commit_sha, 'digest_commit_sha'),
    defaultCbConfig: parseJsonColumn<CircuitBreakerConfig>(
      row.default_cb_config_json,
      'default_cb_config_json',
    ),
    telegramChatId: asNullableString(row.telegram_chat_id, 'telegram_chat_id'),
    createdAt: asNumber(row.created_at, 'created_at'),
  });
}

/** Persistence repository for registered local Git projects and their isolated settings. */
export class ProjectRepo {
  constructor(private readonly officeDb: OfficeDatabase) {}

  create(input: CreateProjectParams): ProjectConfig {
    const parsed = CreateProjectInputSchema.parse(input);
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const projectDigest = input.projectDigest ?? '';
    const digestCommitSha = input.digestCommitSha ?? null;
    const defaultCbConfig = CircuitBreakerConfigSchema.parse(parsed.defaultCbConfig ?? {});

    const project = ProjectConfigSchema.parse({
      id,
      name: parsed.name,
      rootPath: parsed.rootPath,
      protectedBranches: parsed.protectedBranches,
      projectDigest,
      digestCommitSha,
      defaultCbConfig,
      telegramChatId: parsed.telegramChatId,
      createdAt,
    });

    this.officeDb.db
      .prepare(
        `INSERT INTO projects (
          id, name, root_path, protected_branches_json, project_digest,
          digest_commit_sha, default_cb_config_json, telegram_chat_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.rootPath,
        JSON.stringify(project.protectedBranches),
        project.projectDigest,
        project.digestCommitSha,
        JSON.stringify(project.defaultCbConfig),
        project.telegramChatId,
        project.createdAt,
      );

    return project;
  }

  getById(id: string): ProjectConfig | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(id) as SqlRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getByRootPath(rootPath: string): ProjectConfig | null {
    const row = this.officeDb.db
      .prepare('SELECT * FROM projects WHERE root_path = ?')
      .get(rootPath) as SqlRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  list(): ProjectConfig[] {
    const rows = this.officeDb.db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC')
      .all() as SqlRow[];
    return rows.map(mapProjectRow);
  }

  updateDigest(
    id: string,
    projectDigest: string,
    digestCommitSha: string | null,
  ): ProjectConfig | null {
    const result = this.officeDb.db
      .prepare('UPDATE projects SET project_digest = ?, digest_commit_sha = ? WHERE id = ?')
      .run(projectDigest, digestCommitSha, id);

    if (Number(result.changes) === 0) {
      return null;
    }
    return this.getById(id);
  }

  update(id: string, patch: UpdateProjectInput): ProjectConfig | null {
    const parsed = UpdateProjectInputSchema.parse(patch);
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const nextName = parsed.name ?? existing.name;
    const nextProtectedBranches = parsed.protectedBranches ?? existing.protectedBranches;
    const nextDefaultCb = parsed.defaultCbConfig
      ? CircuitBreakerConfigSchema.parse({
          ...existing.defaultCbConfig,
          ...parsed.defaultCbConfig,
        })
      : existing.defaultCbConfig;
    const nextTelegramChatId =
      parsed.telegramChatId !== undefined ? parsed.telegramChatId : existing.telegramChatId;

    this.officeDb.db
      .prepare(
        `UPDATE projects
         SET name = ?, protected_branches_json = ?, default_cb_config_json = ?, telegram_chat_id = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        JSON.stringify(nextProtectedBranches),
        JSON.stringify(nextDefaultCb),
        nextTelegramChatId,
        id,
      );

    return this.getById(id);
  }

  delete(id: string): boolean {
    return this.officeDb.transaction(() => {
      this.officeDb.db.prepare('DELETE FROM memory_fts WHERE project_id = ?').run(id);
      const result = this.officeDb.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
      return Number(result.changes) > 0;
    });
  }
}
