import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, posix, relative } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectRepo } from '../db/index.js';

const execFileAsync = promisify(execFile);

/** Options controlling compact Markdown digest generation. */
export interface ProjectDigestBuilderOptions {
  maxTokens?: number;
  maxFilesToList?: number;
  maxSourceFilesToScan?: number;
}

const IGNORED_PATH_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.ai-office',
  'coverage',
  '.turbo',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.svg',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.mp3',
  '.mp4',
  '.wav',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs']);

function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function hasIgnoredSegment(relPath: string): boolean {
  const parts = normalizePosix(relPath).split('/');
  return parts.some((part) => IGNORED_PATH_SEGMENTS.has(part));
}

function isBinaryOrLock(relPath: string): boolean {
  const normalized = normalizePosix(relPath).toLowerCase();
  if (
    normalized.endsWith('package-lock.json') ||
    normalized.endsWith('pnpm-lock.yaml') ||
    normalized.endsWith('yarn.lock')
  ) {
    return true;
  }
  return BINARY_EXTENSIONS.has(extname(normalized));
}

function priorityScore(relPath: string): number {
  const lower = relPath.toLowerCase();
  if (/(^|\/)(index|main|app|server)\.(ts|tsx|js|py|go|rs)$/.test(lower)) return 0;
  if (lower.includes('/src/')) return 1;
  if (!lower.includes('/test/') && !lower.includes('.test.') && !lower.includes('.spec.')) return 2;
  return 3;
}

function extractSymbolsFromSource(content: string, ext: string): string[] {
  const symbols: string[] = [];
  const lines = content.split(/\r?\n/);
  const maxSymbolsPerFile = 8;

  for (const rawLine of lines) {
    if (symbols.length >= maxSymbolsPerFile) break;
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('#')) continue;

    let matched = false;
    if (ext === '.py') {
      matched = /^(?:async\s+def|def|class)\s+[A-Za-z_][A-Za-z0-9_]*/.test(line);
    } else if (ext === '.go') {
      matched = /^(?:func\s+(?:\([^)]+\)\s*)?[A-Z]|type\s+[A-Z][A-Za-z0-9_]*\s+(?:struct|interface))/.test(
        line,
      );
    } else if (ext === '.rs') {
      matched = /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_][A-Za-z0-9_]*/.test(
        line,
      );
    } else {
      matched =
        /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const)\s+[A-Za-z_$][A-Za-z0-9_$]*/.test(
          line,
        );
    }

    if (matched) {
      const compact = line.replace(/\s*\{.*$/, '').replace(/\s+/g, ' ').slice(0, 110);
      symbols.push(compact);
    }
  }

  return symbols;
}

function trimToTokenBudget(markdown: string, maxTokens: number): string {
  const maxChars = Math.max(120, maxTokens * 4);
  if (markdown.length <= maxChars) {
    return markdown;
  }

  const suffix = '\n... (digest truncated to token budget)';
  const sliceLimit = Math.max(0, maxChars - suffix.length);
  const sliced = markdown.slice(0, sliceLimit);
  const lastNewline = sliced.lastIndexOf('\n');
  const cleanCut = lastNewline > sliceLimit * 0.5 ? sliced.slice(0, lastNewline) : sliced;
  return `${cleanCut}${suffix}`;
}

/**
 * Builds and caches a compact deterministic Markdown architectural summary (`project_digest`)
 * keyed by `git rev-parse HEAD` SHA so Layer 1 prompt prefixes stay stable across turns.
 */
export class ProjectDigestBuilder {
  private readonly maxTokens: number;
  private readonly maxFilesToList: number;
  private readonly maxSourceFilesToScan: number;

  constructor(
    private readonly projectRepo: ProjectRepo,
    options: ProjectDigestBuilderOptions = {},
  ) {
    this.maxTokens = options.maxTokens ?? 1500;
    this.maxFilesToList = options.maxFilesToList ?? 120;
    this.maxSourceFilesToScan = options.maxSourceFilesToScan ?? 25;
  }

  async getHeadCommitSha(rootPath: string): Promise<string | null> {
    if (!existsSync(rootPath)) {
      return null;
    }
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: rootPath,
        timeout: 5000,
      });
      const sha = stdout.trim();
      return sha.length > 0 ? sha : null;
    } catch {
      return null;
    }
  }

  async ensureDigest(projectId: string, opts?: { force?: boolean }): Promise<string> {
    const project = this.projectRepo.getById(projectId);
    if (!project) {
      throw new Error(`Project "${projectId}" not found`);
    }

    const currentSha = await this.getHeadCommitSha(project.rootPath);
    if (
      !opts?.force &&
      project.digestCommitSha === currentSha &&
      project.projectDigest.trim().length > 0
    ) {
      return project.projectDigest;
    }

    const files = await this.collectProjectFiles(project.rootPath);
    const manifests = await this.readManifestSummaries(project.rootPath, files);
    const symbolSummaries = await this.extractTopSymbols(project.rootPath, files);

    const sections: string[] = [
      `# Project Digest: ${project.name}`,
      `Root: ${project.rootPath}`,
      `Commit: ${currentSha ?? 'untracked'}`,
    ];

    if (manifests.length > 0) {
      sections.push('', '## Manifests & Scripts', ...manifests);
    }

    sections.push('', '## Files');
    if (files.length === 0) {
      sections.push('- (empty workspace)');
    } else {
      const shown = files.slice(0, this.maxFilesToList);
      for (const file of shown) {
        sections.push(`- ${file}`);
      }
      if (files.length > shown.length) {
        sections.push(`- ... (+${files.length - shown.length} more files)`);
      }
    }

    if (symbolSummaries.length > 0) {
      sections.push('', '## Key Exports & Symbols', ...symbolSummaries);
    }

    const digest = trimToTokenBudget(sections.join('\n'), this.maxTokens);
    this.projectRepo.updateDigest(projectId, digest, currentSha);
    return digest;
  }

  private async collectProjectFiles(rootPath: string): Promise<string[]> {
    if (!existsSync(rootPath)) {
      return [];
    }

    try {
      const { stdout } = await execFileAsync('git', ['ls-files'], {
        cwd: rootPath,
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const tracked = stdout
        .split(/\r?\n/)
        .map((line) => normalizePosix(line.trim()))
        .filter((line) => line.length > 0 && !hasIgnoredSegment(line) && !isBinaryOrLock(line));

      if (tracked.length > 0) {
        return tracked.sort((a, b) => a.localeCompare(b));
      }
    } catch {
      // Fall back to bounded filesystem walk for non-git or empty directories.
    }

    const collected: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || collected.length >= 300) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (collected.length >= 300) break;
        if (IGNORED_PATH_SEGMENTS.has(entry.name)) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const rel = normalizePosix(relative(rootPath, fullPath));
          if (!isBinaryOrLock(rel)) {
            collected.push(rel);
          }
        }
      }
    };

    await walk(rootPath, 0);
    return collected;
  }

  private async readManifestSummaries(rootPath: string, files: string[]): Promise<string[]> {
    const packageFiles = files
      .filter((f) => posix.basename(f) === 'package.json')
      .slice(0, 6);
    if (packageFiles.length === 0 && existsSync(join(rootPath, 'package.json'))) {
      packageFiles.push('package.json');
    }

    const lines: string[] = [];
    for (const rel of packageFiles) {
      try {
        const raw = await readFile(join(rootPath, rel), 'utf8');
        const pkg = JSON.parse(raw) as {
          name?: unknown;
          scripts?: Record<string, unknown>;
          dependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
        };
        const name = typeof pkg.name === 'string' ? pkg.name : rel;
        const scripts = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 8) : [];
        const deps = Object.keys({
          ...(pkg.dependencies ?? {}),
          ...(pkg.devDependencies ?? {}),
        }).slice(0, 12);

        const parts = [`- **${rel}** (\`${name}\`)`];
        if (scripts.length > 0) parts.push(`scripts: [${scripts.join(', ')}]`);
        if (deps.length > 0) parts.push(`deps: [${deps.join(', ')}]`);
        lines.push(parts.join(' | '));
      } catch {
        // Ignore malformed package.json
      }
    }
    return lines;
  }

  private async extractTopSymbols(rootPath: string, files: string[]): Promise<string[]> {
    const sourceCandidates = files
      .filter((f) => SOURCE_EXTENSIONS.has(extname(f).toLowerCase()))
      .sort((a, b) => {
        const scoreDiff = priorityScore(a) - priorityScore(b);
        return scoreDiff !== 0 ? scoreDiff : a.localeCompare(b);
      })
      .slice(0, this.maxSourceFilesToScan);

    const output: string[] = [];
    for (const rel of sourceCandidates) {
      const fullPath = join(rootPath, rel);
      try {
        const fileStat = await stat(fullPath);
        if (fileStat.size > 100 * 1024) continue;
        const content = await readFile(fullPath, 'utf8');
        const symbols = extractSymbolsFromSource(content, extname(rel).toLowerCase());
        if (symbols.length > 0) {
          output.push(`- **${rel}**: ${symbols.join(' ; ')}`);
        }
      } catch {
        // Skip unreadable files
      }
    }

    return output;
  }
}
