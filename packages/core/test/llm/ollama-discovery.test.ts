import { afterEach, describe, expect, it, vi } from 'vitest';
import { OllamaDiscoveryResultSchema } from '@myaioffice/shared';
import { discoverOllamaModels, resolveOllamaApiBaseUrl } from '../../src/llm/index.js';

describe('Ollama model discovery', () => {
  const originalOllamaBaseUrl = process.env.OLLAMA_BASE_URL;

  afterEach(() => {
    if (originalOllamaBaseUrl === undefined) {
      delete process.env.OLLAMA_BASE_URL;
    } else {
      process.env.OLLAMA_BASE_URL = originalOllamaBaseUrl;
    }
  });

  it('resolveOllamaApiBaseUrl strips trailing slashes and /v1 (case-insensitive)', () => {
    delete process.env.OLLAMA_BASE_URL;
    expect(resolveOllamaApiBaseUrl()).toBe('http://127.0.0.1:11434');

    process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';
    expect(resolveOllamaApiBaseUrl()).toBe('http://127.0.0.1:11434');

    expect(resolveOllamaApiBaseUrl('http://localhost:11434/V1/')).toBe('http://localhost:11434');
    expect(resolveOllamaApiBaseUrl('http://10.0.0.5:11434///')).toBe('http://10.0.0.5:11434');
    expect(resolveOllamaApiBaseUrl('  http://10.0.0.5:11434/v1///  ')).toBe('http://10.0.0.5:11434');
  });

  it('discoverOllamaModels parses /api/tags models and strips /v1 from baseUrl', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe('http://127.0.0.1:11434/api/tags');
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'qwen2.5-coder:7b',
              size: 4683075271,
              modified_at: '2026-01-10T12:00:00Z',
              details: {
                parameter_size: '7.6B',
                quantization_level: 'Q4_K_M',
              },
            },
            {
              model: 'llama3.2:latest',
            },
            {
              name: '   ',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await discoverOllamaModels({
      baseUrl: 'http://127.0.0.1:11434/v1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(OllamaDiscoveryResultSchema.parse(result)).toEqual({
      available: true,
      baseUrl: 'http://127.0.0.1:11434',
      models: [
        {
          name: 'qwen2.5-coder:7b',
          size: 4683075271,
          parameterSize: '7.6B',
          quantizationLevel: 'Q4_K_M',
          modifiedAt: '2026-01-10T12:00:00Z',
        },
        {
          name: 'llama3.2:latest',
        },
      ],
    });
    expect('parameterSize' in result.models[1]!).toBe(false);
    expect('size' in result.models[1]!).toBe(false);
  });

  it('discoverOllamaModels returns available:false cleanly on network, HTTP, or JSON failures', async () => {
    const networkFailure = await discoverOllamaModels({
      baseUrl: 'http://127.0.0.1:11434/v1',
      fetchImpl: (async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      }) as unknown as typeof fetch,
    });
    expect(OllamaDiscoveryResultSchema.parse(networkFailure)).toEqual({
      available: false,
      baseUrl: 'http://127.0.0.1:11434',
      models: [],
      error: 'connect ECONNREFUSED 127.0.0.1:11434',
    });

    const httpFailure = await discoverOllamaModels({
      baseUrl: 'http://127.0.0.1:11434',
      fetchImpl: (async () =>
        new Response('Service Unavailable', {
          status: 503,
          statusText: 'Service Unavailable',
        })) as unknown as typeof fetch,
    });
    expect(httpFailure.available).toBe(false);
    expect(httpFailure.models).toEqual([]);
    expect(httpFailure.error).toContain('503');

    const jsonFailure = await discoverOllamaModels({
      baseUrl: 'http://127.0.0.1:11434',
      fetchImpl: (async () =>
        new Response('not-json', {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(jsonFailure.available).toBe(false);
    expect(jsonFailure.models).toEqual([]);
    expect(typeof jsonFailure.error).toBe('string');
  });
});
