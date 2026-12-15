import {
  OllamaDiscoveryResultSchema,
  type OllamaDiscoveryResult,
  type OllamaModelInfo,
} from '@myaioffice/shared';

/** Options controlling local Ollama model discovery against `/api/tags`. */
export interface DiscoverOllamaModelsOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

/**
 * Resolves the root Ollama HTTP base URL (without trailing slashes or `/v1`)
 * so `/api/tags` can be queried even when `OLLAMA_BASE_URL` includes `/v1`.
 */
export function resolveOllamaApiBaseUrl(rawUrl?: string): string {
  const raw = rawUrl ?? process.env.OLLAMA_BASE_URL ?? DEFAULT_OLLAMA_BASE_URL;
  const trimmed = raw.trim() || DEFAULT_OLLAMA_BASE_URL;
  return trimmed.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
}

/**
 * Queries a local Ollama instance's `/api/tags` endpoint and returns installed
 * model metadata without throwing on network, timeout, HTTP, or JSON errors.
 */
export async function discoverOllamaModels(
  options?: DiscoverOllamaModelsOptions,
): Promise<OllamaDiscoveryResult> {
  const apiBase = resolveOllamaApiBaseUrl(options?.baseUrl);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 2500;

  try {
    const response = await fetchImpl(`${apiBase}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return {
        available: false,
        baseUrl: apiBase,
        models: [],
        error: `Ollama HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
      };
    }

    const payload = (await response.json()) as {
      models?: Array<{
        name?: unknown;
        model?: unknown;
        size?: unknown;
        modified_at?: unknown;
        details?: {
          parameter_size?: unknown;
          quantization_level?: unknown;
        };
      }>;
    };

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        available: false,
        baseUrl: apiBase,
        models: [],
        error: 'Invalid JSON payload from Ollama /api/tags',
      };
    }

    const rawModels = Array.isArray(payload.models) ? payload.models : [];
    const models: OllamaModelInfo[] = [];

    for (const entry of rawModels) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }

      const rawName =
        typeof entry.name === 'string' && entry.name.trim().length > 0
          ? entry.name.trim()
          : typeof entry.model === 'string' && entry.model.trim().length > 0
            ? entry.model.trim()
            : '';
      if (!rawName) {
        continue;
      }

      const size =
        typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0
          ? Math.trunc(entry.size)
          : undefined;
      const parameterSize =
        typeof entry.details?.parameter_size === 'string' &&
        entry.details.parameter_size.trim().length > 0
          ? entry.details.parameter_size.trim()
          : undefined;
      const quantizationLevel =
        typeof entry.details?.quantization_level === 'string' &&
        entry.details.quantization_level.trim().length > 0
          ? entry.details.quantization_level.trim()
          : undefined;
      const modifiedAt =
        typeof entry.modified_at === 'string' && entry.modified_at.trim().length > 0
          ? entry.modified_at.trim()
          : undefined;

      models.push({
        name: rawName,
        ...(size !== undefined ? { size } : {}),
        ...(parameterSize !== undefined ? { parameterSize } : {}),
        ...(quantizationLevel !== undefined ? { quantizationLevel } : {}),
        ...(modifiedAt !== undefined ? { modifiedAt } : {}),
      });
    }

    return OllamaDiscoveryResultSchema.parse({
      available: true,
      baseUrl: apiBase,
      models,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      baseUrl: apiBase,
      models: [],
      error: message || 'Failed to connect to Ollama',
    };
  }
}
