import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server';
import {
  localhostHostValidation,
  localhostOriginValidation,
  NodeStreamableHTTPServerTransport,
} from '@modelcontextprotocol/node';

function constantTimeTokenEquals(actual, expected) {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export class McpHttpServer {
  constructor(adapter, token) {
    this.adapter = adapter;
    this.token = token;
    this.httpServer = null;
    this.port = null;
    this.sessions = new Map();
    this.toolQueue = Promise.resolve();
    this.validateHost = localhostHostValidation();
    this.validateOrigin = localhostOriginValidation();
  }

  get isRunning() {
    return this.httpServer !== null && this.port !== null;
  }

  get currentPort() {
    return this.port;
  }

  get currentUrl() {
    return this.port !== null ? `http://127.0.0.1:${this.port}/mcp` : null;
  }

  get sessionCount() {
    return this.sessions.size;
  }

  setToken(nextToken) {
    this.token = nextToken;
    void this.closeAllSessions();
  }

  async start(preferredPort = 0) {
    if (this.httpServer && this.port !== null) {
      return { port: this.port, url: this.currentUrl };
    }
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal MCP server error.',
            },
          });
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(preferredPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    this.httpServer = server;
    this.port = addr.port;
    return { port: this.port, url: this.currentUrl };
  }

  async stop() {
    await this.closeAllSessions();
    const server = this.httpServer;
    this.httpServer = null;
    this.port = null;
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  broadcastToolsChanged() {
    for (const entry of this.sessions.values()) {
      void entry.server.sendToolListChanged().catch(() => {});
    }
  }

  async closeAllSessions() {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    if (entries.length > 0) this.adapter.onSessionsChanged?.(0);
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.transport.close().catch(() => {});
        await entry.server.close().catch(() => {});
      }),
    );
  }

  enqueueToolCall(fn) {
    const run = this.toolQueue.then(fn, fn);
    this.toolQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  isAuthorized(req) {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return false;
    const provided = header.slice('Bearer '.length).trim();
    if (!provided) return false;
    return constantTimeTokenEquals(provided, this.token);
  }

  createMcpServer() {
    const server = new Server(
      {
        name: this.adapter.serverName,
        version: this.adapter.serverVersion,
      },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: {},
        },
      },
    );

    server.setRequestHandler('tools/list', async () => ({
      tools: await this.adapter.listTools(),
    }));

    server.setRequestHandler('tools/call', async (req) => {
      const name = req.params.name;
      const args = req.params.arguments ?? {};
      const res = await this.enqueueToolCall(() => this.adapter.callTool(name, args));
      return { content: res.content, ...(res.isError ? { isError: true } : {}) };
    });

    server.setRequestHandler('resources/list', async () => ({
      resources: [
        {
          uri: this.adapter.resourceUri,
          name: this.adapter.resourceName,
          description: 'Current active SuiteMail account and mailbox summary.',
          mimeType: 'text/plain',
        },
      ],
    }));

    server.setRequestHandler('resources/read', async (req) => {
      if (req.params.uri !== this.adapter.resourceUri) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unknown resource URI: ${req.params.uri}`,
        );
      }
      const text = await this.adapter.readState();
      return {
        contents: [
          {
            uri: this.adapter.resourceUri,
            mimeType: 'text/plain',
            text,
          },
        ],
      };
    });

    return server;
  }

  async handleHttp(req, res) {
    if (!this.validateHost(req, res)) return;
    if (!this.validateOrigin(req, res)) return;
    if (!this.isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized.' });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        server: this.adapter.serverName,
        version: this.adapter.serverVersion,
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not found.' });
      return;
    }

    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';

    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (!existing) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unknown or expired MCP session.' },
        });
        return;
      }
      await existing.transport.handleRequest(req, res);
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 400, { error: 'Missing Mcp-Session-Id.' });
      return;
    }

    const server = this.createMcpServer();
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sid) => {
        this.sessions.set(sid, { server, transport });
        this.adapter.onSessionsChanged?.(this.sessions.size);
      },
      onsessionclosed: (sid) => {
        if (this.sessions.delete(sid)) {
          this.adapter.onSessionsChanged?.(this.sessions.size);
        }
        void server.close().catch(() => {});
      },
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid && this.sessions.delete(sid)) {
        this.adapter.onSessionsChanged?.(this.sessions.size);
      }
    };

    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
}
