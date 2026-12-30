import { readFileSync, unlinkSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DISCOVERY_FILENAME = 'mcp-server.json';

export function discoveryFilePath(dataDir) {
  return join(dataDir, DISCOVERY_FILENAME);
}

export async function writeDiscoveryRecord(dataDir, record) {
  await mkdir(dataDir, { recursive: true });
  const target = discoveryFilePath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    await chmod(tmp, 0o600);
  } catch {
    // chmod may be a no-op on Windows.
  }
  await rename(tmp, target);
  return target;
}

export async function readDiscoveryRecord(dataDir) {
  try {
    const raw = await readFile(discoveryFilePath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      typeof parsed.port === 'number' &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      typeof parsed.url === 'string' &&
      parsed.url.startsWith('http://127.0.0.1:') &&
      typeof parsed.token === 'string' &&
      parsed.token.length >= 16 &&
      typeof parsed.startedAt === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function removeDiscoveryRecord(dataDir, expectedPid = process.pid) {
  const existing = await readDiscoveryRecord(dataDir);
  if (existing && existing.pid !== expectedPid) return;
  try {
    await unlink(discoveryFilePath(dataDir));
  } catch {
    // Already removed.
  }
}

export function removeDiscoveryRecordSync(dataDir, expectedPid = process.pid) {
  const target = discoveryFilePath(dataDir);
  try {
    const raw = readFileSync(target, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.pid === 'number' && parsed.pid !== expectedPid) return;
  } catch {
    // Missing or unreadable; attempt cleanup anyway.
  }
  try {
    unlinkSync(target);
  } catch {
    // Already removed.
  }
}
