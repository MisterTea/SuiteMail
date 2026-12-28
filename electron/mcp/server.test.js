import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  readDiscoveryRecord,
  removeDiscoveryRecord,
  writeDiscoveryRecord,
} from './discovery.js';
import { McpHttpServer } from './server.js';

function httpCall(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('writes, reads, and PID-guards SuiteMail mcp-server.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suitemail-mcp-'));
  try {
    const record = {
      pid: 24680,
      port: 41234,
      url: 'http://127.0.0.1:41234/mcp',
      token: 'b'.repeat(64),
      startedAt: new Date().toISOString(),
    };
    await writeDiscoveryRecord(dir, record);
    assert.deepEqual(await readDiscoveryRecord(dir), record);

    await removeDiscoveryRecord(dir, 11111);
    assert.deepEqual(await readDiscoveryRecord(dir), record);

    await removeDiscoveryRecord(dir, 24680);
    assert.equal(await readDiscoveryRecord(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SuiteMail McpHttpServer handles auth, origin guard, initialize, tools, and resources', async () => {
  const token = 'suitemail-secret-token-0123456789abcdef0123456789';
  const sessionCounts = [];
  const server = new McpHttpServer(
    {
      serverName: 'suitemail',
      serverVersion: '1.0.0',
      resourceUri: 'suitemail://state',
      resourceName: 'SuiteMail State',
      listTools: async () => [
        {
          name: 'search_emails',
          description: 'Search emails',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
      ],
      callTool: async (name, args) => ({
        content: [{ type: 'text', text: `${name}:${args.query}` }],
      }),
      readState: async () => 'Active account: alice@example.com',
      onSessionsChanged: (count) => sessionCounts.push(count),
    },
    token,
  );

  try {
    const { port } = await server.start(0);
    const auth = {
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    assert.equal((await httpCall(port, 'GET', '/health', {})).status, 401);
    assert.equal(
      (await httpCall(port, 'GET', '/health', { ...auth, Origin: 'https://evil.example' })).status,
      403,
    );

    const init = await httpCall(
      port,
      'POST',
      '/mcp',
      auth,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    );
    assert.equal(init.status, 200);
    const sessionId = String(init.headers['mcp-session-id']);
    assert.ok(sessionId);
    assert.equal(sessionCounts.at(-1), 1);

    const listRes = await httpCall(
      port,
      'POST',
      '/mcp',
      { ...auth, 'Mcp-Session-Id': sessionId },
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    );
    assert.equal(JSON.parse(listRes.body).result.tools[0].name, 'search_emails');

    const callRes = await httpCall(
      port,
      'POST',
      '/mcp',
      { ...auth, 'Mcp-Session-Id': sessionId },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_emails', arguments: { query: 'invoice' } },
      }),
    );
    assert.equal(JSON.parse(callRes.body).result.content[0].text, 'search_emails:invoice');

    const readRes = await httpCall(
      port,
      'POST',
      '/mcp',
      { ...auth, 'Mcp-Session-Id': sessionId },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'suitemail://state' },
      }),
    );
    assert.equal(JSON.parse(readRes.body).result.contents[0].text, 'Active account: alice@example.com');
  } finally {
    await server.stop();
  }
});
