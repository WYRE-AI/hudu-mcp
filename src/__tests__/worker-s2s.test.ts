import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as workerServer from '../mcp/worker-server.js';
import worker, { type Env } from '../worker.js';

const secret = 'worker-test-signing-key-for-hudu-mcp';
const configured = { CONDUIT_S2S_SECRET: secret };
const origin = 'https://client.example';
const acao = 'Access-Control-Allow-Origin';

function sign(key = secret, age = 0): string {
  const timestamp = `t=${Math.floor(Date.now() / 1000) - age}`;
  const hmac = createHmac('sha256', key).update(timestamp).digest('hex');
  return `${timestamp},v1=${hmac}`;
}

function post(env: Env, signature?: string): Promise<Response> {
  return worker.fetch(new Request('https://worker.local/mcp', {
    method: 'POST',
    headers: {
      Origin: origin,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(signature && { 'X-Gateway-S2S': signature }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }), env);
}

describe('Worker gateway signing', () => {
  it('refuses an unconfigured request before creating the MCP server', async () => {
    const factory = vi.spyOn(workerServer, 'createWorkerMcpServer');
    try {
      const res = await post({});
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining('CONDUIT_S2S_SECRET') });
      expect(factory).not.toHaveBeenCalled();
    } finally {
      factory.mockRestore();
    }
  });

  it('allows an absent secret for local development only', async () => {
    expect((await post({ MCP_ALLOW_INSECURE_DEV: '1' })).status).toBe(200);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: 'true' })).status).toBe(503);
    expect((await post({ ...configured, MCP_ALLOW_INSECURE_DEV: '1' })).status).toBe(401);
  });

  it('rejects placeholders even in development', async () => {
    const res = await post({ CONDUIT_S2S_SECRET: ' ChangeMe ', MCP_ALLOW_INSECURE_DEV: '1' });
    expect(res.status).toBe(503);
  });

  it.each([undefined, '1'])('rejects a 31-character secret with dev flag %s', async (MCP_ALLOW_INSECURE_DEV) => {
    const key = 'x'.repeat(31);
    const res = await post({ CONDUIT_S2S_SECRET: key, MCP_ALLOW_INSECURE_DEV }, sign(key));
    expect(res.status).toBe(503);
  });

  it('accepts a valid signature with a 32-character secret', async () => {
    const key = 'x'.repeat(32);
    expect((await post({ CONDUIT_S2S_SECRET: key }, sign(key))).status).toBe(200);
  });

  it('rejects an unknown mode only after verifying S2S', async () => {
    const env = { AUTH_MODE: 'gatway' };
    expect((await post(env)).status).toBe(503);
    expect((await post({ ...configured, ...env })).status).toBe(401);
    const res = await post({ ...configured, ...env }, sign());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' });
  });

  it.each([undefined, '', 'env', 'gateway'])('checks signatures before credentials in mode %s', async (AUTH_MODE) => {
    for (const signature of [undefined, sign('wrong-' + secret), sign(secret, 600)]) {
      const res = await post({ ...configured, AUTH_MODE }, signature);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
      });
    }
  });

  it.each([undefined, '', 'env'])('serves a signed request after trimming the secret in mode %s', async (AUTH_MODE) => {
    const res = await post({ CONDUIT_S2S_SECRET: `  ${secret}  `, AUTH_MODE }, sign());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: { tools: expect.any(Array) } });
  });
});

describe('Worker CORS', () => {
  it('varies by Origin even when the request omits Origin', async () => {
    const res = await worker.fetch(new Request('https://worker.local/health'), { CORS_ALLOWED_ORIGINS: origin });
    expect(res.headers.get(acao)).toBeNull();
    expect(res.headers.get('Vary')).toBe('Origin');
  });

  it.each([
    [undefined, null],
    ['*', null],
    ['https://client.example.org', null],
    ['https://other.example, https://client.example ', origin],
  ] as const)(
    'applies the exact origin list %s to every route',
    async (CORS_ALLOWED_ORIGINS, expected) => {
      const env = { ...configured, CORS_ALLOWED_ORIGINS };
      const fetchPath = (path: string, method = 'GET') => worker.fetch(
        new Request(`https://worker.local${path}`, { method, headers: { Origin: origin } }),
        env,
      );
      const responses = await Promise.all([
        fetchPath('/health'), fetchPath('/healthz'), fetchPath('/mcp', 'OPTIONS'),
        post(env, sign()), post(env), fetchPath('/unknown'),
      ]);
      expect(responses.map(res => res.status)).toEqual([200, 200, 204, 200, 401, 404]);
      for (const res of responses) {
        expect(res.headers.get(acao)).toBe(expected);
        if (CORS_ALLOWED_ORIGINS) {
          const vary = res.headers.get('Vary')?.toLowerCase().split(',').map(name => name.trim());
          expect(vary?.filter(name => name === 'origin')).toHaveLength(1);
        }
      }
    },
  );
});
