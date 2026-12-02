import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROTECTED_BRANCHES,
  type ApprovalActionKind,
  type McpToolPolicy,
  type PolicyDecision,
} from '@myaioffice/shared';
import { splitShellCommands, tokenizeShellSegment } from './shell-tokenizer.js';

export interface PolicyShellEvaluationInput {
  kind: 'shell';
  command: string;
  worktreeRoot: string;
  currentBranch?: string;
  protectedBranches?: readonly string[];
  dbPath?: string;
}

export interface PolicyFsEvaluationInput {
  kind: 'fs';
  operation: 'read' | 'write' | 'edit' | 'delete' | 'list' | 'search';
  targetPath: string;
  worktreeRoot: string;
  protectedBranches?: readonly string[];
  dbPath?: string;
}

export interface PolicyMcpEvaluationInput {
  kind: 'mcp';
  serverId: string;
  serverName?: string;
  toolName: string;
  policy?: McpToolPolicy;
  readOnlyHint?: boolean;
  strictMode?: boolean;
  args?: Record<string, unknown>;
}

export type PolicyEvaluationInput =
  | PolicyShellEvaluationInput
  | PolicyFsEvaluationInput
  | PolicyMcpEvaluationInput;

export interface PolicyGateOptions {
  protectedBranches?: readonly string[];
  dbPath?: string;
  strictMcpMode?: boolean;
}

const PROTECTED_DB_FILENAMES = new Set([
  'ai-office.db',
  'ai-office.db-wal',
  'ai-office.db-shm',
]);

const SAFE_ENV_EXAMPLES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const WINDOWS_SLASH_SWITCH_COMMANDS = new Set([
  'cmd',
  'cmd.exe',
  'del',
  'erase',
  'dir',
  'rd',
  'rmdir',
  'copy',
  'xcopy',
  'robocopy',
  'move',
  'taskkill',
  'findstr',
]);

const TOOL_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']),
  gh: new Set(['-R', '--repo', '-h', '--hostname']),
  npm: new Set(['-w', '--workspace', '--prefix', '-C', '--userconfig', '--cache', '--registry', '--tag']),
  pnpm: new Set(['-F', '--filter', '-C', '--dir', '--config', '--workspace-root']),
  yarn: new Set(['--cwd', '--registry']),
  bun: new Set(['--cwd', '--config', '-c']),
  vercel: new Set(['-S', '--scope', '-t', '--token', '-A', '--local-config', '-Q', '--global-config', '--cwd']),
  netlify: new Set(['--site', '-s', '--auth', '-a', '--dir', '--filter']),
  docker: new Set(['-c', '--context', '-H', '--host', '--config', '-l', '--log-level', '--tlskey', '--tlscert', '--tlscacert']),
  podman: new Set(['-c', '--context', '--connection', '-H', '--host', '--url', '--identity']),
  kubectl: new Set(['-n', '--namespace', '--context', '--cluster', '--user', '--kubeconfig', '-s', '--server', '--token', '--as', '--as-group']),
  terraform: new Set(['-chdir']),
  helm: new Set(['-n', '--namespace', '--kube-context', '--kubeconfig', '--kube-apiserver', '--kube-token', '--registry-config', '--repository-cache', '--repository-config']),
  fly: new Set(['-a', '--app', '-c', '--config', '-t', '--access-token', '-o', '--org']),
  flyctl: new Set(['-a', '--app', '-c', '--config', '-t', '--access-token', '-o', '--org']),
};

const VERDICT_RANK: Record<PolicyDecision['verdict'], number> = {
  ALLOW: 0,
  REQUIRE_APPROVAL: 1,
  DENY: 2,
};

function pickHigherSeverity(a: PolicyDecision, b: PolicyDecision): PolicyDecision {
  return VERDICT_RANK[b.verdict] > VERDICT_RANK[a.verdict] ? b : a;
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

/**
 * Resolves `absPath` via `realpathSync`, or if it does not yet exist, resolves the nearest
 * existing ancestor (following dangling symlinks safely) and appends remaining path segments.
 */
export function resolveRealPathOrNearestParent(absPath: string, depth = 0): string {
  if (depth > 32) {
    const err = new Error(`Too many levels of symbolic links: "${absPath}"`);
    (err as NodeJS.ErrnoException).code = 'ELOOP';
    throw err;
  }
  const normalized = path.resolve(absPath);
  try {
    return realpathSync(normalized);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw err;
    }
    try {
      const stat = lstatSync(normalized);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(normalized);
        const resolvedTarget = path.resolve(path.dirname(normalized), linkTarget);
        return resolveRealPathOrNearestParent(resolvedTarget, depth + 1);
      }
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw lstatErr;
      }
    }
    const parent = path.dirname(normalized);
    if (parent === normalized) {
      return normalized;
    }
    return path.join(
      resolveRealPathOrNearestParent(parent, depth),
      path.basename(normalized),
    );
  }
}

function isProtectedDatabasePath(rawPath: string, resolvedPath: string, dbPath?: string): boolean {
  const normalizedBase = path.basename(rawPath).toLowerCase();
  const resolvedBase = path.basename(resolvedPath).toLowerCase();
  if (PROTECTED_DB_FILENAMES.has(normalizedBase) || PROTECTED_DB_FILENAMES.has(resolvedBase)) {
    return true;
  }
  if (dbPath) {
    const normDb = normalizePathForCompare(dbPath);
    const normTarget = normalizePathForCompare(resolvedPath);
    if (
      normTarget === normDb ||
      normTarget === `${normDb}-wal` ||
      normTarget === `${normDb}-shm`
    ) {
      return true;
    }
  }
  return false;
}

function isSensitiveEnvOrCredentialPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);

  if (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV_EXAMPLES.has(base))) {
    return true;
  }
  if (
    lower.includes('/.ssh/') ||
    lower.startsWith('~/.ssh') ||
    lower.startsWith('.ssh/') ||
    base === '.ssh' ||
    base === 'id_rsa' ||
    base === 'id_ed25519'
  ) {
    return true;
  }
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base === '.npmrc' ||
    base === '.netrc' ||
    base === 'credentials.json'
  ) {
    return true;
  }
  return false;
}

function isPosixOrWindowsRoot(rawToken: string): boolean {
  const trimmed = rawToken.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) {
    return false;
  }
  return (
    trimmed === '/' ||
    trimmed === '/*' ||
    trimmed === '~' ||
    trimmed === '~/' ||
    trimmed === '~\\' ||
    trimmed === '~/*' ||
    trimmed === '$HOME' ||
    trimmed === '$HOME/' ||
    trimmed === '$HOME/*' ||
    trimmed === '%USERPROFILE%' ||
    /^[A-Za-z]:[\\/]?(\*)?$/.test(trimmed) ||
    /^\/(bin|boot|dev|etc|home|lib|lib64|opt|proc|root|sbin|sys|usr|var)(\/\*?)?$/i.test(
      trimmed,
    ) ||
    /^[A-Za-z]:[\\/](windows|program files|program files \(x86\)|users)([\\/]\*?)?$/i.test(
      trimmed,
    )
  );
}

function isExternalHomeOrEnvPath(token: string): boolean {
  return (
    token === '~' ||
    token.startsWith('~/') ||
    token.startsWith('~\\') ||
    /^~[a-zA-Z0-9._-]+(?:[\\/]|$)/.test(token) ||
    /^\$(?:\{HOME\}|HOME)(?:[\\/]|$)/.test(token) ||
    /^%(?:USERPROFILE|HOME)%(?:[\\/]|$)/i.test(token)
  );
}

function isPathLikeToken(token: string): boolean {
  if (!token || token === '/dev/null') {
    return false;
  }
  if (
    token.startsWith('-') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token) ||
    /^git@/i.test(token)
  ) {
    return false;
  }
  if (/^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(token)) {
    return false;
  }
  if (/\.\.\./.test(token)) {
    return false;
  }
  if (isExternalHomeOrEnvPath(token)) {
    return true;
  }
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(token)) {
    return true;
  }
  if (/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(token)) {
    return true;
  }
  if (/^[/\\]|^\.[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(token)) {
    return true;
  }
  return false;
}

function isUncPath(token: string): boolean {
  return /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(token);
}

function extractCandidatePathsFromToken(rawToken: string, rootResolved: string, dbPath?: string): string[] {
  let tok = rawToken;
  const redirMatch = tok.match(/^(?:\d+)?(?:&>>?|<>|>>?|<)(.+)$/);
  if (redirMatch?.[1]) {
    tok = redirMatch[1];
  }

  const candidates: string[] = [];

  const envMatch = tok.match(/^[A-Za-z_][A-Za-z0-9_]*=(.+)$/);
  if (envMatch?.[1]) {
    candidates.push(envMatch[1]);
    return candidates;
  }

  const longFlagMatch = tok.match(/^--[A-Za-z0-9_-]+=(.+)$/);
  if (longFlagMatch?.[1]) {
    candidates.push(longFlagMatch[1]);
    return candidates;
  }

  const shortFlagMatch = tok.match(/^-[a-zA-Z](.+)$/);
  if (shortFlagMatch?.[1]) {
    const rest = shortFlagMatch[1];
    if (
      isPathLikeToken(rest) ||
      isSensitiveEnvOrCredentialPath(rest) ||
      isProtectedDatabasePath(rest, path.resolve(rootResolved, rest), dbPath)
    ) {
      candidates.push(rest);
      return candidates;
    }
  }

  candidates.push(tok);
  return candidates;
}

interface UnwrappedCommand {
  effectiveTokens: string[];
  hadBareEnv: boolean;
  extraSubcommandsToInspect: string[];
  extraTokenCommandsToInspect: string[][];
}

function unwrapCommandPrefixes(tokens: readonly string[]): UnwrappedCommand {
  let rest = [...tokens];
  let hadBareEnv = false;
  const extraSubcommandsToInspect: string[] = [];
  const extraTokenCommandsToInspect: string[][] = [];

  while (rest.length > 0) {
    const head = rest[0]!;

    // 1. Leading KEY=VALUE env assignment
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      rest = rest.slice(1);
      continue;
    }

    const base = path.basename(head).toLowerCase();

    // 2. Transparent wrappers
    if (base === 'env') {
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (
          arg === '-u' ||
          arg === '--unset' ||
          arg === '-C' ||
          arg === '--chdir' ||
          arg === '--block-signal' ||
          arg === '--default-signal' ||
          arg === '--ignore-signal'
        ) {
          idx += 2;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (rest[idx + 1]) {
            extraSubcommandsToInspect.push(rest[idx + 1]!);
          }
          idx += 2;
          continue;
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          extraSubcommandsToInspect.push(arg.slice(2));
          idx += 1;
          continue;
        }
        const combinedS = arg.match(/^-[iv0]+S(.*)$/);
        if (combinedS) {
          if (combinedS[1]) {
            extraSubcommandsToInspect.push(combinedS[1]);
            idx += 1;
          } else {
            if (rest[idx + 1]) {
              extraSubcommandsToInspect.push(rest[idx + 1]!);
            }
            idx += 2;
          }
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          extraSubcommandsToInspect.push(arg.slice('--split-string='.length));
          idx += 1;
          continue;
        }
        if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx >= rest.length) {
        hadBareEnv = true;
        rest = [];
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'command') {
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (/^-[pvV]+$/.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'nohup' || base === 'time') {
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-p') {
          idx += 1;
          continue;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'nice') {
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-n' || arg === '--adjustment') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('--adjustment=') || /^-\d+$/.test(arg) || /^-n\d+$/.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'timeout') {
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          // Skip required <duration> following `--`
          if (idx < rest.length) {
            idx += 1;
          }
          break;
        }
        if (arg === '-k' || arg === '--kill-after' || arg === '-s' || arg === '--signal') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        // Skip the required <duration> positional arg and optional `--` before wrapped command
        idx += 1;
        if (rest[idx] === '--') {
          idx += 1;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'xargs') {
      const xargsValueFlags = new Set([
        '-a',
        '--arg-file',
        '-d',
        '--delimiter',
        '-E',
        '--eof',
        '-I',
        '--replace',
        '-L',
        '--max-lines',
        '-n',
        '--max-args',
        '-P',
        '--max-procs',
        '-s',
        '--max-chars',
        '--process-slot-var',
      ]);
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (xargsValueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    if (base === 'find') {
      const execFlags = new Set(['-exec', '-execdir', '-ok', '-okdir']);
      for (let idx = 1; idx < rest.length; idx += 1) {
        if (!execFlags.has(rest[idx]!)) {
          continue;
        }
        const slice: string[] = [];
        let j = idx + 1;
        while (j < rest.length && rest[j] !== ';' && rest[j] !== '+') {
          slice.push(rest[j]!);
          j += 1;
        }
        if (slice.length > 0) {
          extraTokenCommandsToInspect.push(slice);
        }
        idx = j;
      }
      break;
    }

    if (base === 'sudo' || base === 'doas') {
      const valueFlags =
        base === 'sudo'
          ? new Set(['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '-U', '-D', '-R'])
          : new Set(['-u', '-C']);
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      rest = rest.slice(idx);
      continue;
    }

    // 3. Package runners (`npx`, `bunx`, `pnpm dlx`, `yarn dlx`)
    if (base === 'npx' || base === 'bunx') {
      const valueFlags = new Set(['-p', '--package', '--cache', '--userconfig']);
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (arg === '--') {
          idx += 1;
          break;
        }
        if (arg === '-c' || arg === '--call') {
          if (rest[idx + 1]) {
            extraSubcommandsToInspect.push(rest[idx + 1]!);
          }
          idx += 2;
          continue;
        }
        if (arg.startsWith('--call=')) {
          extraSubcommandsToInspect.push(arg.slice('--call='.length));
          idx += 1;
          continue;
        }
        if (valueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < rest.length) {
        rest = rest.slice(idx);
        continue;
      }
    }

    if (base === 'pnpm' || base === 'yarn') {
      const preDlxValueFlags = new Set(['--filter', '-F', '--cwd', '-C', '--dir', '--config']);
      let idx = 1;
      while (idx < rest.length) {
        const arg = rest[idx]!;
        if (preDlxValueFlags.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      if (rest[idx]?.toLowerCase() === 'dlx' && idx + 1 < rest.length) {
        idx += 1;
        while (idx < rest.length) {
          const arg = rest[idx]!;
          if (arg === '--') {
            idx += 1;
            break;
          }
          if (arg === '--package' || arg === '-p') {
            idx += 2;
            continue;
          }
          if (arg.startsWith('-')) {
            idx += 1;
            continue;
          }
          break;
        }
        if (idx < rest.length) {
          rest = rest.slice(idx);
          continue;
        }
      }
    }

    break;
  }

  return {
    effectiveTokens: rest,
    hadBareEnv,
    extraSubcommandsToInspect,
    extraTokenCommandsToInspect,
  };
}

function extractSubcommandAndArgs(
  tokens: readonly string[],
  valueFlags: ReadonlySet<string>,
): {
  positionals: string[];
  argsAfterFirst: string[];
  seenLeadingFlags: string[];
} {
  const positionals: string[] = [];
  const seenLeadingFlags: string[] = [];
  let argsAfterFirst: string[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      positionals.push(...tokens.slice(i + 1));
      if (argsAfterFirst.length === 0 && tokens.length > i + 2) {
        argsAfterFirst = tokens.slice(i + 2);
      }
      break;
    }
    if (positionals.length === 0) {
      if (valueFlags.has(tok)) {
        seenLeadingFlags.push(tok);
        if (tokens[i + 1] !== undefined) {
          seenLeadingFlags.push(tokens[i + 1]!);
        }
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        seenLeadingFlags.push(tok);
        continue;
      }
      positionals.push(tok);
      argsAfterFirst = tokens.slice(i + 1);
      continue;
    }
    if (!tok.startsWith('-')) {
      positionals.push(tok);
    }
  }

  return {
    positionals,
    argsAfterFirst,
    seenLeadingFlags,
  };
}

function hasRecursiveRmFlags(tokens: readonly string[]): boolean {
  return tokens.some(
    (t) =>
      /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(t) ||
      t === '--recursive',
  );
}

function hasForceAndRecursiveRmFlags(tokens: readonly string[]): boolean {
  let hasR = false;
  let hasF = false;
  for (const t of tokens) {
    if (t === '--recursive') {
      hasR = true;
    } else if (t === '--force') {
      hasF = true;
    } else if (/^-[a-zA-Z]+$/.test(t)) {
      if (t.includes('r') || t.includes('R')) {
        hasR = true;
      }
      if (t.includes('f')) {
        hasF = true;
      }
    }
  }
  return hasR && hasF;
}

function extractWrapperSubcommand(tokens: readonly string[]): string | null {
  if (tokens.length === 0) {
    return null;
  }
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (cmd === 'sh' || cmd === 'bash' || cmd === 'zsh' || cmd === 'dash' || cmd === 'ash') {
    let cIndex = -1;
    for (let idx = 1; idx < tokens.length; idx += 1) {
      const t = tokens[idx]!;
      if (t === '--') {
        break;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) {
        cIndex = idx;
        break;
      }
    }
    if (cIndex !== -1) {
      let argIdx = cIndex + 1;
      if (tokens[argIdx] === '--') {
        argIdx += 1;
      }
      if (tokens[argIdx]) {
        return tokens[argIdx]!;
      }
    }
  }
  if (cmd === 'su') {
    for (let idx = 1; idx < tokens.length; idx += 1) {
      const t = tokens[idx]!;
      if (t === '--') {
        break;
      }
      if (t === '--command') {
        return tokens[idx + 1] ?? null;
      }
      if (t.startsWith('--command=')) {
        return t.slice('--command='.length);
      }
      const cMatch = t.match(/^-[a-zA-Z]*c(.*)$/);
      if (cMatch) {
        if (cMatch[1]) {
          return cMatch[1];
        }
        return tokens[idx + 1] ?? null;
      }
    }
  }
  if (cmd === 'cmd' || cmd === 'cmd.exe') {
    const cIndex = tokens.findIndex(
      (t, idx) => idx > 0 && (t.toLowerCase() === '/c' || t.toLowerCase() === '/k'),
    );
    if (cIndex !== -1 && tokens.slice(cIndex + 1).length > 0) {
      return tokens.slice(cIndex + 1).join(' ');
    }
  }
  if (cmd === 'powershell' || cmd === 'powershell.exe' || cmd === 'pwsh' || cmd === 'pwsh.exe') {
    const cIndex = tokens.findIndex(
      (t, idx) =>
        idx > 0 &&
        (t.toLowerCase() === '-command' || t.toLowerCase() === '-c'),
    );
    if (cIndex !== -1 && tokens.slice(cIndex + 1).length > 0) {
      return tokens.slice(cIndex + 1).join(' ');
    }
  }
  if (cmd === 'eval' && tokens.length > 1) {
    return tokens.slice(1).join(' ');
  }
  return null;
}

function findPowerShellEncodedCommand(tokens: readonly string[]): {
  present: boolean;
  encodedPayload?: string;
} {
  if (tokens.length === 0) {
    return { present: false };
  }
  const cmd = path.basename(tokens[0]!).toLowerCase();
  if (cmd !== 'powershell' && cmd !== 'powershell.exe' && cmd !== 'pwsh' && cmd !== 'pwsh.exe') {
    return { present: false };
  }
  for (let idx = 1; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    const sepMatch = tok.match(/^(-[a-zA-Z]+)[:=](.+)$/);
    const flag = (sepMatch ? sepMatch[1]! : tok).toLowerCase();
    const isEncodedFlag =
      flag === '-ec' ||
      (flag.startsWith('-e') && flag.length >= 2 && '-encodedcommand'.startsWith(flag));
    if (isEncodedFlag) {
      return {
        present: true,
        encodedPayload: sepMatch ? sepMatch[2] : tokens[idx + 1],
      };
    }
  }
  return { present: false };
}

function tryDecodeUtf16Base64Command(encoded?: string): string | null {
  if (!encoded) {
    return null;
  }
  const trimmed = encoded.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return null;
  }
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length < 2 || buf.length % 2 !== 0) {
      return null;
    }
    const decoded = buf.toString('utf16le').trim();
    if (!decoded || decoded.includes('\uFFFD') || decoded.includes('\u0000')) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Deterministic, non-bypassable PolicyGate evaluating filesystem, shell, and MCP calls.
 */
export class PolicyGate {
  private readonly defaultProtectedBranches: readonly string[];
  private readonly defaultDbPath?: string;
  private readonly strictMcpMode: boolean;

  constructor(options?: PolicyGateOptions) {
    this.defaultProtectedBranches =
      options?.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
    this.defaultDbPath = options?.dbPath;
    this.strictMcpMode = options?.strictMcpMode ?? true;
  }

  evaluate(input: PolicyEvaluationInput): PolicyDecision {
    switch (input.kind) {
      case 'fs':
        return this.evaluateFs(input);
      case 'shell':
        return this.evaluateShell(input);
      case 'mcp':
        return this.evaluateMcp(input);
    }
  }

  private evaluateFs(input: PolicyFsEvaluationInput): PolicyDecision {
    const rootResolved = path.resolve(input.worktreeRoot);
    const targetResolved = path.resolve(rootResolved, input.targetPath);
    const dbPath = input.dbPath ?? this.defaultDbPath;

    let rootReal: string;
    let targetReal: string;
    try {
      rootReal = resolveRealPathOrNearestParent(rootResolved);
      targetReal = resolveRealPathOrNearestParent(targetResolved);
    } catch {
      return {
        verdict: 'DENY',
        reason: `Path "${input.targetPath}" could not be safely resolved inside worktree`,
        matchedRule: 'path_outside_worktree',
      };
    }

    if (
      isProtectedDatabasePath(input.targetPath, targetResolved, dbPath) ||
      isProtectedDatabasePath(input.targetPath, targetReal, dbPath)
    ) {
      return {
        verdict: 'DENY',
        reason: 'Direct access to ai-office.db is forbidden',
        matchedRule: 'protected_database',
      };
    }

    if (!isPathInsideRoot(targetResolved, rootResolved) || !isPathInsideRoot(targetReal, rootReal)) {
      return {
        verdict: 'DENY',
        reason: `Path "${input.targetPath}" resolves outside the assigned worktree root`,
        matchedRule: 'path_outside_worktree',
      };
    }

    if (
      (input.operation === 'write' || input.operation === 'edit' || input.operation === 'delete') &&
      (path.basename(targetResolved) === '.git' ||
        targetResolved.split(path.sep).includes('.git') ||
        path.basename(targetReal) === '.git' ||
        targetReal.split(path.sep).includes('.git'))
    ) {
      return {
        verdict: 'DENY',
        reason: 'Modifying .git metadata directly is forbidden',
        matchedRule: 'protected_git_metadata',
      };
    }

    if (isSensitiveEnvOrCredentialPath(input.targetPath) || isSensitiveEnvOrCredentialPath(targetReal)) {
      return {
        verdict: 'REQUIRE_APPROVAL',
        actionKind: 'env_access',
        reason: `Accessing sensitive environment or credential file "${input.targetPath}" requires approval`,
        matchedRule: 'fs_env_access',
      };
    }

    return {
      verdict: 'ALLOW',
      reason: 'Filesystem operation within assigned worktree is allowed',
      matchedRule: 'fs_worktree_allow',
    };
  }

  private evaluateMcp(input: PolicyMcpEvaluationInput): PolicyDecision {
    if (input.policy === 'read_only') {
      return {
        verdict: 'ALLOW',
        reason: `MCP tool "${input.toolName}" is classified as read_only`,
        matchedRule: 'mcp_read_only',
      };
    }

    if (input.policy === 'external_approval') {
      return {
        verdict: 'REQUIRE_APPROVAL',
        actionKind: 'external_mcp',
        reason: `MCP tool "${input.toolName}" requires external user approval`,
        matchedRule: 'mcp_external_approval',
      };
    }

    const strict = input.strictMode ?? this.strictMcpMode;
    if (input.readOnlyHint && !strict) {
      return {
        verdict: 'ALLOW',
        reason: `MCP tool "${input.toolName}" declares readOnlyHint`,
        matchedRule: 'mcp_read_only_hint',
      };
    }

    if (strict) {
      return {
        verdict: 'REQUIRE_APPROVAL',
        actionKind: 'external_mcp',
        reason: `Unmapped MCP tool "${input.toolName}" requires approval in strict mode`,
        matchedRule: 'mcp_unmapped_strict',
      };
    }

    return {
      verdict: 'ALLOW',
      reason: `MCP tool "${input.toolName}" allowed in non-strict mode`,
      matchedRule: 'mcp_non_strict_allow',
    };
  }

  private evaluateShell(input: PolicyShellEvaluationInput): PolicyDecision {
    const trimmed = input.command.trim();
    if (!trimmed) {
      return {
        verdict: 'DENY',
        reason: 'Empty shell command is not allowed',
        matchedRule: 'empty_command',
        subcommands: [],
      };
    }

    const parsed = splitShellCommands(trimmed);
    const protectedBranches = new Set(
      (input.protectedBranches ?? this.defaultProtectedBranches).map((b) => b.trim()),
    );
    const dbPath = input.dbPath ?? this.defaultDbPath;

    let worstDecision: PolicyDecision = {
      verdict: 'ALLOW',
      reason: 'All shell segments allowed inside worktree',
      matchedRule: 'shell_allow',
      subcommands: parsed.segments,
    };

    // Detect remote pipe-to-shell patterns such as `curl ... | sh` or `curl ... | sudo sh`
    for (let i = 0; i < parsed.rawTokensPerSegment.length - 1; i += 1) {
      const leftTokens = unwrapCommandPrefixes(parsed.rawTokensPerSegment[i] ?? []).effectiveTokens;
      const rightTokens = unwrapCommandPrefixes(parsed.rawTokensPerSegment[i + 1] ?? []).effectiveTokens;
      const leftCmd = path.basename(leftTokens[0] ?? '').toLowerCase();
      const rightCmd = path.basename(rightTokens[0] ?? '').toLowerCase();
      if (
        (leftCmd === 'curl' || leftCmd === 'wget' || leftCmd === 'invoke-webrequest' || leftCmd === 'iwr') &&
        (rightCmd === 'sh' || rightCmd === 'bash' || rightCmd === 'zsh' || rightCmd === 'pwsh' || rightCmd === 'powershell')
      ) {
        return {
          verdict: 'DENY',
          reason: 'Piping remote downloads directly into a shell is forbidden',
          matchedRule: 'remote_code_execution',
          subcommands: parsed.segments,
        };
      }
    }

    for (let i = 0; i < parsed.segments.length; i += 1) {
      const segment = parsed.segments[i]!;
      const tokens = parsed.rawTokensPerSegment[i] ?? tokenizeShellSegment(segment);
      const segDecision = this.evaluateSingleShellSegment(
        segment,
        tokens,
        input,
        protectedBranches,
        dbPath,
      );
      worstDecision = pickHigherSeverity(worstDecision, segDecision);
      if (worstDecision.verdict === 'DENY') {
        return {
          ...worstDecision,
          subcommands: parsed.segments,
        };
      }
    }

    return {
      ...worstDecision,
      subcommands: parsed.segments,
    };
  }

  private evaluateSingleShellSegment(
    segment: string,
    tokens: readonly string[],
    input: PolicyShellEvaluationInput,
    protectedBranches: ReadonlySet<string>,
    dbPath?: string,
  ): PolicyDecision {
    if (tokens.length === 0) {
      return {
        verdict: 'ALLOW',
        reason: 'Empty segment',
        matchedRule: 'shell_allow',
      };
    }

    const rootResolved = path.resolve(input.worktreeRoot);

    // 1. Protect ai-office.db anywhere in segment or tokens
    if (
      /(?:^|[\s"'`=/\\>])ai-office\.db(?:-(?:wal|shm))?(?:$|[\s"'`])/i.test(segment) ||
      tokens.some((rawTok) =>
        extractCandidatePathsFromToken(rawTok, rootResolved, dbPath).some((cand) =>
          isProtectedDatabasePath(cand, path.resolve(rootResolved, cand), dbPath),
        ),
      )
    ) {
      return {
        verdict: 'DENY',
        reason: 'Touching ai-office.db from shell commands is forbidden',
        matchedRule: 'protected_database',
      };
    }

    const {
      effectiveTokens,
      hadBareEnv,
      extraSubcommandsToInspect,
      extraTokenCommandsToInspect,
    } = unwrapCommandPrefixes(tokens);

    let accumulatedDecision: PolicyDecision = {
      verdict: 'ALLOW',
      reason: 'Shell segment complies with PolicyGate worktree rules',
      matchedRule: 'shell_segment_allow',
    };

    // Inspect any inline subcommands from `env -S ...` or `npx -c ...`
    for (const extraCmd of extraSubcommandsToInspect) {
      const inner = this.evaluateShell({ ...input, command: extraCmd });
      accumulatedDecision = pickHigherSeverity(accumulatedDecision, inner);
      if (accumulatedDecision.verdict === 'DENY') {
        return accumulatedDecision;
      }
    }

    // Inspect token-slice subcommands such as `find ... -exec ... \;`
    for (const extraTokens of extraTokenCommandsToInspect) {
      const inner = this.evaluateSingleShellSegment(
        extraTokens.join(' '),
        extraTokens,
        input,
        protectedBranches,
        dbPath,
      );
      accumulatedDecision = pickHigherSeverity(accumulatedDecision, inner);
      if (accumulatedDecision.verdict === 'DENY') {
        return accumulatedDecision;
      }
    }

    const cmd = effectiveTokens[0]
      ? path.basename(effectiveTokens[0]).toLowerCase()
      : '';

    // Inspect PowerShell -EncodedCommand / -enc / -e
    const psEncoded = findPowerShellEncodedCommand(effectiveTokens);
    if (psEncoded.present) {
      const decoded = tryDecodeUtf16Base64Command(psEncoded.encodedPayload);
      if (decoded) {
        const inner = this.evaluateShell({ ...input, command: decoded });
        if (inner.verdict === 'DENY' || inner.verdict === 'REQUIRE_APPROVAL') {
          accumulatedDecision = pickHigherSeverity(accumulatedDecision, inner);
          if (accumulatedDecision.verdict === 'DENY') {
            return accumulatedDecision;
          }
        } else {
          return {
            verdict: 'DENY',
            reason: 'PowerShell -EncodedCommand is forbidden because it obscures command inspection',
            matchedRule: 'encoded_powershell_command',
          };
        }
      } else {
        return {
          verdict: 'DENY',
          reason: 'PowerShell -EncodedCommand is forbidden because it obscures command inspection',
          matchedRule: 'encoded_powershell_command',
        };
      }
    }

    // Inspect shell wrappers such as `sh -ec "..."`, `bash -lc "..."`, `su -c "..."`, `cmd /c ...`, `powershell -Command ...`
    const wrapperInner = extractWrapperSubcommand(effectiveTokens);
    if (wrapperInner) {
      const innerDecision = this.evaluateShell({
        ...input,
        command: wrapperInner,
      });
      accumulatedDecision = pickHigherSeverity(accumulatedDecision, innerDecision);
      if (accumulatedDecision.verdict === 'DENY') {
        return accumulatedDecision;
      }
    }

    // 2. Check path containment across ALL tokens (including flags & KEY=VALUE) BEFORE sensitive env file checks
    let hasSensitiveEnvTarget = false;
    const isWinSlashCmd = WINDOWS_SLASH_SWITCH_COMMANDS.has(cmd);
    for (const rawTok of tokens) {
      const candidates = extractCandidatePathsFromToken(rawTok, rootResolved, dbPath);
      for (const cand of candidates) {
        if (isWinSlashCmd && /^\/[a-zA-Z]{1,2}$/.test(cand)) {
          continue;
        }
        if (isPathLikeToken(cand)) {
          if (isExternalHomeOrEnvPath(cand) || isUncPath(cand)) {
            return {
              verdict: 'DENY',
              reason: `External path "${cand}" is outside the assigned worktree`,
              matchedRule: 'path_outside_worktree',
            };
          }
          const resolved = path.resolve(rootResolved, cand);
          if (!isPathInsideRoot(resolved, rootResolved)) {
            return {
              verdict: 'DENY',
              reason: `Shell path argument "${cand}" escapes worktree root`,
              matchedRule: 'path_outside_worktree',
            };
          }
        }
        if (isSensitiveEnvOrCredentialPath(cand)) {
          hasSensitiveEnvTarget = true;
        }
      }
    }

    // 3. Hard DENY destructive system/root operations
    if (cmd === 'format' || cmd === 'mkfs' || cmd.startsWith('mkfs.')) {
      return {
        verdict: 'DENY',
        reason: `Disk formatting command "${cmd}" is forbidden`,
        matchedRule: 'destructive_system_cmd',
      };
    }
    if (cmd === 'dd' && effectiveTokens.some((t) => /^of=\/dev\//i.test(t))) {
      return {
        verdict: 'DENY',
        reason: 'Writing directly to raw block devices is forbidden',
        matchedRule: 'destructive_system_cmd',
      };
    }

    if (cmd === 'rm' && hasRecursiveRmFlags(effectiveTokens)) {
      const targets = effectiveTokens.slice(1).filter((t) => !t.startsWith('-'));
      for (const target of targets) {
        if (isPosixOrWindowsRoot(target)) {
          return {
            verdict: 'DENY',
            reason: `Recursive deletion of "${target}" is forbidden`,
            matchedRule: 'destructive_system_delete',
          };
        }
        const resolved = path.resolve(rootResolved, target);
        if (!isPathInsideRoot(resolved, rootResolved)) {
          return {
            verdict: 'DENY',
            reason: `Recursive deletion outside worktree ("${target}") is forbidden`,
            matchedRule: 'path_outside_worktree',
          };
        }
      }
      if (
        hasForceAndRecursiveRmFlags(effectiveTokens) &&
        targets.some((t) => {
          const clean = t.replace(/\\/g, '/').replace(/\/+$/, '');
          return clean === '.' || clean === '*' || clean === '.git' || clean.startsWith('.git/');
        })
      ) {
        return {
          verdict: 'REQUIRE_APPROVAL',
          actionKind: 'destructive_cmd',
          reason: 'Recursive force deletion on repository root or .git requires approval',
          matchedRule: 'destructive_rm_repo',
        };
      }
    }

    if (
      cmd === 'del' ||
      cmd === 'erase' ||
      cmd === 'rd' ||
      cmd === 'rmdir' ||
      cmd === 'remove-item'
    ) {
      for (const tok of effectiveTokens.slice(1)) {
        if (tok.startsWith('-') || /^\/[a-z]+$/i.test(tok)) {
          continue;
        }
        if (isPosixOrWindowsRoot(tok)) {
          return {
            verdict: 'DENY',
            reason: `Destructive deletion targeting "${tok}" is forbidden`,
            matchedRule: 'destructive_system_delete',
          };
        }
      }
    }

    // 4. Git rules
    if (cmd === 'git' || cmd === 'git.exe') {
      const { positionals, argsAfterFirst, seenLeadingFlags } = extractSubcommandAndArgs(
        effectiveTokens,
        TOOL_VALUE_FLAGS.git!,
      );
      const subcommand = positionals[0]?.toLowerCase() ?? null;
      const args = argsAfterFirst;
      const hasRepoOverrideFlag = seenLeadingFlags.some((f, idx) => {
        if (f === '--git-dir' || f === '--work-tree' || f.startsWith('--git-dir=') || f.startsWith('--work-tree=')) {
          return true;
        }
        if (f === '-C') {
          const dir = seenLeadingFlags[idx + 1];
          return dir !== undefined && dir !== '.';
        }
        return f.startsWith('-C') && f !== '-C.';
      });

      const hasAliasOverride = seenLeadingFlags.some((f, idx) => {
        if (f === '-c' || f === '--config-env') {
          const val = seenLeadingFlags[idx + 1];
          return val !== undefined && /^alias\./i.test(val);
        }
        if (f.startsWith('-c') && f.length > 2) {
          return /^alias\./i.test(f.slice(2));
        }
        if (f.startsWith('--config-env=')) {
          return /^alias\./i.test(f.slice('--config-env='.length));
        }
        return false;
      });
      if (hasAliasOverride) {
        return {
          verdict: 'DENY',
          reason: 'Defining inline git aliases via -c alias.* is forbidden',
          matchedRule: 'git_inline_alias_forbidden',
        };
      }

      const resolveProtectedBranchRef = (arg: string): string | null => {
        if (protectedBranches.has(arg)) {
          return arg;
        }
        if (arg.startsWith('refs/heads/')) {
          const branchName = arg.slice('refs/heads/'.length);
          if (protectedBranches.has(branchName)) {
            return branchName;
          }
        }
        return null;
      };

      if (subcommand === 'push') {
        return pickHigherSeverity(
          accumulatedDecision,
          this.approval('git_push', 'git push requires explicit user approval', 'git_push'),
        );
      }
      if (subcommand === 'merge' || subcommand === 'rebase' || subcommand === 'cherry-pick') {
        return pickHigherSeverity(
          accumulatedDecision,
          this.approval(
            'git_merge',
            `git ${subcommand} requires explicit user approval`,
            `git_${subcommand}`,
          ),
        );
      }
      if (subcommand === 'branch') {
        const hasDelete = args.some(
          (a) => a === '--delete' || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(a),
        );
        const hasMutatingFlag = args.some(
          (a) =>
            a === '--force' ||
            a === '--move' ||
            a === '--copy' ||
            /^-[a-zA-Z]*[fFmMcC][a-zA-Z]*$/.test(a),
        );
        const targetsProtected = args.some(
          (a) => a !== '--' && !a.startsWith('-') && resolveProtectedBranchRef(a) !== null,
        );
        if ((hasDelete || hasMutatingFlag) && targetsProtected) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              'Mutating or deleting a protected branch requires explicit user approval',
              hasDelete ? 'git_delete_protected_branch' : 'git_mutate_protected_branch',
            ),
          );
        }
      }
      if (subcommand === 'update-ref') {
        const touchesProtected =
          args.includes('--stdin') ||
          args.some((a) => {
            if (a.startsWith('refs/heads/')) {
              return protectedBranches.has(a.slice('refs/heads/'.length));
            }
            return (
              a === 'HEAD' &&
              input.currentBranch !== undefined &&
              protectedBranches.has(input.currentBranch)
            );
          });
        if (touchesProtected) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              'git update-ref targeting a protected branch requires explicit user approval',
              'git_update_ref_protected',
            ),
          );
        }
      }
      if (subcommand === 'symbolic-ref') {
        const targetsProtected = args.some(
          (a) => a !== '--' && !a.startsWith('-') && resolveProtectedBranchRef(a) !== null,
        );
        if (targetsProtected) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              'git symbolic-ref targeting a protected ref requires explicit user approval',
              'git_symbolic_ref_protected',
            ),
          );
        }
      }
      if (subcommand === 'reset' && args.includes('--hard')) {
        const targetsProtected = args.some((a) => !a.startsWith('-') && protectedBranches.has(a));
        const currentIsProtected =
          input.currentBranch !== undefined && protectedBranches.has(input.currentBranch);
        const unverifiedBranch =
          !input.currentBranch ||
          !input.currentBranch.startsWith('ai-office/') ||
          hasRepoOverrideFlag;
        if (targetsProtected || currentIsProtected || unverifiedBranch) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              'git reset --hard on a protected or unverified branch requires explicit user approval',
              'git_reset_hard_protected',
            ),
          );
        }
      }
      if (subcommand === 'checkout' || subcommand === 'switch') {
        const dashDashIdx = args.indexOf('--');
        const branchArgs = dashDashIdx === -1 ? args : args.slice(0, dashDashIdx);
        const targetProtected = branchArgs.find(
          (a) => !a.startsWith('-') && protectedBranches.has(a),
        );
        if (targetProtected) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              `Switching to protected branch "${targetProtected}" requires explicit user approval`,
              'git_checkout_protected_branch',
            ),
          );
        }
      }
      if (subcommand === 'clean') {
        const cleanFlags = args
          .filter((a) => a.startsWith('-') && !a.startsWith('--'))
          .join('');
        if (
          (cleanFlags.includes('f') && (cleanFlags.includes('d') || cleanFlags.includes('x'))) ||
          args.includes('--force')
        ) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'destructive_cmd',
              'git clean with force/untracked deletion requires explicit user approval',
              'git_clean_destructive',
            ),
          );
        }
      }
      if (subcommand === 'commit') {
        if (input.currentBranch !== undefined && protectedBranches.has(input.currentBranch)) {
          return {
            verdict: 'DENY',
            reason: `Direct git commit on protected branch "${input.currentBranch}" is forbidden`,
            matchedRule: 'git_commit_protected_branch',
          };
        }
        if (
          !input.currentBranch ||
          !input.currentBranch.startsWith('ai-office/') ||
          hasRepoOverrideFlag
        ) {
          return pickHigherSeverity(
            accumulatedDecision,
            this.approval(
              'git_merge',
              `git commit requires a verified ai-office/* worktree branch`,
              'git_commit_unverified_branch',
            ),
          );
        }
      }
    }

    // 5. GitHub CLI rules (skipping leading flags such as `-R owner/repo`)
    if (cmd === 'gh' || cmd === 'gh.exe') {
      const { positionals } = extractSubcommandAndArgs(
        effectiveTokens,
        TOOL_VALUE_FLAGS.gh!,
      );
      const sub1 = positionals[0]?.toLowerCase();
      const sub2 = positionals[1]?.toLowerCase();
      if (
        (sub1 === 'pr' && (sub2 === 'create' || sub2 === 'merge')) ||
        (sub1 === 'release' && sub2 === 'create')
      ) {
        return pickHigherSeverity(
          accumulatedDecision,
          this.approval(
            'git_merge',
            `gh ${sub1} ${sub2} requires explicit user approval`,
            'gh_external_git_action',
          ),
        );
      }
    }

    // 6. Deploy / publish / remote execution rules (skipping leading flags such as `--workspace pkg`)
    const normalizedCmd = cmd.endsWith('.exe') ? cmd.slice(0, -4) : cmd;
    const toolFlags = TOOL_VALUE_FLAGS[normalizedCmd];
    const subArg1 = toolFlags
      ? extractSubcommandAndArgs(effectiveTokens, toolFlags).positionals[0]?.toLowerCase()
      : effectiveTokens.slice(1).find((t) => !t.startsWith('-'))?.toLowerCase();

    if (
      ((normalizedCmd === 'npm' ||
        normalizedCmd === 'pnpm' ||
        normalizedCmd === 'yarn' ||
        normalizedCmd === 'bun') &&
        subArg1 === 'publish') ||
      (normalizedCmd === 'vercel' &&
        (subArg1 === 'deploy' ||
          subArg1 === 'prod' ||
          effectiveTokens.includes('--prod'))) ||
      (normalizedCmd === 'netlify' && subArg1 === 'deploy') ||
      ((normalizedCmd === 'docker' || normalizedCmd === 'podman') && subArg1 === 'push') ||
      (normalizedCmd === 'kubectl' &&
        (subArg1 === 'apply' ||
          subArg1 === 'delete' ||
          subArg1 === 'replace' ||
          subArg1 === 'patch')) ||
      (normalizedCmd === 'terraform' && (subArg1 === 'apply' || subArg1 === 'destroy')) ||
      (normalizedCmd === 'helm' &&
        (subArg1 === 'upgrade' || subArg1 === 'install' || subArg1 === 'uninstall')) ||
      ((normalizedCmd === 'fly' || normalizedCmd === 'flyctl') && subArg1 === 'deploy') ||
      normalizedCmd === 'ssh' ||
      normalizedCmd === 'scp' ||
      normalizedCmd === 'rsync'
    ) {
      return pickHigherSeverity(
        accumulatedDecision,
        this.approval(
          'deploy',
          `Deployment or remote operation "${normalizedCmd}" requires explicit user approval`,
          `deploy_${normalizedCmd}`,
        ),
      );
    }

    // 7. Environment / secret inspection rules
    if (
      hasSensitiveEnvTarget ||
      hadBareEnv ||
      cmd === 'printenv' ||
      (cmd === 'set' && effectiveTokens.length === 1) ||
      ((cmd === 'get-childitem' || cmd === 'gci' || cmd === 'ls' || cmd === 'dir') &&
        effectiveTokens.some((t) => t.toLowerCase().startsWith('env:')))
    ) {
      return pickHigherSeverity(
        accumulatedDecision,
        this.approval(
          'env_access',
          'Inspecting environment variables or secret files requires explicit user approval',
          'shell_env_access',
        ),
      );
    }

    return accumulatedDecision;
  }

  private approval(
    actionKind: ApprovalActionKind,
    reason: string,
    matchedRule: string,
  ): PolicyDecision {
    return {
      verdict: 'REQUIRE_APPROVAL',
      actionKind,
      reason,
      matchedRule,
    };
  }
}
