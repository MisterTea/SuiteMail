import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { readDiscoveryRecord } from './discovery.js';

export function parseMcpCliInvocation(argv, isPackaged) {
  const rawArgs = Array.isArray(argv) ? argv.slice(1) : [];
  const forwardedFlags = rawArgs.filter((arg) => arg === '--no-sandbox');
  const positional = rawArgs.filter((arg) => typeof arg === 'string' && !arg.startsWith('-'));

  if (isPackaged) {
    return {
      isMcpCli: positional[0] === 'mcp',
      launchArgs: forwardedFlags,
    };
  }

  // Unpackaged Electron invocation: electron [flags] <app-entry> [subcommand...]
  const entryArg = positional[0];
  const subcommand = positional[1];
  return {
    isMcpCli: subcommand === 'mcp',
    launchArgs: entryArg ? [...forwardedFlags, entryArg] : forwardedFlags,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isMcpEnabledInSettings(settingsPath) {
  try {
    const raw = await readFile(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.enabled === 'boolean') return parsed.enabled;
    return true;
  } catch {
    return null;
  }
}

function probeHealth(record) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: record.port,
        path: '/health',
        method: 'GET',
        headers: { Authorization: `Bearer ${record.token}` },
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function connectOrLaunch(options) {
  const appName = options.appName ?? 'SuiteMail';
  const existing = await readDiscoveryRecord(options.dataDir);
  if (existing && (await probeHealth(existing))) {
    return { ok: true, record: existing };
  }

  const enabled = await isMcpEnabledInSettings(options.settingsPath);
  if (enabled === false) {
    return {
      ok: false,
      error: `MCP Server is disabled in ${appName}. Open ${appName} → Settings → AI → External AI Agents (MCP) and enable it first.`,
    };
  }

  // Launch GUI detached. Single-instance lock guarantees only one GUI runs.
  try {
    const child = spawn(options.execPath, options.launchArgs, {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();
  } catch (err) {
    return {
      ok: false,
      error: `Failed to launch ${appName}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const deadline = Date.now() + (options.launchTimeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    await sleep(250);
    const candidate = await readDiscoveryRecord(options.dataDir);
    if (candidate && (await probeHealth(candidate))) {
      return { ok: true, record: candidate };
    }
    const enabledNow = await isMcpEnabledInSettings(options.settingsPath);
    if (enabledNow === false) {
      return {
        ok: false,
        error: `MCP Server is disabled in ${appName}. Open ${appName} → Settings → AI → External AI Agents (MCP) and enable it first.`,
      };
    }
  }

  return {
    ok: false,
    error: `Timed out waiting for ${appName}'s MCP server to start. Make sure External AI Agents (MCP) is enabled in ${appName} Settings.`,
  };
}

function postJsonRpc(record, body, sessionId) {
  return new Promise((resolve, reject) => {
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: `Bearer ${record.token}`,
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: record.port,
        path: '/mcp',
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const nextSession =
            typeof res.headers['mcp-session-id'] === 'string'
              ? res.headers['mcp-session-id']
              : sessionId;
          resolve({
            status: res.statusCode ?? 500,
            body: Buffer.concat(chunks).toString('utf8'),
            sessionId: nextSession,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function deleteSession(record, sessionId) {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: record.port,
        path: '/mcp',
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${record.token}`,
          'Mcp-Session-Id': sessionId,
        },
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve();
      },
    );
    req.on('error', () => resolve());
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}

function openSseNotifications(record, sessionId, onNotification) {
  const req = httpRequest(
    {
      hostname: '127.0.0.1',
      port: record.port,
      path: '/mcp',
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${record.token}`,
        'Mcp-Session-Id': sessionId,
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return;
      }
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim();
              if (payload) onNotification(payload);
            }
          }
          idx = buffer.indexOf('\n\n');
        }
      });
    },
  );
  req.on('error', () => {});
  req.end();
  return () => req.destroy();
}

export async function runMcpCliCommand(options) {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const connected = await connectOrLaunch(options);
  if (!connected.ok) {
    stderr.write(`${connected.error}\n`);
    return 1;
  }

  let record = connected.record;
  let sessionId = null;
  let closeSse = null;
  let closed = false;

  const writeLine = (line) => {
    if (!closed) stdout.write(`${line}\n`);
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    closeSse?.();
    closeSse = null;
    if (sessionId) {
      await deleteSession(record, sessionId);
      sessionId = null;
    }
  };

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  const pending = new Set();

  rl.on('line', (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    const task = (async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON.' },
          }),
        );
        return;
      }
      try {
        const res = await postJsonRpc(record, trimmed, sessionId);
        if (res.sessionId && res.sessionId !== sessionId) {
          sessionId = res.sessionId;
          closeSse?.();
          closeSse = openSseNotifications(record, sessionId, writeLine);
        }
        if (res.body.trim()) {
          writeLine(res.body.trim());
        }
      } catch (err) {
        const refreshed = await readDiscoveryRecord(options.dataDir);
        if (refreshed && (await probeHealth(refreshed))) {
          record = refreshed;
          sessionId = null;
          closeSse?.();
          closeSse = null;
        }
        if (parsed && typeof parsed === 'object' && 'id' in parsed && parsed.id !== undefined) {
          writeLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : 'Failed to reach SuiteMail MCP server.',
              },
            }),
          );
        }
      }
    })();

    pending.add(task);
    void task.finally(() => pending.delete(task));
  });

  await new Promise((resolve) => {
    const finish = () => {
      rl.close();
      resolve();
    };
    rl.once('close', finish);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });

  await Promise.allSettled([...pending]);
  await cleanup();
  return 0;
}
