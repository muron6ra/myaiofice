import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from '@myaioffice/shared';
import * as core from '@myaioffice/core';

describe('daemon dependency smoke', () => {
  it('loads fastify, plugins, shared, and core packages', async () => {
    const app = Fastify();
    await app.register(cors, { origin: true });
    await app.register(websocket);
    app.get('/api/health', async () => ({ status: 'ok' }));

    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(DEFAULT_CIRCUIT_BREAKER_CONFIG.mode).toBe('enabled');
    expect(typeof core.OfficeDatabase).toBe('function');
    expect(typeof core.createRepositories).toBe('function');
    expect(typeof core.OfficeOrchestrator).toBe('function');

    await app.close();
  });
});
