CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  protected_branches_json TEXT NOT NULL DEFAULT '["main","master","develop"]',
  project_digest TEXT NOT NULL DEFAULT '',
  digest_commit_sha TEXT,
  default_cb_config_json TEXT NOT NULL,
  telegram_chat_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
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

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'sse', 'streamable_http')),
  command_or_url TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  env_keys_json TEXT NOT NULL DEFAULT '[]',
  tool_policies_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rolling_summary TEXT NOT NULL DEFAULT '',
  summarized_up_to_msg_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'QUEUED',
      'ROUTING',
      'PLANNING',
      'RUNNING',
      'DISCUSSING',
      'BLOCKED_ON_USER',
      'CIRCUIT_BROKEN',
      'APPROVAL_REQUIRED',
      'COMPLETED',
      'FAILED'
    )
  ),
  task_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  working_state_json TEXT NOT NULL DEFAULT '{}',
  cb_config_json TEXT NOT NULL,
  spent_usd REAL NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subtasks (
  id TEXT PRIMARY KEY,
  task_run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
  assigned_agent_id TEXT NOT NULL REFERENCES agents(id),
  title TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  depends_on_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'READY', 'RUNNING', 'COMPLETED', 'BLOCKED', 'FAILED')
  ),
  worktree_path TEXT,
  last_error_hash TEXT,
  identical_failure_count INTEGER NOT NULL DEFAULT 0,
  result_summary TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  task_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE SET NULL,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('user', 'agent', 'system')),
  sender_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('main_chat', 'internal_discussion', 'tool_trace')),
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_chunks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (
    source_type IN ('decision', 'task_summary', 'architecture_note', 'user_pref')
  ),
  source_ref_id TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  chunk_id UNINDEXED,
  project_id UNINDEXED,
  content
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  chunk_id TEXT PRIMARY KEY REFERENCES memory_chunks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_memory_chunks_after_delete
AFTER DELETE ON memory_chunks
BEGIN
  DELETE FROM memory_fts WHERE chunk_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  task_run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE SET NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  action_kind TEXT NOT NULL CHECK (
    action_kind IN (
      'git_push',
      'git_merge',
      'deploy',
      'external_mcp',
      'env_access',
      'destructive_cmd'
    )
  ),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewer_note TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS token_ledger (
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

CREATE INDEX IF NOT EXISTS idx_agents_project_id ON agents(project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_project_slug
  ON agents(project_id, slug) WHERE project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_global_slug
  ON agents(slug) WHERE project_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_mcp_servers_project_id ON mcp_servers(project_id);
CREATE INDEX IF NOT EXISTS idx_threads_project_id ON threads(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_runs_project_id ON task_runs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_runs_thread_id ON task_runs(thread_id);
CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);
CREATE INDEX IF NOT EXISTS idx_subtasks_task_run_id ON subtasks(task_run_id);
CREATE INDEX IF NOT EXISTS idx_subtasks_status ON subtasks(status);
CREATE INDEX IF NOT EXISTS idx_messages_thread_created ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_task_run_id ON messages(task_run_id);
CREATE INDEX IF NOT EXISTS idx_memory_chunks_project_id ON memory_chunks(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_project_id ON memory_embeddings(project_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_task_run_id ON approval_requests(task_run_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(status);
CREATE INDEX IF NOT EXISTS idx_token_ledger_project_id ON token_ledger(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_token_ledger_task_run_id ON token_ledger(task_run_id);
