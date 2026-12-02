import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  LanguageModelV1,
  LanguageModelV1CallOptions,
  LanguageModelV1FunctionTool,
  LanguageModelV1FunctionToolCall,
  LanguageModelV1Prompt,
  LanguageModelV1StreamPart,
} from '@ai-sdk/provider';
import type {
  AgentProfile,
  CliAgentBackend,
  CliAgentConfig,
  CliBackendStatus,
} from '@myaioffice/shared';
import { PolicyGate } from '../security/policy-gate.js';
import { PolicyDeniedError } from '../tools/errors.js';

const execFileAsync = promisify(execFile);

const DEFAULT_CLI_TIMEOUT_MS = 300_000;
const MAX_CLI_OUTPUT_CHARS = 512_000;
const LARGE_PROMPT_STDIN_THRESHOLD = 4096;
const MAX_AGY_PROMPT_CHARS = 28_000;
const AGY_TRUNCATION_SUFFIX = '\n...[truncated]';
const DEFAULT_MAX_CLI_SESSIONS = 256;
const WINDOWS_EXECUTABLE_PRIORITY = ['.exe', '.cmd', '.bat'] as const;

/** Function signature for resolving a CLI executable path on the host PATH. */
export type CliWhichFn = (command: string) => Promise<string | null>;

/** Descriptor of the exact non-shell subprocess call prepared for a CLI agent backend. */
export interface CliProcessCall {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  shell: false;
  stdin?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

/** Raw stdout/stderr/exitCode captured from a CLI subprocess invocation. */
export interface CliProcessOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Injectable subprocess executor used by {@link CliAgentRunner}. */
export type CliProcessRunner = (call: CliProcessCall) => Promise<CliProcessOutput>;

/** Structured invocation produced by {@link buildCliInvocation}. */
export interface CliInvocation extends CliProcessCall {
  backend: CliAgentBackend;
  sessionId: string | null;
}

/** Parameters passed to {@link buildCliInvocation}. */
export interface BuildCliInvocationParams {
  cliConfig: CliAgentConfig;
  prompt: string;
  existingSessionId?: string | null;
  generatedSessionId?: string;
  worktreePath?: string;
  baseEnv?: Record<string, string | undefined>;
  policyGate?: PolicyGate;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** Direct chat: auto mode, hardened env, no tool bridge. */
  chatMode?: boolean;
  /** A previous turn exists for this session key: continue the most recent conversation (-c). */
  continueSession?: boolean;
}

/** Normalized usage metrics extracted from CLI JSON stdout (when reported). */
export interface CliUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens?: number;
}

/** Parsed tool call extracted from hybrid CLI JSON responses. */
export interface CliParsedToolCall {
  toolCallId?: string;
  toolName: string;
  args: unknown;
}

/** Normalized outcome returned by {@link parseCliJsonOutput}. */
export interface ParsedCliOutput {
  sessionId: string | null;
  text: string;
  usage?: CliUsageMetrics;
  toolCalls?: CliParsedToolCall[];
  parsedJson: boolean;
}

/** Parameters for direct {@link CliAgentRunner.runTurn} execution. */
export interface CliRunParams {
  cliConfig: CliAgentConfig;
  prompt: string;
  sessionKey?: string;
  existingSessionId?: string | null;
  worktreePath?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  onSessionId?: (sessionKey: string, sessionId: string) => void;
  chatMode?: boolean;
}

/** Parameters for prompt-array {@link CliAgentRunner.runPromptTurn} execution with delta prompting. */
export interface CliPromptTurnParams {
  cliConfig: CliAgentConfig;
  promptMessages: LanguageModelV1Prompt;
  toolsInstruction?: string;
  compactToolsReminder?: string;
  toolsSignature?: string;
  chatMode?: boolean;
  sessionKey?: string;
  existingSessionId?: string | null;
  worktreePath?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  onSessionId?: (sessionKey: string, sessionId: string) => void;
}

/** Result returned by {@link CliAgentRunner.runTurn} and {@link CliAgentRunner.runPromptTurn}. */
export interface CliRunResult {
  text: string;
  sessionId: string | null;
  usage?: CliUsageMetrics;
  toolCalls?: CliParsedToolCall[];
  sentPrompt: string;
  usedDeltaPrompt: boolean;
  invocation: CliInvocation;
}

/** Options configuring {@link CliAgentRunner}. */
export interface CliAgentRunnerOptions {
  processRunner?: CliProcessRunner;
  policyGate?: PolicyGate;
  baseEnv?: Record<string, string | undefined>;
  defaultTimeoutMs?: number;
  maxSessions?: number;
}

/** Options configuring {@link createCliLanguageModel}. */
export interface CreateCliLanguageModelOptions {
  agent: AgentProfile;
  cliRunner: CliAgentRunner;
  cliSessionKey?: string;
  worktreePath?: string;
  cliSessionId?: string;
  onSessionId?: (sessionKey: string, sessionId: string) => void;
  chatMode?: boolean;
}

const BACKEND_CAPABILITIES: Readonly<
  Record<
    CliAgentBackend,
    { supportsResume: boolean; supportsJsonOutput: boolean }
  >
> = {
  agy: { supportsResume: true, supportsJsonOutput: true },
  gemini: { supportsResume: true, supportsJsonOutput: true },
  claude: { supportsResume: true, supportsJsonOutput: true },
  codex: { supportsResume: false, supportsJsonOutput: true },
  custom: { supportsResume: false, supportsJsonOutput: false },
};

const DISCOVERABLE_BACKENDS: readonly Exclude<CliAgentBackend, 'custom'>[] = [
  'agy',
  'gemini',
  'claude',
  'codex',
];

/**
 * Selects the highest-priority executable candidate from a `where.exe`/`which` result list.
 * On Windows, `.exe`, `.cmd`, and `.bat` always take precedence over extensionless POSIX shell shims.
 */
export function selectPreferredExecutableCandidate(
  candidates: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | null {
  const cleaned = candidates.map((line) => line.trim()).filter((line) => line.length > 0);
  if (cleaned.length === 0) {
    return null;
  }
  if (platform === 'win32') {
    for (const ext of WINDOWS_EXECUTABLE_PRIORITY) {
      const match = cleaned.find((c) => c.toLowerCase().endsWith(ext));
      if (match) {
        return match;
      }
    }
  }
  return cleaned[0] ?? null;
}

async function defaultWhichFn(command: string): Promise<string | null> {
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(locator, [command], {
      windowsHide: true,
      timeout: 5000,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return selectPreferredExecutableCandidate(candidates, process.platform);
  } catch {
    return null;
  }
}

/**
 * Probes the local host PATH (`where.exe` on Windows, `which` on POSIX) for supported
 * local CLI agent executables (`agy`, `gemini`, `claude`, `codex`) plus `custom`.
 */
export async function discoverLocalCliAgents(
  whichFn: CliWhichFn = defaultWhichFn,
): Promise<CliBackendStatus[]> {
  const probed = await Promise.all(
    DISCOVERABLE_BACKENDS.map(async (backend): Promise<CliBackendStatus> => {
      let executablePath: string | null = null;
      try {
        const resolved = await whichFn(backend);
        executablePath = resolved && resolved.trim().length > 0 ? resolved.trim() : null;
      } catch {
        executablePath = null;
      }
      const caps = BACKEND_CAPABILITIES[backend];
      return {
        backend,
        installed: executablePath !== null,
        executablePath,
        supportsResume: caps.supportsResume,
        supportsJsonOutput: caps.supportsJsonOutput,
      };
    }),
  );

  const customCaps = BACKEND_CAPABILITIES.custom;
  probed.push({
    backend: 'custom',
    installed: true,
    executablePath: null,
    supportsResume: customCaps.supportsResume,
    supportsJsonOutput: customCaps.supportsJsonOutput,
  });

  return probed;
}

function quoteShellToken(token: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(token)) {
    return token;
  }
  return `"${token.replace(/(["\\])/g, '\\$1')}"`;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(targetResolved: string, rootResolved: string): boolean {
  const normRoot = normalizePathForCompare(rootResolved);
  const normTarget = normalizePathForCompare(targetResolved);
  const rel = path.relative(normRoot, normTarget);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExecutableOnPathSync(
  command: string,
  env: Record<string, string | undefined>,
  cwd?: string,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }

  const hasSeparator =
    /[\\/]/.test(trimmed) || (process.platform === 'win32' && /^[A-Za-z]:/.test(trimmed));
  if (hasSeparator) {
    const resolved = path.resolve(cwd ?? process.cwd(), trimmed);
    if (process.platform === 'win32') {
      const lower = resolved.toLowerCase();
      if (WINDOWS_EXECUTABLE_PRIORITY.some((ext) => lower.endsWith(ext))) {
        return isExistingFile(resolved) ? resolved : null;
      }
      for (const ext of WINDOWS_EXECUTABLE_PRIORITY) {
        const candidate = `${resolved}${ext}`;
        if (isExistingFile(candidate)) {
          return candidate;
        }
      }
    }
    return isExistingFile(resolved) ? resolved : null;
  }

  const pathVar = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathVar
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => d.length > 0);

  if (process.platform === 'win32') {
    const lower = trimmed.toLowerCase();
    const hasWinExt = WINDOWS_EXECUTABLE_PRIORITY.some((ext) => lower.endsWith(ext));
    for (const dir of dirs) {
      if (hasWinExt) {
        const candidate = path.join(dir, trimmed);
        if (isExistingFile(candidate)) {
          return candidate;
        }
      } else {
        for (const ext of WINDOWS_EXECUTABLE_PRIORITY) {
          const candidate = path.join(dir, `${trimmed}${ext}`);
          if (isExistingFile(candidate)) {
            return candidate;
          }
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, trimmed);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function denyPolicy(reason: string, matchedRule: string): never {
  throw new PolicyDeniedError(
    {
      verdict: 'DENY',
      reason,
      matchedRule,
    },
    `CLI configuration blocked by PolicyGate: ${reason}`,
  );
}

const HYBRID_FORBIDDEN_STANDALONE_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--yolo',
  '--full-auto',
  '--dangerously-bypass-approvals-and-sandbox',
]);

const HYBRID_FORBIDDEN_FLAG_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  '--approval-mode': new Set(['yolo', 'auto_edit', 'auto-edit']),
  '--permission-mode': new Set([
    'bypasspermissions',
    'acceptedits',
    'accept-edits',
    'dontask',
    'yolo',
    'auto',
  ]),
  '--mode': new Set([
    'accept-edits',
    'acceptedits',
    'auto_edit',
    'auto-edit',
    'auto',
    'yolo',
    'bypasspermissions',
  ]),
};

function assertNoHybridModeEscalation(
  backend: CliAgentBackend,
  extraArgs: readonly string[],
): void {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const raw = extraArgs[i]!;
    const lower = raw.toLowerCase();

    if (HYBRID_FORBIDDEN_STANDALONE_FLAGS.has(lower) || (backend === 'gemini' && lower === '-y')) {
      denyPolicy(
        `Mode-escalating flag "${raw}" is forbidden in hybrid executionMode`,
        'cli_hybrid_mode_escalation',
      );
    }

    const eqIdx = lower.indexOf('=');
    const flagName = eqIdx === -1 ? lower : lower.slice(0, eqIdx);
    const forbiddenValues = HYBRID_FORBIDDEN_FLAG_VALUES[flagName];
    if (forbiddenValues) {
      const value = eqIdx === -1 ? (extraArgs[i + 1] ?? '').toLowerCase() : lower.slice(eqIdx + 1);
      if (forbiddenValues.has(value)) {
        denyPolicy(
          `Mode-escalating flag "${flagName}=${value}" is forbidden in hybrid executionMode`,
          'cli_hybrid_mode_escalation',
        );
      }
    }
  }
}

function isRawScriptEvalFlag(token: string): boolean {
  const lower = token.toLowerCase();
  if (
    lower === '-e' ||
    lower === '--eval' ||
    lower.startsWith('--eval=') ||
    lower === '-c' ||
    lower === '/c' ||
    lower === '/k' ||
    lower === '--command' ||
    lower.startsWith('--command=') ||
    lower === '-command' ||
    lower.startsWith('-command=') ||
    lower === '--exec' ||
    lower.startsWith('--exec=') ||
    lower === '-enc' ||
    lower === '-enco' ||
    lower === '-encodedcommand' ||
    lower === '--encoded-command' ||
    lower.startsWith('-encodedcommand=') ||
    lower.startsWith('--encoded-command=')
  ) {
    return true;
  }
  // Combined short flags used by POSIX shells / interpreters such as `-ec` or `-lc`.
  if (/^-[a-z]*[ec][a-z]*$/i.test(lower) && (lower.includes('c') || lower.includes('e'))) {
    // Allow standard single-dash flags only if not `-c` / `-e` / `-ec` / `-lc` etc.,
    // wait: be conservative and check known eval combos like -ec, -ce, -lc, -ic, -xc.
    if (/^-[lix]*[ec][lix]*$/i.test(lower)) {
      return true;
    }
  }
  return false;
}

function stripWindowsExeExtension(name: string): string {
  return name.replace(/\.(?:exe|cmd|bat)$/i, '');
}

function assertNonCustomBackendCommandAllowed(
  backend: Exclude<CliAgentBackend, 'custom'>,
  rawCommand: string | undefined,
  env: Record<string, string | undefined>,
  worktreeRoot: string,
): void {
  const trimmed = rawCommand?.trim();
  if (!trimmed) {
    return;
  }

  if (/[;&|<>`\r\n]/.test(trimmed)) {
    denyPolicy(
      `Invalid CLI command "${trimmed}" for backend "${backend}"`,
      'cli_backend_command_invalid',
    );
  }

  const hasPathSyntax =
    /[\\/]/.test(trimmed) || (process.platform === 'win32' && /^[A-Za-z]:/.test(trimmed));

  if (!hasPathSyntax) {
    const normalized = stripWindowsExeExtension(trimmed).toLowerCase();
    if (normalized !== backend) {
      denyPolicy(
        `Backend "${backend}" requires executable "${backend}", got "${trimmed}"`,
        'cli_backend_command_mismatch',
      );
    }
    return;
  }

  const base = stripWindowsExeExtension(path.basename(trimmed)).toLowerCase();
  if (base !== backend) {
    denyPolicy(
      `Backend "${backend}" cannot override executable to "${trimmed}"`,
      'cli_backend_command_mismatch',
    );
  }

  const discovered = resolveExecutableOnPathSync(backend, env, worktreeRoot);
  if (!discovered || normalizePathForCompare(trimmed) !== normalizePathForCompare(discovered)) {
    denyPolicy(
      `Arbitrary path override "${trimmed}" for backend "${backend}" is forbidden unless resolved by PATH discovery`,
      'cli_backend_path_override_denied',
    );
  }
}

function assertCustomCommandAllowed(
  resolvedCommand: string,
  extraArgs: readonly string[],
  worktreeRoot: string,
): void {
  if (/[;&|<>`\r\n]/.test(resolvedCommand)) {
    denyPolicy(
      `Custom CLI command "${resolvedCommand}" contains forbidden shell metacharacters`,
      'cli_custom_command_metacharacters',
    );
  }

  if (
    resolvedCommand === '~' ||
    resolvedCommand.startsWith('~/') ||
    resolvedCommand.startsWith('~\\') ||
    /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(resolvedCommand)
  ) {
    denyPolicy(
      `Custom CLI command "${resolvedCommand}" escapes the assigned worktree`,
      'path_outside_worktree',
    );
  }

  const looksLikePath =
    /[\\/]/.test(resolvedCommand) ||
    resolvedCommand.startsWith('.') ||
    /^[A-Za-z]:/.test(resolvedCommand);

  if (looksLikePath) {
    const resolvedTarget = path.resolve(worktreeRoot, resolvedCommand);
    if (!isPathInsideRoot(resolvedTarget, worktreeRoot)) {
      denyPolicy(
        `Custom CLI command "${resolvedCommand}" resolves outside the assigned worktree root`,
        'path_outside_worktree',
      );
    }
  } else if (/\s/.test(resolvedCommand)) {
    denyPolicy(
      `Custom CLI command "${resolvedCommand}" must be a single executable name without inline arguments`,
      'cli_custom_command_inline_args',
    );
  }

  for (const arg of extraArgs) {
    if (isRawScriptEvalFlag(arg)) {
      denyPolicy(
        `Raw script-eval flag "${arg}" is forbidden in custom CLI execution`,
        'cli_custom_script_eval_denied',
      );
    }
  }
}

function assertCliConfigAllowedByPolicy(
  cliConfig: CliAgentConfig,
  resolvedCommand: string,
  worktreePath: string | undefined,
  policyGate: PolicyGate,
  env: Record<string, string | undefined>,
): void {
  const worktreeRoot = worktreePath ?? process.cwd();
  const extraArgs = cliConfig.extraArgs ?? [];

  if (cliConfig.executionMode === 'hybrid') {
    assertNoHybridModeEscalation(cliConfig.backend, extraArgs);
  }

  if (cliConfig.backend === 'custom') {
    assertCustomCommandAllowed(resolvedCommand, extraArgs, worktreeRoot);
  } else {
    assertNonCustomBackendCommandAllowed(cliConfig.backend, cliConfig.command, env, worktreeRoot);
  }

  const hasCustomCommand = cliConfig.backend === 'custom';

  if (!hasCustomCommand && extraArgs.length === 0) {
    return;
  }

  const commandHead = hasCustomCommand ? resolvedCommand : cliConfig.backend;

  const checks: string[] = [
    [commandHead, ...extraArgs].map(quoteShellToken).join(' '),
  ];

  // Also inspect nested shell/subcommand strings passed inside flags (e.g. `-c "git push"` or `['git', 'push']`).
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (
      (arg === '-c' || arg === '/c' || arg === '--command' || arg === '--exec') &&
      extraArgs[i + 1]
    ) {
      checks.push(extraArgs[i + 1]!);
    }
    const eqMatch = arg.match(/^--(?:command|exec)=(.+)$/i);
    if (eqMatch?.[1]) {
      checks.push(eqMatch[1]);
    }
    if (/^(?:git|rm|del|powershell|pwsh|sh|bash|cmd)(?:\.exe)?$/i.test(path.basename(arg))) {
      checks.push(extraArgs.slice(i).map(quoteShellToken).join(' '));
    }
  }

  for (const shellCmd of checks) {
    const decision = policyGate.evaluate({
      kind: 'shell',
      command: shellCmd,
      worktreeRoot,
    });
    if (decision.verdict !== 'ALLOW') {
      throw new PolicyDeniedError(
        decision,
        `CLI configuration blocked by PolicyGate: ${decision.reason}`,
      );
    }
  }
}

const AUTONOMOUS_EXACT_SCRUB_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

function scrubSensitiveEnvForAutonomousSubprocess(
  env: Record<string, string | undefined>,
): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      AUTONOMOUS_EXACT_SCRUB_KEYS.has(upper) ||
      upper.startsWith('MYAIOFFICE_') ||
      upper.startsWith('TELEGRAM_')
    ) {
      delete env[key];
    }
  }
}

/**
 * Constructs a non-shell subprocess invocation (`shell: false`) for a `CliAgentConfig`,
 * enforcing `PolicyGate` checks on `custom` commands and `extraArgs` plus remote-push
 * environment guards in `autonomous_subprocess` mode.
 */
export function buildCliInvocation(params: BuildCliInvocationParams): CliInvocation {
  const { cliConfig, prompt, existingSessionId, worktreePath } = params;
  const chatMode = params.chatMode === true;
  if (
    cliConfig.executionMode === 'autonomous_subprocess' &&
    (!worktreePath || worktreePath.trim().length === 0)
  ) {
    throw new Error('autonomous_subprocess mode requires an isolated worktreePath');
  }

  const policyGate = params.policyGate ?? new PolicyGate();
  const extraArgs = cliConfig.extraArgs ?? [];
  const baseEnv: Record<string, string | undefined> = {
    ...(params.baseEnv ?? process.env),
  };

  let command: string;
  if (cliConfig.backend === 'custom') {
    const customCmd = cliConfig.command?.trim();
    if (!customCmd) {
      throw new Error('CliAgentConfig with backend "custom" requires a non-empty command');
    }
    command = customCmd;
  } else {
    command = cliConfig.command?.trim() || cliConfig.backend;
  }

  assertCliConfigAllowedByPolicy(cliConfig, command, worktreePath, policyGate, baseEnv);

  const args: string[] = [];
  let stdin: string | undefined;
  let sessionId: string | null = existingSessionId ?? null;
  const useStdinForLargePrompt = prompt.length > LARGE_PROMPT_STDIN_THRESHOLD;

  switch (cliConfig.backend) {
    case 'agy': {
      // agy is a Go CLI whose -p flag takes a string arg and ignores stdin; placing flags first
      // and binding `-p=<prompt>` avoids `-p` consuming `--output-format`, while capping length
      // keeps Windows CreateProcessW command lines safely under 32KB.
      args.push('--output-format', 'json');
      const trimmedSubModel = cliConfig.subModel?.trim();
      if (trimmedSubModel) {
        args.push('--model', trimmedSubModel);
      }
      if (cliConfig.effort && trimmedSubModel) {
        args.push('--effort', cliConfig.effort);
      }
      if (cliConfig.reuseSession && (params.continueSession || existingSessionId)) {
        // -c continues the most recent conversation (cwd-scoped by running in the project root).
        args.push('-c');
      }
      args.push(
        '--mode',
        chatMode ? 'auto' : cliConfig.executionMode === 'hybrid' ? 'plan' : 'accept-edits',
      );
      args.push(...extraArgs);
      const effectivePrompt =
        prompt.length > MAX_AGY_PROMPT_CHARS
          ? `${prompt.slice(0, MAX_AGY_PROMPT_CHARS - AGY_TRUNCATION_SUFFIX.length)}${AGY_TRUNCATION_SUFFIX}`
          : prompt;
      args.push(`-p=${effectivePrompt}`);
      break;
    }

    case 'gemini': {
      if (useStdinForLargePrompt) {
        args.push('-p', '', '--output-format', 'json');
        stdin = prompt;
      } else {
        args.push('-p', prompt, '--output-format', 'json');
      }
      if (cliConfig.subModel) {
        args.push('-m', cliConfig.subModel);
      }
      if (cliConfig.reuseSession) {
        if (existingSessionId) {
          args.push('--resume', existingSessionId);
          sessionId = existingSessionId;
        } else {
          sessionId = params.generatedSessionId ?? randomUUID();
          args.push('--session-id', sessionId);
        }
      } else {
        sessionId = null;
      }
      if (!chatMode) {
        args.push(
          '--approval-mode',
          cliConfig.executionMode === 'hybrid' ? 'plan' : 'auto_edit',
        );
      } else if (cliConfig.executionMode === 'autonomous_subprocess') {
        args.push('--approval-mode', 'auto_edit');
      }
      args.push(...extraArgs);
      break;
    }

    case 'claude': {
      if (useStdinForLargePrompt) {
        args.push('-p', '--output-format', 'json');
        stdin = prompt;
      } else {
        args.push('-p', prompt, '--output-format', 'json');
      }
      if (cliConfig.subModel) {
        args.push('--model', cliConfig.subModel);
      }
      if (cliConfig.reuseSession) {
        if (existingSessionId) {
          args.push('--resume', existingSessionId);
        } else if (params.continueSession) {
          args.push('--continue');
        }
      }
      if (!chatMode && cliConfig.executionMode === 'hybrid') {
        args.push('--permission-mode', 'plan');
      } else if (cliConfig.executionMode === 'autonomous_subprocess') {
        args.push('--dangerously-skip-permissions');
      }
      args.push(...extraArgs);
      break;
    }

    case 'codex': {
      sessionId = null;
      args.push('exec', '--json');
      if (cliConfig.subModel) {
        args.push('--model', cliConfig.subModel);
      }
      if (cliConfig.executionMode === 'autonomous_subprocess') {
        args.push('--full-auto');
      }
      args.push(...extraArgs);
      if (useStdinForLargePrompt) {
        args.push('-');
        stdin = prompt;
      } else {
        args.push(prompt);
      }
      break;
    }

    case 'custom': {
      sessionId = null;
      let substitutedPlaceholder = false;
      for (const arg of extraArgs) {
        if (arg.includes('{{prompt}}')) {
          args.push(arg.replace(/\{\{prompt\}\}/g, prompt));
          substitutedPlaceholder = true;
        } else {
          args.push(arg);
        }
      }
      const hasPromptFlag = extraArgs.some((a) => a === '-p' || a === '--prompt');
      if (!substitutedPlaceholder && !hasPromptFlag && !useStdinForLargePrompt) {
        args.push('-p', prompt);
      }
      stdin = prompt;
      break;
    }
  }

  if (cliConfig.executionMode === 'autonomous_subprocess' || chatMode) {
    scrubSensitiveEnvForAutonomousSubprocess(baseEnv);
    baseEnv.GIT_SSH_COMMAND = 'false';
    baseEnv.GIT_TERMINAL_PROMPT = '0';
    baseEnv.GIT_ASKPASS = 'true';
    baseEnv.GIT_CONFIG_NOSYSTEM = '1';
    baseEnv.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    if (worktreePath && !chatMode) {
      baseEnv.MYAIOFFICE_AUTONOMOUS_WORKTREE = worktreePath;
    }
  }

  return {
    backend: cliConfig.backend,
    command,
    args,
    ...(worktreePath ? { cwd: worktreePath } : {}),
    env: baseEnv,
    shell: false,
    ...(stdin !== undefined ? { stdin } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.abortSignal !== undefined ? { abortSignal: params.abortSignal } : {}),
    sessionId,
  };
}

function resolveNpmCmdShimTarget(cmdFilePath: string): string | null {
  try {
    const stat = statSync(cmdFilePath);
    if (!stat.isFile() || stat.size > 16_384) {
      return null;
    }
    const content = readFileSync(cmdFilePath, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^@?rem\b/i.test(l) && !/^::/.test(l));

    const lastLine = lines[lines.length - 1];
    if (!lastLine) {
      return null;
    }

    const match = lastLine.match(
      /(?:^|&\s*)(?:"?(?:%_prog%|%~?dp0[\\/]*node(?:\.exe)?|node(?:\.exe)?)"?)\s+"?(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+\.(?:js|mjs|cjs))"?\s+%\*\s*$/i,
    );
    if (!match?.[1]) {
      return null;
    }

    const boilerplatePattern =
      /^(?:@?echo\s+off|goto\s+\S+|:[A-Za-z0-9_-]+|set\s+(?:"?dp0=%~dp0"?|"?_prog=(?:%dp0%|%~dp0)[\\/]*node\.exe"?|"?_prog=node"?|"?pathext=%pathext:[^%]+%"?)|exit\s+\/b(?:\s+\d+)?|setlocal(?:\s+\S+)*|endlocal|call\s+:find_dp0|if\s+exist\s+"?(?:%dp0%|%~dp0)[\\/]*node\.exe"?\s*\(|(?:\)\s*)?else\s*\(|\)|\{|\})$/i;
    for (let i = 0; i < lines.length - 1; i += 1) {
      if (!boilerplatePattern.test(lines[i]!)) {
        return null;
      }
    }

    const relScript = match[1].replace(/[\\/]+/g, path.sep);
    const resolvedScript = path.resolve(path.dirname(cmdFilePath), relScript);
    return isExistingFile(resolvedScript) ? resolvedScript : null;
  } catch {
    return null;
  }
}

function escapeCmdExeBatchArg(arg: string): string {
  let s = String(arg);
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = `"${s.replace(/(\\*)$/, '$1$1')}"`;
  // Escape cmd.exe metacharacters twice so they survive both `cmd /c` and batch `%*` re-evaluation.
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  return s;
}

function quoteCmdExeExecutable(execPath: string): string {
  return `"${execPath.replace(/"/g, '')}"`;
}

async function resolveSpawnTarget(call: CliProcessCall): Promise<{
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}> {
  if (process.platform !== 'win32') {
    return { command: call.command, args: call.args };
  }

  let resolved =
    resolveExecutableOnPathSync(call.command, call.env, call.cwd) ??
    (await defaultWhichFn(call.command)) ??
    call.command;

  const lower = resolved.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const jsEntry = resolveNpmCmdShimTarget(resolved);
    if (jsEntry) {
      return {
        command: process.execPath,
        args: [jsEntry, ...call.args],
      };
    }

    const comspec =
      call.env.ComSpec || call.env.COMSPEC || process.env.ComSpec || 'cmd.exe';
    const fullCmdLine = [
      quoteCmdExeExecutable(resolved),
      ...call.args.map(escapeCmdExeBatchArg),
    ].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${fullCmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: resolved, args: call.args };
}

async function defaultProcessRunner(call: CliProcessCall): Promise<CliProcessOutput> {
  const target = await resolveSpawnTarget(call);
  return new Promise((resolve, reject) => {
    const child = spawn(target.command, target.args, {
      cwd: call.cwd,
      env: call.env as NodeJS.ProcessEnv,
      shell: false,
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
      stdio: [call.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    if (call.stdin !== undefined && child.stdin) {
      child.stdin.write(call.stdin, 'utf8');
      child.stdin.end();
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const appendBounded = (buf: string, chunk: Buffer): string => {
      if (buf.length >= MAX_CLI_OUTPUT_CHARS) {
        return buf;
      }
      return (buf + chunk.toString('utf8')).slice(0, MAX_CLI_OUTPUT_CHARS);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited.
      }
    };

    const timeoutMs = call.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => {
      killChild();
    };
    if (call.abortSignal) {
      if (call.abortSignal.aborted) {
        killChild();
      } else {
        call.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      call.abortSignal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function asNonNegativeInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0
    ? Math.trunc(val)
    : undefined;
}

function asNonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function extractTextFromValue(val: unknown): string | null {
  if (typeof val === 'string') {
    return val;
  }
  if (Array.isArray(val)) {
    const parts = val
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.content === 'string') return rec.content;
        }
        return '';
      })
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (typeof rec.content === 'string') return rec.content;
  }
  return null;
}

function extractUsageFromRecord(rec: Record<string, unknown>): CliUsageMetrics | undefined {
  const usageObj =
    rec.usage && typeof rec.usage === 'object' && !Array.isArray(rec.usage)
      ? (rec.usage as Record<string, unknown>)
      : null;

  if (usageObj) {
    const promptTokens = asNonNegativeInt(
      usageObj.input_tokens ??
        usageObj.prompt_tokens ??
        usageObj.promptTokens ??
        usageObj.inputTokens ??
        usageObj.input,
    );
    const completionTokens = asNonNegativeInt(
      usageObj.output_tokens ??
        usageObj.completion_tokens ??
        usageObj.completionTokens ??
        usageObj.outputTokens ??
        usageObj.output ??
        usageObj.candidates,
    );
    const cachedInputTokens = asNonNegativeInt(
      usageObj.cache_read_input_tokens ??
        usageObj.cached_input_tokens ??
        usageObj.cachedInputTokens ??
        usageObj.cached_tokens ??
        usageObj.cached,
    );
    if (promptTokens !== undefined || completionTokens !== undefined) {
      return {
        promptTokens: promptTokens ?? 0,
        completionTokens: completionTokens ?? 0,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      };
    }
  }

  // Gemini CLI JSON output reports token breakdown under `stats.models.<model>.tokens`
  const stats =
    rec.stats && typeof rec.stats === 'object' && !Array.isArray(rec.stats)
      ? (rec.stats as Record<string, unknown>)
      : null;
  const models =
    stats?.models && typeof stats.models === 'object' && !Array.isArray(stats.models)
      ? (stats.models as Record<string, unknown>)
      : null;
  if (models) {
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedInputTokens = 0;
    let found = false;
    for (const modelStats of Object.values(models)) {
      if (!modelStats || typeof modelStats !== 'object') continue;
      const tokens = (modelStats as Record<string, unknown>).tokens;
      if (!tokens || typeof tokens !== 'object') continue;
      const tRec = tokens as Record<string, unknown>;
      const inp = asNonNegativeInt(tRec.prompt ?? tRec.input ?? tRec.inputTokens);
      const out = asNonNegativeInt(tRec.candidates ?? tRec.output ?? tRec.outputTokens);
      const cached = asNonNegativeInt(tRec.cached);
      if (inp !== undefined || out !== undefined) {
        found = true;
        promptTokens += inp ?? 0;
        completionTokens += out ?? 0;
        cachedInputTokens += cached ?? 0;
      }
    }
    if (found) {
      return {
        promptTokens,
        completionTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      };
    }
  }

  return undefined;
}

function extractParsedToolCallsArray(raw: unknown): CliParsedToolCall[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const parsed: CliParsedToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const toolName = asNonEmptyString(rec.toolName ?? rec.name);
    if (!toolName) continue;
    parsed.push({
      ...(typeof rec.toolCallId === 'string' && rec.toolCallId
        ? { toolCallId: rec.toolCallId }
        : {}),
      toolName,
      args: rec.args ?? rec.arguments ?? rec.input ?? {},
    });
  }
  return parsed;
}

function extractFromJsonObjects(objects: Record<string, unknown>[]): ParsedCliOutput {
  let sessionId: string | null = null;
  const textChunks: string[] = [];
  let usage: CliUsageMetrics | undefined;
  let toolCalls: CliParsedToolCall[] | undefined;

  for (const obj of objects) {
    const sid = asNonEmptyString(
      obj.session_id ??
        obj.conversation_id ??
        obj.sessionId ??
        obj.conversationId ??
        obj.thread_id ??
        obj.threadId,
    );
    if (sid) {
      sessionId = sid;
    }

    const objUsage = extractUsageFromRecord(obj);
    if (objUsage) {
      usage = objUsage;
    }

    const directToolCalls = extractParsedToolCallsArray(obj.toolCalls);
    if (directToolCalls && directToolCalls.length > 0) {
      toolCalls = directToolCalls;
    }

    const item =
      obj.item && typeof obj.item === 'object' && !Array.isArray(obj.item)
        ? (obj.item as Record<string, unknown>)
        : null;
    if (item && (item.type === 'agent_message' || item.type === 'message' || typeof item.text === 'string')) {
      const itemText = extractTextFromValue(item.text ?? item.content);
      if (itemText !== null && itemText.length > 0) {
        textChunks.push(itemText);
      }
      continue;
    }

    const candidateText =
      extractTextFromValue(obj.result) ??
      extractTextFromValue(obj.response) ??
      extractTextFromValue(obj.text) ??
      extractTextFromValue(obj.output) ??
      extractTextFromValue(obj.message) ??
      extractTextFromValue(obj.content);
    if (candidateText !== null && candidateText.length > 0) {
      textChunks.push(candidateText);
    }
  }

  return {
    sessionId,
    text: textChunks.join('\n'),
    ...(usage ? { usage } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    parsedJson: true,
  };
}

/**
 * Parses CLI agent JSON or NDJSON stdout cleanly, extracting `session_id` /
 * `conversation_id` / `sessionId`, response text, and token usage with raw-text fallback.
 */
export function parseCliJsonOutput(stdout: string): ParsedCliOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { sessionId: null, text: '', parsedJson: false };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const objs = parsed.filter(
        (v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v)),
      );
      if (objs.length > 0) {
        return extractFromJsonObjects(objs);
      }
    } else if (parsed && typeof parsed === 'object') {
      return extractFromJsonObjects([parsed as Record<string, unknown>]);
    }
  } catch {
    // Try NDJSON (e.g. `codex exec --json`) before falling back to raw text.
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > 1) {
    const objs: Record<string, unknown>[] = [];
    for (const line of lines) {
      try {
        const parsedLine: unknown = JSON.parse(line);
        if (parsedLine && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) {
          objs.push(parsedLine as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON lines when mixed with NDJSON events.
      }
    }
    if (objs.length > 0) {
      return extractFromJsonObjects(objs);
    }
  }

  return {
    sessionId: null,
    text: trimmed,
    parsedJson: false,
  };
}

function extractJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    candidates.unshift(fenceMatch[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to balanced brace scan.
    }
  }

  const braceStart = trimmed.indexOf('{');
  if (braceStart === -1) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(trimmed.slice(braceStart, i + 1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

function serializePromptMessage(msg: LanguageModelV1Prompt[number]): string {
  if (msg.role === 'system') {
    return `[System]\n${msg.content}`;
  }
  if (msg.role === 'user') {
    const parts = msg.content
      .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
      .join('\n');
    return `[User]\n${parts}`;
  }
  if (msg.role === 'assistant') {
    const parts = msg.content
      .map((part) => {
        if (part.type === 'text' || part.type === 'reasoning') {
          return part.text;
        }
        if (part.type === 'tool-call') {
          return `ToolCall ${part.toolName}(${typeof part.args === 'string' ? part.args : JSON.stringify(part.args)})`;
        }
        return `[${part.type}]`;
      })
      .join('\n');
    return `[Assistant]\n${parts}`;
  }
  const toolParts = msg.content
    .map(
      (part) =>
        `ToolResult ${part.toolName} [id=${part.toolCallId}]: ${
          typeof part.result === 'string' ? part.result : JSON.stringify(part.result)
        }`,
    )
    .join('\n');
  return `[Tool]\n${toolParts}`;
}

function fingerprintMessage(msg: LanguageModelV1Prompt[number]): string {
  return `${msg.role}:${serializePromptMessage(msg)}`;
}

function isAgyUnsupportedEffortError(output: CliProcessOutput): boolean {
  const combined = `${output.stdout}\n${output.stderr}`;
  return (
    /--effort is not supported/i.test(combined) ||
    /invalid model selection.*--effort/i.test(combined)
  );
}

function stripEffortFlag(args: readonly string[]): string[] | null {
  const stripped: string[] = [];
  let removed = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--effort') {
      removed = true;
      if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--effort=')) {
      removed = true;
      continue;
    }
    stripped.push(arg);
  }
  return removed ? stripped : null;
}

/**
 * Manages local CLI subprocess invocations, session-ID tracking (`sessionKey -> sessionId`),
 * delta prompting on resumed turns, and non-bypassable `autonomous_subprocess` safety guards.
 */
export class CliAgentRunner {
  private readonly processRunner: CliProcessRunner;
  private readonly policyGate: PolicyGate;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly defaultTimeoutMs?: number;
  private readonly maxSessions: number;

  private readonly sessionLruOrder = new Set<string>();
  private readonly sessionIds = new Map<string, string>();
  private readonly sessionBackends = new Map<string, CliAgentBackend>();
  private readonly sentPrefixSessions = new Set<string>();
  private readonly sentNonSystemFingerprints = new Map<string, string[]>();
  private readonly sentToolSignatures = new Map<string, string>();

  constructor(options: CliAgentRunnerOptions = {}) {
    this.processRunner = options.processRunner ?? defaultProcessRunner;
    this.policyGate = options.policyGate ?? new PolicyGate();
    this.baseEnv = options.baseEnv;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? DEFAULT_MAX_CLI_SESSIONS));
  }

  private touchSession(sessionKey: string): void {
    this.sessionLruOrder.delete(sessionKey);
    this.sessionLruOrder.add(sessionKey);
    while (this.sessionLruOrder.size > this.maxSessions) {
      const oldest = this.sessionLruOrder.values().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.clearSession(oldest);
    }
  }

  /** Seeds a persisted `sessionKey -> sessionId` mapping (e.g. from `TaskWorkingState.cliSessions`). */
  hydrateSession(sessionKey: string, sessionId: string, backend?: CliAgentBackend): void {
    const cleanKey = sessionKey.trim();
    const cleanId = sessionId.trim();
    if (!cleanKey || !cleanId) {
      return;
    }
    this.sessionIds.set(cleanKey, cleanId);
    this.sentPrefixSessions.add(cleanKey);
    if (backend) {
      this.sessionBackends.set(cleanKey, backend);
    }
    this.touchSession(cleanKey);
  }

  getSessionId(sessionKey: string): string | undefined {
    return this.sessionIds.get(sessionKey);
  }

  getSessionMap(): Record<string, string> {
    return Object.fromEntries(this.sessionIds.entries());
  }

  clearSession(sessionKey: string): void {
    this.sessionLruOrder.delete(sessionKey);
    this.sessionIds.delete(sessionKey);
    this.sessionBackends.delete(sessionKey);
    this.sentPrefixSessions.delete(sessionKey);
    this.sentNonSystemFingerprints.delete(sessionKey);
    this.sentToolSignatures.delete(sessionKey);
  }

  /** Clears all cached CLI sessions belonging to a given `taskRunId`. */
  clearTaskSessions(taskRunId: string): number {
    const cleanTaskId = taskRunId.trim();
    if (!cleanTaskId) {
      return 0;
    }
    const prefix = `${cleanTaskId}:`;
    const allKeys = new Set<string>([
      ...this.sessionLruOrder,
      ...this.sessionIds.keys(),
      ...this.sessionBackends.keys(),
      ...this.sentPrefixSessions,
      ...this.sentNonSystemFingerprints.keys(),
      ...this.sentToolSignatures.keys(),
    ]);
    let cleared = 0;
    for (const key of allKeys) {
      if (key === cleanTaskId || key.startsWith(prefix)) {
        this.clearSession(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  async runTurn(params: CliRunParams): Promise<CliRunResult> {
    if (params.cliConfig.executionMode === 'autonomous_subprocess' && !params.worktreePath) {
      throw new Error('autonomous_subprocess mode requires an isolated worktreePath');
    }

    const { resolvedExistingId, canResume, hasPrevTurn } = this.prepareSessionState(
      params.sessionKey,
      params.cliConfig,
      params.existingSessionId,
    );

    const invocation = buildCliInvocation({
      chatMode: params.chatMode === true,
      continueSession: hasPrevTurn,
      cliConfig: params.cliConfig,
      prompt: params.prompt,
      existingSessionId: resolvedExistingId,
      worktreePath: params.worktreePath,
      baseEnv: this.baseEnv,
      policyGate: this.policyGate,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
      abortSignal: params.abortSignal,
    });

    const output = await this.executeInvocation(invocation);
    const parsed = parseCliJsonOutput(output.stdout);
    const finalSessionId = parsed.sessionId ?? invocation.sessionId ?? resolvedExistingId;

    this.commitSessionState(
      params.sessionKey,
      params.cliConfig,
      finalSessionId,
      params.onSessionId,
    );

    return {
      text: parsed.text,
      sessionId: finalSessionId,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      ...(parsed.toolCalls ? { toolCalls: parsed.toolCalls } : {}),
      sentPrompt: params.prompt,
      usedDeltaPrompt: Boolean(canResume),
      invocation,
    };
  }

  /**
   * Executes a multi-message `LanguageModelV1Prompt` turn, automatically omitting Layer 1-3
   * system prefixes and previously sent turns when `reuseSession` has an active CLI session.
   */
  async runPromptTurn(params: CliPromptTurnParams): Promise<CliRunResult> {
    if (params.cliConfig.executionMode === 'autonomous_subprocess' && !params.worktreePath) {
      throw new Error('autonomous_subprocess mode requires an isolated worktreePath');
    }

    const { resolvedExistingId, canResume, hasPrevTurn } = this.prepareSessionState(
      params.sessionKey,
      params.cliConfig,
      params.existingSessionId,
    );

    if (params.chatMode) {
      return this.runChatTurn(params, resolvedExistingId, hasPrevTurn);
    }

    const nonSystemMessages = params.promptMessages.filter((m) => m.role !== 'system');
    const currentFingerprints = nonSystemMessages.map(fingerprintMessage);
    let selectedMessages: LanguageModelV1Prompt;
    let usedDeltaPrompt = false;

    if (canResume && params.sessionKey) {
      usedDeltaPrompt = true;
      const prevFingerprints = this.sentNonSystemFingerprints.get(params.sessionKey) ?? [];
      let sharedPrefixLen = 0;
      while (
        sharedPrefixLen < prevFingerprints.length &&
        sharedPrefixLen < currentFingerprints.length &&
        prevFingerprints[sharedPrefixLen] === currentFingerprints[sharedPrefixLen]
      ) {
        sharedPrefixLen += 1;
      }

      const unsent = nonSystemMessages.slice(sharedPrefixLen);
      if (unsent.length > 0) {
        selectedMessages = unsent;
      } else {
        // Fallback when caller rebuilt a fresh single-turn delta message or retried: take trailing turn messages.
        const lastAssistantIdx = nonSystemMessages.reduce(
          (acc, m, idx) => (m.role === 'assistant' ? idx : acc),
          -1,
        );
        if (lastAssistantIdx !== -1 && lastAssistantIdx < nonSystemMessages.length - 1) {
          selectedMessages = nonSystemMessages.slice(lastAssistantIdx);
        } else {
          selectedMessages =
            nonSystemMessages.length > 0 ? [nonSystemMessages[nonSystemMessages.length - 1]!] : [];
        }
      }
    } else {
      selectedMessages = params.promptMessages;
    }

    const sections = selectedMessages.map(serializePromptMessage);
    if (params.toolsInstruction) {
      const prevToolsSig = params.sessionKey
        ? this.sentToolSignatures.get(params.sessionKey)
        : undefined;
      if (
        usedDeltaPrompt &&
        params.compactToolsReminder &&
        params.toolsSignature !== undefined &&
        prevToolsSig === params.toolsSignature
      ) {
        sections.push(params.compactToolsReminder);
      } else {
        sections.push(params.toolsInstruction);
      }
    }

    const promptText = sections.filter((s) => s.trim().length > 0).join('\n\n');

    const invocation = buildCliInvocation({
      continueSession: hasPrevTurn,
      cliConfig: params.cliConfig,
      prompt: promptText,
      existingSessionId: resolvedExistingId,
      worktreePath: params.worktreePath,
      baseEnv: this.baseEnv,
      policyGate: this.policyGate,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
      abortSignal: params.abortSignal,
    });

    const output = await this.executeInvocation(invocation);
    const parsed = parseCliJsonOutput(output.stdout);
    const finalSessionId = parsed.sessionId ?? invocation.sessionId ?? resolvedExistingId;

    this.commitSessionState(
      params.sessionKey,
      params.cliConfig,
      finalSessionId,
      params.onSessionId,
    );

    if (params.sessionKey && params.cliConfig.reuseSession) {
      this.sentNonSystemFingerprints.set(params.sessionKey, currentFingerprints);
      if (params.toolsSignature !== undefined) {
        this.sentToolSignatures.set(params.sessionKey, params.toolsSignature);
      }
      this.touchSession(params.sessionKey);
    }

    return {
      text: parsed.text,
      sessionId: finalSessionId,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      ...(parsed.toolCalls ? { toolCalls: parsed.toolCalls } : {}),
      sentPrompt: promptText,
      usedDeltaPrompt,
      invocation,
    };
  }

  /** Direct chat turn: only the raw last user message, no tool bridge, auto mode, hardened env. */
  private async runChatTurn(
    params: CliPromptTurnParams,
    resolvedExistingId: string | null,
    hasPrevTurn: boolean,
  ): Promise<CliRunResult> {
    const lastUser = [...params.promptMessages].reverse().find((m) => m.role === 'user');
    const promptText = lastUser
      ? lastUser.content
          .map((p) => (p.type === 'text' ? p.text : ''))
          .join('')
      : '';
    const invocation = buildCliInvocation({
      chatMode: true,
      continueSession: hasPrevTurn,
      cliConfig: params.cliConfig,
      prompt: promptText,
      existingSessionId: resolvedExistingId,
      worktreePath: params.worktreePath,
      baseEnv: this.baseEnv,
      policyGate: this.policyGate,
      timeoutMs: params.timeoutMs ?? this.defaultTimeoutMs,
      abortSignal: params.abortSignal,
    });
    const output = await this.executeInvocation(invocation);
    const parsed = parseCliJsonOutput(output.stdout);
    const finalSessionId = parsed.sessionId ?? invocation.sessionId ?? resolvedExistingId;
    this.commitSessionState(params.sessionKey, params.cliConfig, finalSessionId, params.onSessionId);
    return {
      text: parsed.text,
      sessionId: finalSessionId,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      sentPrompt: promptText,
      usedDeltaPrompt: hasPrevTurn,
      invocation,
    };
  }

  private prepareSessionState(
    sessionKey: string | undefined,
    cliConfig: CliAgentConfig,
    existingSessionId: string | null | undefined,
  ): { resolvedExistingId: string | null; canResume: boolean; hasPrevTurn: boolean } {
    const supportsResume = BACKEND_CAPABILITIES[cliConfig.backend].supportsResume;
    if (!sessionKey || !cliConfig.reuseSession || !supportsResume) {
      return { resolvedExistingId: null, canResume: false, hasPrevTurn: false };
    }

    const previousBackend = this.sessionBackends.get(sessionKey);
    if (previousBackend && previousBackend !== cliConfig.backend) {
      this.clearSession(sessionKey);
    }

    if (existingSessionId && existingSessionId.trim().length > 0 && !this.sessionIds.has(sessionKey)) {
      this.hydrateSession(sessionKey, existingSessionId, cliConfig.backend);
    }

    const storedId = this.sessionIds.get(sessionKey) ?? null;
    if (storedId !== null || this.sessionBackends.has(sessionKey) || this.sentPrefixSessions.has(sessionKey)) {
      this.touchSession(sessionKey);
    }
    const canResume = storedId !== null && this.sentPrefixSessions.has(sessionKey);
    return {
      resolvedExistingId: storedId,
      canResume,
      hasPrevTurn: this.sentPrefixSessions.has(sessionKey),
    };
  }

  private commitSessionState(
    sessionKey: string | undefined,
    cliConfig: CliAgentConfig,
    finalSessionId: string | null,
    onSessionId?: (sessionKey: string, sessionId: string) => void,
  ): void {
    if (!sessionKey || !cliConfig.reuseSession) {
      return;
    }
    this.sessionBackends.set(sessionKey, cliConfig.backend);
    this.sentPrefixSessions.add(sessionKey);

    if (finalSessionId && finalSessionId.trim().length > 0) {
      const cleanId = finalSessionId.trim();
      const changed = this.sessionIds.get(sessionKey) !== cleanId;
      this.sessionIds.set(sessionKey, cleanId);
      if (changed && onSessionId) {
        onSessionId(sessionKey, cleanId);
      }
    }
    this.touchSession(sessionKey);
  }

  private async runProcessCall(invocation: CliInvocation): Promise<CliProcessOutput> {
    return this.processRunner({
      command: invocation.command,
      args: invocation.args,
      ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
      env: invocation.env,
      shell: false,
      ...(invocation.stdin !== undefined ? { stdin: invocation.stdin } : {}),
      ...(invocation.timeoutMs !== undefined ? { timeoutMs: invocation.timeoutMs } : {}),
      ...(invocation.abortSignal !== undefined ? { abortSignal: invocation.abortSignal } : {}),
    });
  }

  private async executeInvocation(invocation: CliInvocation): Promise<CliProcessOutput> {
    let output = await this.runProcessCall(invocation);

    if (
      !output.timedOut &&
      output.exitCode !== 0 &&
      invocation.backend === 'agy' &&
      isAgyUnsupportedEffortError(output)
    ) {
      const strippedArgs = stripEffortFlag(invocation.args);
      if (strippedArgs) {
        invocation.args = strippedArgs;
        output = await this.runProcessCall(invocation);
      }
    }

    if (output.timedOut) {
      throw new Error(
        `CLI backend "${invocation.backend}" timed out running "${invocation.command}"`,
      );
    }

    if (output.exitCode !== 0) {
      const detail = (output.stderr || output.stdout).trim().slice(0, 500);
      throw new Error(
        `CLI backend "${invocation.backend}" exited with code ${output.exitCode}${detail ? `: ${detail}` : ''}`,
      );
    }

    return output;
  }
}

function buildHybridToolsInstruction(
  tools: readonly LanguageModelV1FunctionTool[],
): { fullInstruction: string; compactReminder: string; signature: string } {
  const toolSpecs = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    parameters: t.parameters,
  }));

  const fullInstruction = [
    '[Tool Calling Contract]',
    'You are running in MyAiOffice hybrid mode. All repository edits and commands MUST go through the available tools below.',
    'Respond ONLY with a single valid JSON object matching this exact schema:',
    '{ "thought": "brief reasoning", "toolCalls": [{ "toolName": "<name>", "args": { ... } }], "finalText": "optional message when done (leave empty if calling tools)" }',
    'When no further tool calls are needed, set "toolCalls": [] and put your complete final answer in "finalText".',
    'Available tools:',
    JSON.stringify(toolSpecs),
  ].join('\n');

  const compactReminder = [
    '[Tool Calling Contract Reminder]',
    'Respond with JSON: { "thought": "...", "toolCalls": [{ "toolName": "...", "args": {...} }], "finalText": "..." }.',
  ].join('\n');

  return {
    fullInstruction,
    compactReminder,
    signature: tools.map((t) => t.name).sort().join(','),
  };
}

function normalizeHybridResponse(
  cliResult: CliRunResult,
  hasHybridTools: boolean,
): {
  text?: string;
  toolCalls?: LanguageModelV1FunctionToolCall[];
  finishReason: 'stop' | 'tool-calls';
} {
  if (!hasHybridTools) {
    return {
      text: cliResult.text,
      finishReason: 'stop',
    };
  }

  // Prefer direct top-level toolCalls if CLI output already provided them.
  if (cliResult.toolCalls && cliResult.toolCalls.length > 0) {
    return {
      ...(cliResult.text.trim().length > 0 ? { text: cliResult.text } : {}),
      toolCalls: cliResult.toolCalls.map((tc) => ({
        toolCallType: 'function' as const,
        toolCallId: tc.toolCallId ?? `cli-tc-${randomUUID()}`,
        toolName: tc.toolName,
        args: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
      })),
      finishReason: 'tool-calls',
    };
  }

  const parsedObj = extractJsonObjectFromText(cliResult.text);
  if (parsedObj) {
    const rawToolCalls = extractParsedToolCallsArray(parsedObj.toolCalls);
    const finalText =
      typeof parsedObj.finalText === 'string'
        ? parsedObj.finalText
        : typeof parsedObj.text === 'string'
          ? parsedObj.text
          : '';

    if (rawToolCalls && rawToolCalls.length > 0) {
      return {
        ...(finalText.trim().length > 0 ? { text: finalText } : {}),
        toolCalls: rawToolCalls.map((tc) => ({
          toolCallType: 'function' as const,
          toolCallId: tc.toolCallId ?? `cli-tc-${randomUUID()}`,
          toolName: tc.toolName,
          args: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
        })),
        finishReason: 'tool-calls',
      };
    }

    if (typeof parsedObj.finalText === 'string' || typeof parsedObj.text === 'string') {
      return {
        text: finalText,
        finishReason: 'stop',
      };
    }
  }

  // Graceful fallback: CLI answered in prose rather than structured JSON.
  return {
    text: cliResult.text,
    finishReason: 'stop',
  };
}

function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) {
    return 0;
  }
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * `ai@4.3.19`-compatible `LanguageModelV1` adapter backed by {@link CliAgentRunner},
 * supporting hybrid JSON tool-calling, delta session reuse, and streaming.
 */
export class CliLanguageModel implements LanguageModelV1 {
  readonly specificationVersion = 'v1' as const;
  readonly provider: string;
  readonly modelId: string;
  readonly defaultObjectGenerationMode = 'json' as const;
  readonly supportsStructuredOutputs = false;

  private readonly cliConfig: CliAgentConfig;
  private readonly cliRunner: CliAgentRunner;
  private readonly cliSessionKey?: string;
  private readonly worktreePath?: string;
  private readonly cliSessionId?: string;
  private readonly chatMode: boolean;
  private readonly onSessionId?: (sessionKey: string, sessionId: string) => void;

  constructor(options: CreateCliLanguageModelOptions) {
    if (!options.agent.cliConfig) {
      throw new Error(
        `Agent "${options.agent.slug}" (${options.agent.id}) uses provider "cli_agent" but cliConfig is missing`,
      );
    }
    this.cliConfig = options.agent.cliConfig;
    this.cliRunner = options.cliRunner;
    this.cliSessionKey = options.cliSessionKey;
    this.worktreePath = options.worktreePath;
    this.cliSessionId = options.cliSessionId;
    this.onSessionId = options.onSessionId;
    this.chatMode = options.chatMode === true;
    this.provider = `cli_agent.${this.cliConfig.backend}`;
    this.modelId = this.cliConfig.subModel ?? options.agent.model;
  }

  async doGenerate(callOptions: LanguageModelV1CallOptions) {
    return this.executeCall(callOptions);
  }

  async doStream(callOptions: LanguageModelV1CallOptions) {
    const result = await this.executeCall(callOptions);
    const stream = new ReadableStream<LanguageModelV1StreamPart>({
      start(controller) {
        if (result.text && result.text.length > 0) {
          controller.enqueue({
            type: 'text-delta',
            textDelta: result.text,
          });
        }
        if (result.toolCalls) {
          for (const tc of result.toolCalls) {
            controller.enqueue({
              type: 'tool-call',
              ...tc,
            });
          }
        }
        controller.enqueue({
          type: 'finish',
          finishReason: result.finishReason,
          usage: result.usage,
          ...(result.providerMetadata ? { providerMetadata: result.providerMetadata } : {}),
        });
        controller.close();
      },
    });

    return {
      stream,
      rawCall: result.rawCall,
    };
  }

  private async executeCall(callOptions: LanguageModelV1CallOptions) {
    const functionTools: LanguageModelV1FunctionTool[] =
      callOptions.mode.type === 'regular' && callOptions.mode.tools
        ? callOptions.mode.tools.filter(
            (t): t is LanguageModelV1FunctionTool => t.type === 'function',
          )
        : [];

    const hasHybridTools =
      !this.chatMode && this.cliConfig.executionMode === 'hybrid' && functionTools.length > 0;

    let toolsInstruction: string | undefined;
    let compactToolsReminder: string | undefined;
    let toolsSignature: string | undefined;

    if (hasHybridTools) {
      const built = buildHybridToolsInstruction(functionTools);
      toolsInstruction = built.fullInstruction;
      compactToolsReminder = built.compactReminder;
      toolsSignature = built.signature;
    } else if (!this.chatMode && callOptions.mode.type === 'object-json' && callOptions.mode.schema) {
      toolsInstruction = [
        'Respond ONLY with a single valid JSON object conforming to this JSON schema:',
        JSON.stringify(callOptions.mode.schema),
      ].join('\n');
    }

    const cliResult = await this.cliRunner.runPromptTurn({
      ...(this.chatMode ? { chatMode: true } : {}),
      cliConfig: this.cliConfig,
      promptMessages: callOptions.prompt,
      ...(toolsInstruction ? { toolsInstruction } : {}),
      ...(compactToolsReminder ? { compactToolsReminder } : {}),
      ...(toolsSignature ? { toolsSignature } : {}),
      ...(this.cliSessionKey ? { sessionKey: this.cliSessionKey } : {}),
      ...(this.cliSessionId ? { existingSessionId: this.cliSessionId } : {}),
      ...(this.worktreePath ? { worktreePath: this.worktreePath } : {}),
      ...(callOptions.abortSignal ? { abortSignal: callOptions.abortSignal } : {}),
      ...(this.onSessionId ? { onSessionId: this.onSessionId } : {}),
    });

    const normalized = normalizeHybridResponse(cliResult, hasHybridTools);
    const promptTokens =
      cliResult.usage?.promptTokens ?? estimateTokenCount(cliResult.sentPrompt);
    const completionTokens =
      cliResult.usage?.completionTokens ?? estimateTokenCount(cliResult.text);
    const providerMetadata =
      cliResult.usage?.cachedInputTokens !== undefined
        ? {
            cli_agent: {
              cachedInputTokens: cliResult.usage.cachedInputTokens,
            },
          }
        : undefined;

    return {
      ...normalized,
      usage: {
        promptTokens,
        completionTokens,
      },
      ...(providerMetadata ? { providerMetadata } : {}),
      rawCall: {
        rawPrompt: cliResult.sentPrompt,
        rawSettings: {
          backend: this.cliConfig.backend,
          executionMode: this.cliConfig.executionMode,
          ...(cliResult.sessionId ? { sessionId: cliResult.sessionId } : {}),
          usedDeltaPrompt: cliResult.usedDeltaPrompt,
        },
      },
    };
  }
}

/**
 * Factory creating a {@link CliLanguageModel} wrapping {@link CliAgentRunner} so `cli_agent`
 * profiles plug seamlessly into `LlmGateway.generateTurn` and `LlmGateway.streamTurn`.
 */
export function createCliLanguageModel(options: CreateCliLanguageModelOptions): CliLanguageModel {
  return new CliLanguageModel(options);
}
