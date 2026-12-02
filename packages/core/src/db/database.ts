import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function resolveSchemaSql(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const adjacentPath = resolve(currentDir, 'schema.sql');
  if (existsSync(adjacentPath)) {
    return readFileSync(adjacentPath, 'utf8');
  }

  const sourceFallbackPath = resolve(currentDir, '../../src/db/schema.sql');
  if (existsSync(sourceFallbackPath)) {
    return readFileSync(sourceFallbackPath, 'utf8');
  }

  throw new Error(`Unable to locate schema.sql near ${currentDir}`);
}

function isInMemoryPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:');
}

/**
 * Thin wrapper around Node's built-in `node:sqlite` (`DatabaseSync`) configuring
 * WAL mode, foreign keys, busy timeout, schema bootstrap, and nested transactions.
 */
export class OfficeDatabase implements Disposable {
  readonly db: DatabaseSync;
  private savepointCounter = 0;

  constructor(dbPath: string = ':memory:') {
    const inMemory = isInMemoryPath(dbPath);
    if (!inMemory) {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });

    if (!inMemory) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec(resolveSchemaSql());

    const agentColumns = this.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name?: string }>;
    if (!agentColumns.some((col) => col.name === 'cli_config_json')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN cli_config_json TEXT;');
    }

    this.migrateProviderCheckConstraints();
  }

  private migrateProviderCheckConstraints(): void {
    const agentsTable = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'")
      .get() as { sql?: string } | undefined;
    const needsAgentsRebuild = Boolean(agentsTable?.sql && !agentsTable.sql.includes("'cli_agent'"));

    const ledgerTable = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'token_ledger'")
      .get() as { sql?: string } | undefined;
    const needsLedgerRebuild = Boolean(ledgerTable?.sql && !ledgerTable.sql.includes("'cli_agent'"));

    if (!needsAgentsRebuild && !needsLedgerRebuild) {
      return;
    }

    // Foreign keys must be toggled outside the transaction so table rebuild preserves referencing rows.
    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.transaction(() => {
        if (needsAgentsRebuild) {
          this.db.exec(`
            CREATE TABLE agents_new (
              id TEXT PRIMARY KEY,
              project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
              slug TEXT NOT NULL,
              name TEXT NOT NULL,
              role_kind TEXT NOT NULL CHECK (role_kind IN ('router', 'manager', 'specialist')),
              system_prompt TEXT NOT NULL,
              provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'google', 'openrouter', 'ollama', 'cli_agent')),
              model TEXT NOT NULL,
              temperature REAL NOT NULL DEFAULT 0.2,
              max_context_tokens INTEGER NOT NULL DEFAULT 16000,
              builtin_tools_json TEXT NOT NULL DEFAULT '[]',
              mcp_server_ids_json TEXT NOT NULL DEFAULT '[]',
              is_active INTEGER NOT NULL DEFAULT 1,
              cli_config_json TEXT
            );
            INSERT INTO agents_new (
              id, project_id, slug, name, role_kind, system_prompt,
              provider, model, temperature, max_context_tokens,
              builtin_tools_json, mcp_server_ids_json, is_active, cli_config_json
            )
            SELECT
              id, project_id, slug, name, role_kind, system_prompt,
              provider, model, temperature, max_context_tokens,
              builtin_tools_json, mcp_server_ids_json, is_active, cli_config_json
            FROM agents;
            DROP TABLE agents;
            ALTER TABLE agents_new RENAME TO agents;
            CREATE INDEX IF NOT EXISTS idx_agents_project_id ON agents(project_id);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_project_slug
              ON agents(project_id, slug) WHERE project_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_global_slug
              ON agents(slug) WHERE project_id IS NULL;
          `);
        }

        if (needsLedgerRebuild) {
          this.db.exec(`
            CREATE TABLE token_ledger_new (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL,
              task_run_id TEXT,
              agent_id TEXT NOT NULL,
              provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'google', 'openrouter', 'ollama', 'cli_agent')),
              model TEXT NOT NULL,
              input_tokens INTEGER NOT NULL,
              cached_input_tokens INTEGER NOT NULL DEFAULT 0,
              output_tokens INTEGER NOT NULL,
              cost_usd REAL NOT NULL,
              latency_ms INTEGER NOT NULL,
              created_at INTEGER NOT NULL
            );
            INSERT INTO token_ledger_new (
              id, project_id, task_run_id, agent_id, provider, model,
              input_tokens, cached_input_tokens, output_tokens, cost_usd, latency_ms, created_at
            )
            SELECT
              id, project_id, task_run_id, agent_id, provider, model,
              input_tokens, cached_input_tokens, output_tokens, cost_usd, latency_ms, created_at
            FROM token_ledger;
            DROP TABLE token_ledger;
            ALTER TABLE token_ledger_new RENAME TO token_ledger;
            CREATE INDEX IF NOT EXISTS idx_token_ledger_project_id ON token_ledger(project_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_token_ledger_task_run_id ON token_ledger(task_run_id);
          `);
        }
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  /**
   * Executes `fn` inside a `BEGIN IMMEDIATE` transaction, or a SQLite savepoint
   * when already inside an active transaction, rolling back automatically on error.
   */
  transaction<T>(fn: () => T): T {
    if (!this.db.isTransaction) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.db.isTransaction) {
          this.db.exec('ROLLBACK');
        }
        throw error;
      }
    }

    this.savepointCounter += 1;
    const spName = `sp_${this.savepointCounter}`;
    this.db.exec(`SAVEPOINT ${spName}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      throw error;
    }
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
