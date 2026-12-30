import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  removeDiscoveryRecord,
  removeDiscoveryRecordSync,
  writeDiscoveryRecord,
} from './discovery.js';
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

export function initSuiteMailMcp(deps) {
  let saved = {};
  let token = generateToken();
  let enabled = true;
  let preferredPort = 0;
  let lastError;
  let shuttingDown = false;
  let rendererReady = false;
  let readyWebContents = null;
  const readyWaiters = new Set();

  const resolveReadyWaiters = () => {
    for (const waiter of [...readyWaiters]) {
      readyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };

  const rejectReadyWaiters = (err) => {
    for (const waiter of [...readyWaiters]) {
      readyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  };

  const markRendererNotReady = () => {
    rendererReady = false;
    readyWebContents = null;
  };

  const markRendererReady = (webContents) => {
    if (readyWebContents !== webContents && typeof webContents?.on === 'function') {
      const resetOnNav = (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame !== false && !isInPlace && readyWebContents === webContents) {
          markRendererNotReady();
        }
      };
      const resetOnGone = () => {
        if (readyWebContents === webContents) markRendererNotReady();
      };
      webContents.on('did-start-navigation', resetOnNav);
      webContents.once('render-process-gone', resetOnGone);
      webContents.once('destroyed', resetOnGone);
    }
    rendererReady = true;
    readyWebContents = webContents;
    resolveReadyWaiters();
  };

  const waitForRendererReady = (timeoutMs) => {
    if (shuttingDown) {
      return Promise.reject(new Error('SuiteMail is shutting down.'));
    }
    const win = deps.getMainWindow();
    if (
      rendererReady &&
      win &&
      !win.isDestroyed() &&
      !win.webContents.isDestroyed() &&
      (!readyWebContents || readyWebContents === win.webContents)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          readyWaiters.delete(waiter);
          reject(new Error('Timed out waiting for SuiteMail renderer to become ready.'));
        }, timeoutMs),
      };
      readyWaiters.add(waiter);
    });
  };

  const pending = new Map();

  const callRenderer = async (method, params, timeoutMs = LIST_TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs;
    await waitForRendererReady(timeoutMs);
    const remainingMs = Math.max(1000, deadline - Date.now());
    const win = deps.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      throw new Error('SuiteMail window is not ready yet.');
    }
    const id = randomUUID();
    const request = params ? { id, method, params } : { id, method };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for SuiteMail renderer (${method}).`));
      }, remainingMs);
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

  const cliArgs = Array.isArray(deps.cliArgs) && deps.cliArgs.length > 0
    ? deps.cliArgs
    : ['mcp'];

  const getStatus = () => ({
    enabled,
    running: server.isRunning,
    url: server.currentUrl,
    port: server.currentPort,
    token,
    cliPath: deps.cliPath,
    cliArgs,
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
      console.log(`[MCP] SuiteMail MCP server listening on ${url}`);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn('[MCP] Failed to start SuiteMail MCP server:', lastError);
    }
    publishStatus();
  };

  const stopServer = async () => {
    lastError = undefined;
    await server.stop();
    await removeDiscoveryRecord(deps.dataDir);
    publishStatus();
  };

  const ready = (async () => {
    saved = await readSettings(deps.dataDir);
    token =
      typeof saved.token === 'string' && saved.token.length >= 32
        ? saved.token
        : generateToken();
    server.setToken(token);
    enabled = typeof saved.enabled === 'boolean' ? saved.enabled : true;
    preferredPort =
      typeof saved.port === 'number' && Number.isInteger(saved.port) && saved.port >= 0
        ? saved.port
        : 0;

    if (saved.enabled !== enabled || token !== saved.token) {
      saved = { ...saved, enabled, token };
      await writeSettings(deps.dataDir, saved).catch(() => {});
    }

    if (enabled && !shuttingDown) {
      await startServer();
    } else {
      publishStatus();
    }
  })();

  // Register IPC handlers synchronously so renderer calls never race startup I/O.
  deps.rendererSecurity.handle('mcp:status', async () => {
    await ready;
    return getStatus();
  });

  deps.rendererSecurity.handle('mcp:set-enabled', async (_event, nextEnabled) => {
    await ready;
    enabled = Boolean(nextEnabled);
    saved = { ...saved, enabled, token };
    await writeSettings(deps.dataDir, saved);
    if (enabled) await startServer();
    else await stopServer();
    return getStatus();
  });

  deps.rendererSecurity.handle('mcp:rotate-token', async () => {
    await ready;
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

  deps.ipcMain.on('mcp:renderer-ready', (event) => {
    const win = deps.getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    markRendererReady(event.sender);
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

  return {
    ready,
    getStatus,
    broadcastToolsChanged() {
      if (server.isRunning) server.broadcastToolsChanged();
    },
    shutdownSync() {
      shuttingDown = true;
      rejectReadyWaiters(new Error('SuiteMail is shutting down.'));
      removeDiscoveryRecordSync(deps.dataDir);
    },
    async shutdown() {
      shuttingDown = true;
      rejectReadyWaiters(new Error('SuiteMail is shutting down.'));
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
