export interface SplitShellCommandsResult {
  segments: string[];
  hasSubshellOrBacktick: boolean;
  rawTokensPerSegment: string[][];
}

function isRedirectBeforeAmpersand(raw: string, index: number): boolean {
  if (index <= 0) {
    return false;
  }
  const prev = raw[index - 1];
  return prev === '>' || prev === '<';
}

function isTokenBoundaryEscapable(
  nextChar: string | undefined,
  prevChar: string | undefined,
): boolean {
  if (!nextChar) {
    return false;
  }
  // Preserve Windows drive/path backslashes such as C:\ or dir\file.
  if (prevChar === ':') {
    return false;
  }
  return /[\s"'\\&|;<>()$`]/.test(nextChar);
}

function shouldPreserveWindowsBackslashes(
  segment: string,
  backslashIndex: number,
  currentToken: string,
): boolean {
  const afterEq = currentToken.includes('=')
    ? currentToken.slice(currentToken.lastIndexOf('=') + 1)
    : currentToken;

  // Drive prefix like C:\foo\bar or C:\
  if (/^[A-Za-z]:(?:$|\\)/.test(afterEq)) {
    return true;
  }
  // Dot-relative Windows path like .\script or ..\etc\passwd
  if (/^\.\.?(?:$|\\)/.test(afterEq)) {
    return true;
  }
  // UNC path like \\server\share\file
  if (afterEq === '' && segment[backslashIndex + 1] === '\\') {
    return true;
  }
  if (/^\\\\/.test(afterEq)) {
    return true;
  }
  // Rooted Windows path like \Windows\System32 (starts with \ and has another \ in the token)
  if (afterEq === '') {
    for (let k = backslashIndex + 1; k < segment.length; k += 1) {
      const c = segment[k]!;
      if (/\s|"|'/.test(c)) {
        break;
      }
      if (c === '\\') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Finds the matching closing `)` for a `$(...)` subshell starting at `contentStartIndex`
 * (immediately after `$(`), respecting nested single quotes, double quotes, backticks,
 * backslash escapes, and nested parentheses. Returns `-1` if unbalanced.
 */
function findMatchingSubshellEnd(text: string, contentStartIndex: number): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;

  for (let j = contentStartIndex; j < text.length; j += 1) {
    const ch = text[j]!;
    const next = text[j + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      j += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '$' && next === '(') {
        const nestedEnd = findMatchingSubshellEnd(text, j + 2);
        if (nestedEnd !== -1) {
          j = nestedEnd;
          continue;
        }
      }
      if (ch === '`') {
        j = findMatchingBacktickEnd(text, j + 1);
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === '`') {
      j = findMatchingBacktickEnd(text, j + 1);
      continue;
    }

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return j;
      }
    }
  }

  return -1;
}

function findMatchingBacktickEnd(text: string, contentStartIndex: number): number {
  for (let j = contentStartIndex; j < text.length; j += 1) {
    const ch = text[j]!;
    if (ch === '\\' && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (ch === '`') {
      return j;
    }
  }
  return text.length - 1;
}

/**
 * Tokenizes a single shell command segment into unquoted/unescaped argument strings.
 */
export function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasCurrent = false;
  let inSingle = false;
  let inDouble = false;
  let preserveWindowsBackslashes = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      hasCurrent = true;
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        const next = segment[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          hasCurrent = true;
          continue;
        }
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      hasCurrent = true;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasCurrent = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasCurrent = true;
      continue;
    }
    if (ch === '\\') {
      const next = segment[i + 1];
      const prev = i > 0 ? segment[i - 1] : undefined;
      if (!preserveWindowsBackslashes && shouldPreserveWindowsBackslashes(segment, i, current)) {
        preserveWindowsBackslashes = true;
      }
      if (
        !preserveWindowsBackslashes &&
        next !== undefined &&
        (isTokenBoundaryEscapable(next, prev) || /[A-Za-z0-9]/.test(next))
      ) {
        current += next;
        i += 1;
        hasCurrent = true;
        continue;
      }
      current += ch;
      hasCurrent = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasCurrent) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
        preserveWindowsBackslashes = false;
      }
      continue;
    }

    current += ch;
    hasCurrent = true;
  }

  if (hasCurrent) {
    tokens.push(current);
  }

  return tokens;
}

function splitTopLevelSegments(rawCommand: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  const pushSegment = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
    current = '';
  };

  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i]!;
    const next = rawCommand[i + 1];

    if (inSingle) {
      current += ch;
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      current += ch + next;
      i += 1;
      continue;
    }

    if (inBacktick) {
      current += ch;
      if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }

    if (ch === '$' && next === '(') {
      const closeIdx = findMatchingSubshellEnd(rawCommand, i + 2);
      if (closeIdx !== -1) {
        current += rawCommand.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }

    if (!inDouble && (ch === '<' || ch === '>') && next === '(') {
      const closeIdx = findMatchingSubshellEnd(rawCommand, i + 2);
      if (closeIdx !== -1) {
        current += rawCommand.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }

    if (ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = true;
      current += ch;
      continue;
    }

    if (ch === '`') {
      inBacktick = true;
      current += ch;
      continue;
    }

    if (!inDouble) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        pushSegment();
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
        pushSegment();
        continue;
      }
      if (ch === '&' && !isRedirectBeforeAmpersand(rawCommand, i) && next !== '>') {
        pushSegment();
        continue;
      }
    }

    current += ch;
  }

  pushSegment();
  return segments;
}

function extractSubshellsFromSegment(segment: string): string[] {
  const extracted: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    const next = segment[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }

    if (ch === '$' && next === '(') {
      const closeIdx = findMatchingSubshellEnd(segment, i + 2);
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          extracted.push(inner);
        }
        i = closeIdx;
      }
      continue;
    }

    if (!inDouble && (ch === '<' || ch === '>') && next === '(') {
      const closeIdx = findMatchingSubshellEnd(segment, i + 2);
      if (closeIdx !== -1) {
        const inner = segment.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          extracted.push(inner);
        }
        i = closeIdx;
      }
      continue;
    }

    if (ch === '`') {
      const closeIdx = findMatchingBacktickEnd(segment, i + 1);
      if (closeIdx < segment.length && segment[closeIdx] === '`') {
        const inner = segment.slice(i + 1, closeIdx).trim();
        if (inner.length > 0) {
          extracted.push(inner);
        }
        i = closeIdx;
      }
    }
  }

  return extracted;
}

/**
 * Splits a raw shell command into chained segments while preserving quotes/escapes
 * and recursively extracting `$(...)` and backtick subshell commands so PolicyGate
 * inspects every embedded invocation.
 */
export function splitShellCommands(rawCommand: string): SplitShellCommandsResult {
  const topSegments = splitTopLevelSegments(rawCommand);
  const allSegments: string[] = [];
  const rawTokensPerSegment: string[][] = [];
  let hasSubshellOrBacktick = false;

  for (const segment of topSegments) {
    // Also unwrap standalone grouped subshells like "(git push)"
    const trimmedGroup =
      segment.startsWith('(') && segment.endsWith(')')
        ? segment.slice(1, -1).trim()
        : null;

    allSegments.push(segment);
    rawTokensPerSegment.push(tokenizeShellSegment(segment));

    if (trimmedGroup && trimmedGroup.length > 0) {
      hasSubshellOrBacktick = true;
      const nestedGroup = splitShellCommands(trimmedGroup);
      allSegments.push(...nestedGroup.segments);
      rawTokensPerSegment.push(...nestedGroup.rawTokensPerSegment);
    }

    const subshells = extractSubshellsFromSegment(segment);
    if (subshells.length > 0) {
      hasSubshellOrBacktick = true;
      for (const sub of subshells) {
        const nested = splitShellCommands(sub);
        allSegments.push(...nested.segments);
        rawTokensPerSegment.push(...nested.rawTokensPerSegment);
      }
    }
  }

  return {
    segments: allSegments,
    hasSubshellOrBacktick,
    rawTokensPerSegment,
  };
}

/** Convenience namespace wrapper around shell command tokenization helpers. */
export class ShellTokenizer {
  splitShellCommands(rawCommand: string): SplitShellCommandsResult {
    return splitShellCommands(rawCommand);
  }

  tokenizeSegment(segment: string): string[] {
    return tokenizeShellSegment(segment);
  }
}
