import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMcpCliInvocation } from './cli.js';
import {
  readDiscoveryRecord,
  removeDiscoveryRecord,
  removeDiscoveryRecordSync,
  writeDiscoveryRecord,
} from './discovery.js';
import { initSuiteMailMcp, mcpSettingsPath } from './ipc.js';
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

test('removeDiscoveryRecordSync enforces PID guard and removes matching record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suitemail-mcp-sync-'));
  try {
    const record = {
      pid: 42424,
      port: 41235,
      url: 'http://127.0.0.1:41235/mcp',
      token: 'c'.repeat(64),
      startedAt: new Date().toISOString(),
    };
    await writeDiscoveryRecord(dir, record);

    removeDiscoveryRecordSync(dir, 99999);
    assert.deepEqual(await readDiscoveryRecord(dir), record);

    removeDiscoveryRecordSync(dir, 42424);
    assert.equal(await readDiscoveryRecord(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseMcpCliInvocation handles packaged, dev, and flag arguments', () => {
  assert.deepEqual(
    parseMcpCliInvocation(['/Applications/SuiteMail.app/Contents/MacOS/SuiteMail', 'mcp'], true),
    { isMcpCli: true, launchArgs: [] },
  );
  assert.deepEqual(
    parseMcpCliInvocation(['/opt/SuiteMail/suitemail', '--no-sandbox', 'mcp'], true),
    { isMcpCli: true, launchArgs: ['--no-sandbox'] },
  );
  assert.deepEqual(
    parseMcpCliInvocation(['/Applications/SuiteMail.app/Contents/MacOS/SuiteMail'], true),
    { isMcpCli: false, launchArgs: [] },
  );
  assert.deepEqual(
    parseMcpCliInvocation(['/path/to/Electron', '.', 'mcp'], false),
    { isMcpCli: true, launchArgs: ['.'] },
  );
  assert.deepEqual(
    parseMcpCliInvocation(['/path/to/Electron', '--no-sandbox', 'electron/main.js', 'mcp'], false),
    { isMcpCli: true, launchArgs: ['--no-sandbox', 'electron/main.js'] },
  );
  assert.deepEqual(
    parseMcpCliInvocation(['/path/to/Electron', '.'], false),
    { isMcpCli: false, launchArgs: ['.'] },
  );
});

function createFakeIpcHarness() {
  const ipcMain = new EventEmitter();
  const handlers = new Map();
  const rendererSecurity = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const webContents = new EventEmitter();
  webContents.isDestroyed = () => false;
  const sent = [];
  webContents.send = (channel, payload) => {
    sent.push({ channel, payload });
  };
  const mainWindow = {
    isDestroyed: () => false,
    webContents,
  };
  return { ipcMain, handlers, rendererSecurity, mainWindow, webContents, sent };
}

test('initSuiteMailMcp launches MCP server automatically on startup and waits for renderer readiness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suitemail-mcp-ipc-'));
  const harness = createFakeIpcHarness();
  const controller = initSuiteMailMcp({
    ipcMain: harness.ipcMain,
    rendererSecurity: harness.rendererSecurity,
    getMainWindow: () => harness.mainWindow,
    showMainWindow: () => {},
    dataDir: dir,
    appVersion: '0.1.33',
    cliPath: '/Applications/SuiteMail.app/Contents/MacOS/SuiteMail',
    cliArgs: ['mcp'],
  });

  try {
    // Handlers must be registered synchronously before startup async I/O completes.
    assert.ok(harness.handlers.has('mcp:status'));
    const status = await harness.handlers.get('mcp:status')();
    assert.equal(status.enabled, true);
    assert.equal(status.running, true);
    assert.ok(status.port > 0);
    assert.equal(status.url, `http://127.0.0.1:${status.port}/mcp`);
    assert.deepEqual(status.cliArgs, ['mcp']);

    const saved = JSON.parse(await readFile(mcpSettingsPath(dir), 'utf8'));
    assert.equal(saved.enabled, true);
    assert.equal(saved.token, status.token);

    const discovery = await readDiscoveryRecord(dir);
    assert.equal(discovery?.port, status.port);
    assert.equal(discovery?.token, status.token);

    const auth = {
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${status.token}`,
      'Content-Type': 'application/json',
    };
    const health = await httpCall(status.port, 'GET', '/health', auth);
    assert.equal(health.status, 200);

    // Initialize an MCP session and send tools/list BEFORE renderer announces readiness.
    const init = await httpCall(
      status.port,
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
          clientInfo: { name: 'startup-test', version: '1.0.0' },
        },
      }),
    );
    assert.equal(init.status, 200);
    const sessionId = String(init.headers['mcp-session-id']);

    // Intercept renderer requests once renderer signals ready.
    const originalSend = harness.webContents.send;
    harness.webContents.send = (channel, payload) => {
      originalSend(channel, payload);
      if (channel === 'mcp:renderer-request' && payload.method === 'list_tools') {
        harness.ipcMain.emit('mcp:renderer-response', { sender: harness.webContents }, {
          id: payload.id,
          ok: true,
          result: [
            {
              name: 'get_mail_state',
              description: 'State',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        });
      }
    };

    const listPromise = httpCall(
      status.port,
      'POST',
      '/mcp',
      { ...auth, 'Mcp-Session-Id': sessionId },
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    );

    // Give HTTP handler a tick, confirm it did not drop the request before renderer ready.
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      harness.sent.filter((m) => m.channel === 'mcp:renderer-request').length,
      0,
    );

    // Renderer finishes mounting MCP bridge and notifies main.
    harness.ipcMain.emit('mcp:renderer-ready', { sender: harness.webContents });

    const listRes = await listPromise;
    assert.equal(listRes.status, 200);
    assert.equal(JSON.parse(listRes.body).result.tools[0].name, 'get_mail_state');
  } finally {
    await controller.shutdown();
    assert.equal(await readDiscoveryRecord(dir), null);
    await rm(dir, { recursive: true, force: true });
  }
});

test('initSuiteMailMcp respects explicit enabled: false setting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suitemail-mcp-disabled-'));
  const harness = createFakeIpcHarness();
  await writeFile(
    mcpSettingsPath(dir),
    JSON.stringify({ enabled: false, token: 'd'.repeat(64) }),
    'utf8',
  );

  const controller = initSuiteMailMcp({
    ipcMain: harness.ipcMain,
    rendererSecurity: harness.rendererSecurity,
    getMainWindow: () => harness.mainWindow,
    showMainWindow: () => {},
    dataDir: dir,
    appVersion: '0.1.33',
    cliPath: '/Applications/SuiteMail.app/Contents/MacOS/SuiteMail',
    cliArgs: ['mcp'],
  });

  try {
    const status = await harness.handlers.get('mcp:status')();
    assert.equal(status.enabled, false);
    assert.equal(status.running, false);
    assert.equal(await readDiscoveryRecord(dir), null);
  } finally {
    await controller.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
