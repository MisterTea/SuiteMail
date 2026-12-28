import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { removeDiscoveryRecord, writeDiscoveryRecord } from './discovery.js';
import { McpHttpServer } from './server.js';

const SETTINGS_FILENAME = 'mcp-settings.json';
const LIST_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 310_000;

function generateToken() {
  return randomBytes(32).toString('hex');
}

export function mcpSettingsPath(dataDir) {
  return join(dataDir, SETTINGS_FILENAME);
}

async function readSettings(dataDir) {
  try {
    const raw = await readFile(mcpSettingsPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeSettings(dataDir, data) {
  await mkdir(dataDir, { recursive: true });
  const target = mcpSettingsPath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    await chmod(tmp, 0o600);
  } catch {
    // No-op on Windows.
  }
  await rename(tmp, target);
}

export async function initSuiteMailMcp(deps) {
  let saved = await readSettings(deps.dataDir);
  let token =
    typeof saved.token === 'string' && saved.token.length >= 32
      ? saved.token
      : generateToken();
  let enabled = Boolean(saved.enabled);
  const preferredPort =
    typeof saved.port === 'number' && Number.isInteger(saved.port) && saved.port >= 0
      ? saved.port
      : 0;
  let lastError;

  if (enabled && token !== saved.token) {
    saved = { ...saved, enabled, token };
    await writeSettings(deps.dataDir, saved).catch(() => {});
  }

  const pending = new Map();

  const callRenderer = (method, params, timeoutMs = LIST_TIMEOUT_MS) => {
    const win = deps.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      return Promise.reject(new Error('SuiteMail window is not ready yet.'));
    }
    const id = randomUUID();
    const request = params ? { id, method, params } : { id, method };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for SuiteMail renderer (${method}).`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      win.webContents.send('mcp:renderer-request', request);
    });
  };

  const server = new McpHttpServer(
    {
      serverName: 'suitemail',
      serverVersion: deps.appVersion,
      resourceUri: 'suitemail://state',
      resourceName: 'SuiteMail Current State',
      listTools: () => callRenderer('list_tools', undefined, LIST_TIMEOUT_MS),
      callTool: (name, args) =>
        callRenderer('call_tool', { name, arguments: args }, CALL_TIMEOUT_MS),
      readState: () => callRenderer('read_state', undefined, LIST_TIMEOUT_MS),
      onSessionsChanged: () => publishStatus(),
    },
    token,
  );

  const getStatus = () => ({
    enabled,
    running: server.isRunning,
    url: server.currentUrl,
    port: server.currentPort,
    token,
    cliPath: deps.cliPath,
    connectedSessions: server.sessionCount,
    ...(lastError ? { error: lastError } : {}),
  });

  const publishStatus = () => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('mcp:status-changed', getStatus());
    }
  };

  const startServer = async () => {
    lastError = undefined;
    try {
      const { port, url } = await server.start(preferredPort);
      await writeDiscoveryRecord(deps.dataDir, {
        pid: process.pid,
        port,
        url,
        token,
        startedAt: new Date().toISOString(),
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    publishStatus();
  };

  const stopServer = async () => {
    lastError = undefined;
    await server.stop();
    await removeDiscoveryRecord(deps.dataDir);
    publishStatus();
  };

  deps.rendererSecurity.handle('mcp:status', () => getStatus());

  deps.rendererSecurity.handle('mcp:set-enabled', async (_event, nextEnabled) => {
    enabled = Boolean(nextEnabled);
    saved = { ...saved, enabled, token };
    await writeSettings(deps.dataDir, saved);
    if (enabled) await startServer();
    else await stopServer();
    return getStatus();
  });

  deps.rendererSecurity.handle('mcp:rotate-token', async () => {
    token = generateToken();
    saved = { ...saved, enabled, token };
    await writeSettings(deps.dataDir, saved);
    server.setToken(token);
    if (server.isRunning && server.currentPort !== null && server.currentUrl) {
      await writeDiscoveryRecord(deps.dataDir, {
        pid: process.pid,
        port: server.currentPort,
        url: server.currentUrl,
        token,
        startedAt: new Date().toISOString(),
      });
    }
    publishStatus();
    return getStatus();
  });

  deps.ipcMain.on('mcp:tools-changed', (event) => {
    const win = deps.getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    if (server.isRunning) server.broadcastToolsChanged();
  });

  deps.ipcMain.on('mcp:renderer-response', (event, response) => {
    const win = deps.getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    if (!response || typeof response.id !== 'string') return;
    const entry = pending.get(response.id);
    if (!entry) return;
    pending.delete(response.id);
    clearTimeout(entry.timer);
    if (response.ok) entry.resolve(response.result);
    else entry.reject(new Error(response.error || 'Renderer MCP error.'));
  });

  if (enabled) {
    await startServer();
  }

  return {
    broadcastToolsChanged() {
      if (server.isRunning) server.broadcastToolsChanged();
    },
    async shutdown() {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('SuiteMail is shutting down.'));
        pending.delete(id);
      }
      await server.stop();
      await removeDiscoveryRecord(deps.dataDir);
    },
  };
}
