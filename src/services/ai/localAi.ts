const DEFAULT_URLS = [
  "http://127.0.0.1:11434",
  "http://localhost:11434",
  "http://127.0.0.1:1234",
  "http://localhost:1234",
];

let cache: { at: number; url: string | null } | null = null;
const CACHE_MS = 15_000;

function probeTargets(base: string): string[] {
  const root = base.replace(/\/+$/, "");
  return [`${root}/api/tags`, `${root}/v1/models`];
}

async function responds(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 400);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** First reachable Ollama (`:11434`) or LM Studio (`:1234`) server, if any. */
export async function detectLocalAiServer(preferredUrl?: string | null): Promise<string | null> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.url;
  const bases = [...new Set([preferredUrl?.trim(), ...DEFAULT_URLS].filter((url): url is string => Boolean(url)))];
  for (const base of bases) {
    for (const target of probeTargets(base)) {
      if (await responds(target)) {
        cache = { at: now, url: base };
        return base;
      }
    }
  }
  cache = { at: now, url: null };
  return null;
}

export function clearLocalAiDetection(): void {
  cache = null;
}
