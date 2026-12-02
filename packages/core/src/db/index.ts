import { OfficeDatabase } from './database.js';
import { AgentRepo } from './repositories/agent-repo.js';
import { ApprovalRepo } from './repositories/approval-repo.js';
import { LedgerRepo } from './repositories/ledger-repo.js';
import { McpRepo } from './repositories/mcp-repo.js';
import { MemoryRepo } from './repositories/memory-repo.js';
import { MessageRepo } from './repositories/message-repo.js';
import { ProjectRepo } from './repositories/project-repo.js';
import { TaskRepo } from './repositories/task-repo.js';
import { ThreadRepo } from './repositories/thread-repo.js';

export { OfficeDatabase } from './database.js';
export { AgentRepo, type CreateAgentParams } from './repositories/agent-repo.js';
export { ApprovalRepo, type CreateApprovalParams } from './repositories/approval-repo.js';
export { LedgerRepo, type RecordTokenLedgerParams } from './repositories/ledger-repo.js';
export { McpRepo, type CreateMcpServerParams } from './repositories/mcp-repo.js';
export {
  MemoryRepo,
  type AddMemoryChunkParams,
  type MemoryEmbeddingRecord,
  type MemoryFtsMatch,
} from './repositories/memory-repo.js';
export {
  MessageRepo,
  type AppendMessageParams,
  type ListMessagesOptions,
} from './repositories/message-repo.js';
export { ProjectRepo, type CreateProjectParams } from './repositories/project-repo.js';
export {
  TaskRepo,
  type CreateSubtaskParams,
  type CreateTaskParams,
  type UpdateSubtaskPatch,
  type UpdateTaskProgressPatch,
} from './repositories/task-repo.js';
export { ThreadRepo, type CreateThreadParams } from './repositories/thread-repo.js';

export interface Repositories {
  projects: ProjectRepo;
  agents: AgentRepo;
  mcp: McpRepo;
  threads: ThreadRepo;
  tasks: TaskRepo;
  messages: MessageRepo;
  memory: MemoryRepo;
  approvals: ApprovalRepo;
  ledger: LedgerRepo;
}

/** Instantiates all SQLite-backed repositories bound to a single OfficeDatabase instance. */
export function createRepositories(officeDb: OfficeDatabase): Repositories {
  return {
    projects: new ProjectRepo(officeDb),
    agents: new AgentRepo(officeDb),
    mcp: new McpRepo(officeDb),
    threads: new ThreadRepo(officeDb),
    tasks: new TaskRepo(officeDb),
    messages: new MessageRepo(officeDb),
    memory: new MemoryRepo(officeDb),
    approvals: new ApprovalRepo(officeDb),
    ledger: new LedgerRepo(officeDb),
  };
}
