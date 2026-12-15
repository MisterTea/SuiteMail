/**
 * Utility functions for blocking/restoring remote images in email HTML.
 * Preserves data: and cid: URIs, only blocks http/https remote images.
 */

/**
 * Decode common HTML character references inside attribute values (e.g. `&quot;`,
 * `&#34;`, `&#x22;`, `&#104;`) so DOMPurify-serialized `url(&quot;http://...&quot;)`
 * and entity-obfuscated URLs are stripped reliably.
 */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);?/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * Decode CSS Syntax Level 3 backslash escapes:
 *  - escaped line continuations (`\\\r?\n`)
 *  - hex escapes (`\75` -> `u`, `\68 ` -> `h`)
 *  - non-hex single-character escapes (`\u\r\l` -> `url`)
 */
function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\\r?\n/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f0-9a-fA-F])/g, (_, hex?: string, ch?: string) => {
      if (hex !== undefined) {
        const code = parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
        return String.fromCodePoint(code);
      }
      return ch ?? "";
    });
}

/**
 * Normalize a candidate URL value per WHATWG URL Standard §4.3:
 * decode HTML character references, strip ASCII tab/LF/CR anywhere in the URL,
 * and trim leading/trailing C0 control characters and spaces.
 */
export function normalizeWhatwgUrl(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/[\t\n\r]+/g, "")
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
}

function isRemoteUrl(raw: string): boolean {
  return /^(?:https?:)?\/\//i.test(normalizeWhatwgUrl(raw));
}

function stripRemoteUrlFunctions(css: string): string {
  return css
    // Quoted url("...") / url('...') — allows ')' inside quotes and WHATWG tab/newline/C0 obfuscation
    .replace(
      /url\(\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*\)/gi,
      (full, quote: string, urlBody: string) =>
        isRemoteUrl(urlBody) ? `url(${quote}${quote})` : full,
    )
    // Unquoted url(...)
    .replace(
      /url\(\s*([^)"']*)\s*\)/gi,
      (full, urlBody: string) => (isRemoteUrl(urlBody) ? "url()" : full),
    );
}

/**
 * Strip remote URLs inside `image-set(...)` / `-webkit-image-set(...)` using a
 * balanced-parenthesis, quote-aware scanner so `)` inside quoted URLs or nested
 * `url(...)` calls cannot truncate the match.
 */
function stripImageSetRemoteUrls(css: string): string {
  const re = /(?:-webkit-)?image-set\(/gi;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const start = match.index;
    const argsStart = start + match[0].length;
    let i = argsStart;
    let depth = 1;
    let inQuote: string | null = null;
    while (i < css.length && depth > 0) {
      const ch = css[i]!;
      if (inQuote) {
        if (ch === "\\" && i + 1 < css.length) {
          i += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    const args = css.slice(argsStart, i);
    const cleanedArgs = stripRemoteUrlFunctions(args).replace(
      /(["'])((?:\\.|(?!\1)[^\\])*)\1/gi,
      (full, quote: string, inner: string) =>
        isRemoteUrl(inner) ? `${quote}${quote}` : full,
    );
    out += css.slice(cursor, argsStart) + cleanedArgs + (i < css.length ? ")" : "");
    cursor = i < css.length ? i + 1 : i;
    re.lastIndex = cursor;
  }
  return out + css.slice(cursor);
}

function stripCssRemoteUrls(css: string, attrQuote?: string): string {
  // Decode HTML entities and CSS backslash escapes, and strip CSS comments (`/* ... */`)
  // before neutralizing remote `url()`, `image-set()`, `-webkit-image-set()`, and `@import`.
  const decoded = decodeCssEscapes(decodeHtmlEntities(css)).replace(/\/\*[\s\S]*?\*\//g, "");
  const stripped = stripImageSetRemoteUrls(stripRemoteUrlFunctions(decoded))
    .replace(
      /@import\s+(?:url\(\s*)?(["'])((?:\\.|(?!\1)[^\\])*)\1\s*\)?[^;]*;?/gi,
      (full, _quote: string, urlBody: string) => (isRemoteUrl(urlBody) ? "" : full),
    )
    .replace(
      /@import\s+(?:url\(\s*)?([^"');\s]+)\s*\)?[^;]*;?/gi,
      (full, urlBody: string) => (isRemoteUrl(urlBody) ? "" : full),
    );
  if (attrQuote === '"') {
    return stripped.replace(/"/g, "&quot;");
  }
  if (attrQuote === "'") {
    return stripped.replace(/'/g, "&#39;");
  }
  return stripped;
}

function replaceRemoteAttr(
  tagRegex: RegExp,
  attrName: string,
  emptyAttrName: string,
  html: string,
): string {
  const attrRe = new RegExp(`(\\s${attrName}\\s*=\\s*)(["'])([\\s\\S]*?)\\2`, "gi");
  return html.replace(tagRegex, (fullTag) =>
    fullTag.replace(attrRe, (fullAttr, _prefix: string, quote: string, rawVal: string) => {
      const normalized = normalizeWhatwgUrl(rawVal);
      if (!/^(?:https?:)?\/\//i.test(normalized)) return fullAttr;
      return ` data-blocked-src=${quote}${normalized}${quote} ${emptyAttrName}=${quote}${quote}`;
    }),
  );
}

/**
 * Strip remote images and media resources from HTML by moving src/href to data-blocked-src.
 * Also strips remote url()/@import references in inline styles and <style> blocks
 * (including CSS hex-escape and WHATWG URL tab/newline obfuscations) and legacy HTML `background="http..."` attributes.
 */
export function stripRemoteImages(html: string): string {
  // Quote-aware tag matching prevents attributes containing '>' (e.g. alt="a > b") from truncating tag regexes.
  const imgTagRe = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?>/gi;
  const mediaTagRe = /<(?:video|audio|source|track|input)\b(?:[^>"']|"[^"]*"|'[^']*')*?>/gi;
  const srcsetTagRe = /<(?:img|source)\b(?:[^>"']|"[^"]*"|'[^']*')*?>/gi;
  const svgImageTagRe = /<(?:image|feimage)\b(?:[^>"']|"[^"]*"|'[^']*')*?>/gi;
  const anyTagRe = /<[a-z][a-z0-9-]*\b(?:[^>"']|"[^"]*"|'[^']*')*?>/gi;

  // Replace <img src="http..."> (including protocol-relative // and WHATWG tab/newline obfuscations)
  let result = replaceRemoteAttr(imgTagRe, "src", "src", html);

  // Replace <video|audio|source|track|input src|poster="http...">
  result = replaceRemoteAttr(mediaTagRe, "(?:src|poster)", "src", result);

  // Replace <img|source srcset="...http...">
  result = result.replace(srcsetTagRe, (fullTag) =>
    fullTag.replace(
      /(\ssrcset\s*=\s*)(["'])([\s\S]*?)\2/gi,
      (fullAttr, _prefix: string, quote: string, rawVal: string) => {
        const candidates = rawVal.split(",");
        if (!candidates.some((part) => isRemoteUrl(part.trim().split(/\s+/)[0] ?? ""))) {
          return fullAttr;
        }
        return ` data-blocked-src=${quote}${normalizeWhatwgUrl(rawVal)}${quote} srcset=${quote}${quote}`;
      },
    ),
  );

  // Replace SVG <image href="http..."> / <image xlink:href="http..."> / <feImage ...>
  result = replaceRemoteAttr(svgImageTagRe, "(?:xlink:)?href", "href", result);

  // Replace legacy HTML background="http..." attributes (e.g. <td background="http://...">)
  result = replaceRemoteAttr(anyTagRe, "background", "background", result);

  // Decode HTML entities + CSS escapes and strip remote url() / @import inside inline style attributes
  result = result.replace(
    /(\sstyle\s*=\s*)(["'])([\s\S]*?)\2/gi,
    (_m, prefix: string, quote: string, styleBody: string) =>
      `${prefix}${quote}${stripCssRemoteUrls(styleBody, quote)}${quote}`,
  );

  // Decode CSS escapes and strip remote url() / @import inside <style> blocks
  result = result.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_m, open: string, cssBody: string, close: string) =>
      `${open}${stripCssRemoteUrls(cssBody)}${close}`,
  );

  // Fallback for any raw url(http...) outside style attributes
  result = stripRemoteUrlFunctions(result);

  return result;
}

/**
 * Restore previously blocked remote images by moving data-blocked-src back to src.
 */
export function restoreRemoteImages(html: string): string {
  return html.replace(
    /(<img\b[^>]*?)\sdata-blocked-src\s*=\s*(["'])((?:https?:)?\/\/[^"']*)\2([^>]*?)\ssrc\s*=\s*(["'])\5/gi,
    '$1 src=$2$3$2$4',
  );
}

/**
 * Check if an HTML string contains any blocked images.
 */
export function hasBlockedImages(html: string): boolean {
  const re = /data-blocked-src\s*=\s*(["'])([\s\S]*?)\1/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (isRemoteUrl(match[2] ?? "")) return true;
  }
  return false;
}

export const HTTP_IMAGE_SOURCE_ATTRIBUTE = "data-suitemail-http-image";

/** Move original HTTP sources out of reach of the WebView's mixed-content handling. */
export function deferHttpImageSources(html: string): string {
  return html.replace(
    /(<img\b(?:[^>"']|"[^"]*"|'[^']*')*?)\ssrc\s*=\s*(["'])([\s\S]*?)\2/gi,
    (match, tag: string, quote: string, rawUrl: string) => {
      if (!/^http:\/\//i.test(normalizeWhatwgUrl(rawUrl))) return match;
      return `${tag} ${HTTP_IMAGE_SOURCE_ATTRIBUTE}=${quote}${rawUrl}${quote}`;
    },
  );
}
