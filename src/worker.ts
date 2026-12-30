/**
 * Cloudflare Workers entry point for the Hudu MCP Server.
 *
 * Serves the full Hudu MCP server over the Streamable HTTP transport using the
 * SDK's Web Standard transport (Request/Response), which runs natively on
 * Workers. It reuses the same `HuduService` + tool/resource handlers as the
 * stdio / Node HTTP entrypoint via the side-effect-free `createWorkerMcpServer`
 * factory, so there is no second tool implementation to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET. For local development only, MCP_ALLOW_INSECURE_DEV=1
 * permits an empty secret. Placeholders and non-empty secrets under 32 characters are refused.
 *
 * AUTH_MODE selects the Hudu credentials after signature verification:
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-Hudu-Base-URL
 *    - X-Hudu-API-Key
 * 2. Worker secrets / vars (env mode):
 *    - HUDU_BASE_URL
 *    - HUDU_API_KEY
 *
 * `tools/list`, `resources/list` and `initialize` work without Hudu credentials in env mode.
 * Only `tools/call` (and resource reads) require them.
 *
 * The Hudu SDK (`@wyre-technology/node-hudu`) uses the global `fetch` API, so
 * it runs natively on the Workers runtime with `nodejs_compat`.
 */

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { S2S_HEADER, verifyS2sHeader } from './mcp/s2s-verify.js';
import { createWorkerMcpServer } from './mcp/worker-server.js';
import { createWorkerLogger } from './utils/worker-logger.js';
import { McpServerConfig } from './types/mcp.js';
import { LogLevel } from './utils/logger.js';

export interface Env {
  HUDU_BASE_URL?: string;
  HUDU_API_KEY?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
  MCP_SERVER_NAME?: string;
  MCP_SERVER_VERSION?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

// Keep in sync with the Node HTTP entry in mcp/server.ts.
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'replace-with-a-real-secret',
  'your-s2s-secret',
  'your-secret',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'example',
  'replace-me',
  's2s-secret',
]);

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, X-Gateway-S2S, X-Hudu-Base-URL, X-Hudu-API-Key',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function withCors(res: Response, origin: string | null, allowedOrigins?: string): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete('Access-Control-Allow-Origin');
  if (origin && origin !== '*' && allowedOrigins?.split(',').some(entry => entry.trim() === origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }
  const variesByOrigin = headers.get('Vary')?.split(',').some(name => name.trim().toLowerCase() === 'origin');
  if (allowedOrigins && !variesByOrigin) {
    headers.append('Vary', 'Origin');
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  const secret = env.CONDUIT_S2S_SECRET?.trim();
  if (!secret && env.MCP_ALLOW_INSECURE_DEV !== '1') {
    return json({ error: 'CONDUIT_S2S_SECRET is not configured with a real secret.' }, 503);
  }
  if (secret && (secret.length < MIN_S2S_SECRET_LENGTH || KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()))) {
    return json({
      error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.`,
    }, 503);
  }
  if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
    return json({
      error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
    }, 401);
  }

  const authMode = env.AUTH_MODE || 'env';
  if (authMode !== 'env' && authMode !== 'gateway') {
    return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
  }

  let baseUrl: string | undefined;
  let apiKey: string | undefined;

  if (authMode === 'gateway') {
    baseUrl = request.headers.get('x-hudu-base-url') ?? undefined;
    apiKey = request.headers.get('x-hudu-api-key') ?? undefined;
    if (!baseUrl || !apiKey) {
      return json(
        {
          error: 'Missing credentials',
          message:
            'Gateway mode requires X-Hudu-Base-URL and X-Hudu-API-Key headers',
          required: ['X-Hudu-Base-URL', 'X-Hudu-API-Key'],
        },
        401,
      );
    }
  } else {
    // env mode: read credentials from Worker secrets if present.
    // (Absent creds are fine — tools/list still works, tools/call errors.)
    baseUrl = env.HUDU_BASE_URL;
    apiKey = env.HUDU_API_KEY;
  }

  const config: McpServerConfig = {
    name: env.MCP_SERVER_NAME ?? 'hudu-mcp',
    version: env.MCP_SERVER_VERSION ?? '1.0.0',
    hudu: { baseUrl, apiKey },
  };
  const logger = createWorkerLogger((env.LOG_LEVEL as LogLevel) ?? 'info');

  // Fresh server + transport per request (stateless, fully isolated).
  const server = createWorkerMcpServer(config, logger);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);

  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close();
    await server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    let response: Response;
    if (request.method === 'OPTIONS') {
      response = new Response(null, { status: 204 });
    } else if (pathname === '/health' || pathname === '/healthz') {
      response = json({ status: 'ok' });
    } else if (pathname === '/mcp') {
      response = await handleMcp(request, env);
    } else {
      response = json({ error: 'Not found', endpoints: ['/mcp', '/health'] }, 404);
    }
    return withCors(response, request.headers.get('Origin'), env.CORS_ALLOWED_ORIGINS);
  },
};
