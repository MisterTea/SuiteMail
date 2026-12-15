import { useNativePhone } from "@/hooks/useNativePhone";
import { Capacitor } from "@capacitor/core";
import { useRef, useCallback, useLayoutEffect, useMemo, useState, useEffect } from "react";
import { ImageOff } from "lucide-react";
import { platformInvoke, platformOpenUrl as openUrl } from "@/platform";
import { stripRemoteImages, hasBlockedImages, deferHttpImageSources, HTTP_IMAGE_SOURCE_ATTRIBUTE } from "@/utils/imageBlocker";
import { auditTrackingPixels, type DetectedTracker } from "@/utils/trackingPixels";
import { addToAllowlist } from "@/services/db/imageAllowlist";
import { recordDiagnosticLog } from "@/services/diagnostics/diagnosticLogs";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";
import { applyEmailDarkMode, emailDisablesDarkMode } from "@/utils/emailDarkMode";
import { useUIStore } from "@/stores/uiStore";
import { useToastStore } from "@/stores/toastStore";
import type { DbAttachment } from "@/services/db/attachments";
import { getEmailProvider } from "@/services/email/providerFactory";
import { scrollEmailSelection } from "./scrollEmailSelection";

interface EmailRendererProps {
  html: string | null;
  text: string | null;
  blockImages?: boolean;
  senderAddress?: string | null;
  accountId?: string | null;
  senderAllowlisted?: boolean;
  messageId?: string | null;
  inlineAttachments?: DbAttachment[];
  onTrackersDetected?: (trackers: DetectedTracker[]) => void;
}

function makeSenderWidthsResponsive(doc: Document) {
  const css = doc.defaultView?.CSS;
  if (!css) return;

  for (const element of doc.querySelectorAll<HTMLElement>("[width], [style]")) {
    const { style } = element;
    if (!style) continue;
    const attribute = element.getAttribute("width")?.trim() ?? "";
    const attributeWidth = /^\d+(?:\.\d+)?$/.test(attribute) ? `${attribute}px` : attribute;
    const width = style.width || attributeWidth;

    // Auto-layout tables can size themselves from a descendant's width before
    // its percentage max-width can resolve. Clamp the width itself instead.
    for (const [property, value] of [["width", width], ["inline-size", style.inlineSize]] as const) {
      if (!value || !css.supports(property, `min(${value}, 100%)`)) continue;
      style.setProperty(property, `min(${value}, var(--suitemail-email-width-limit, ${value}))`, style.getPropertyPriority(property));
    }
    for (const property of ["min-width", "min-inline-size"]) {
      const value = style.getPropertyValue(property);
      if (value) style.setProperty(property, `var(--suitemail-email-min-width, ${value})`, style.getPropertyPriority(property));
    }
  }
}

function describeImageSource(source: string | null): string {
  if (!source?.trim()) return "missing source";
  try {
    const url = new URL(source);
    switch (url.protocol) {
      case "https:":
      case "http:":
        return `${url.protocol}//${url.hostname}`;
      case "cid:":
        return "unresolved inline attachment (cid)";
      case "data:":
        return "embedded image (data URI)";
      default:
        return "unsupported source scheme";
    }
  } catch {
    return source.trim().startsWith("//") ? "protocol-relative source" : "relative or invalid source";
  }
}

export function EmailRenderer({
  html,
  text,
  blockImages = false,
  senderAddress,
  accountId,
  senderAllowlisted,
  messageId,
  inlineAttachments,
  onTrackersDetected,
}: EmailRendererProps) {
  const androidMobile = useNativePhone();
  const android = Capacitor.getPlatform() === "android";
  const ios = Capacitor.getPlatform() === "ios";
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const rafRef = useRef<number>(0);
  const [overrideShow, setOverrideShow] = useState(false);
  const [cidMap, setCidMap] = useState<Map<string, string>>(new Map());

  const theme = useUIStore((s) => s.theme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const isDark = theme === "dark"
    || (theme === "system" && systemDark);
  const disableDarkMode = useMemo(() => html ? emailDisablesDarkMode(html) : false, [html]);

  const shouldBlock = blockImages && !senderAllowlisted && !overrideShow;
  const hasNativeImageLoader = typeof window.supermail?.invoke === "function";

  // Stabilize the inlineAttachments dependency so parent re-renders passing a fresh
  // `.filter(...)` array do not cancel in-flight cid: fetches.
  const inlineAttachmentsRef = useRef(inlineAttachments);
  inlineAttachmentsRef.current = inlineAttachments;
  const cidFetchKey = useMemo(() => {
    if (!inlineAttachments?.length) return "";
    return inlineAttachments
      .filter((a) => a.content_id && a.gmail_attachment_id)
      .map((a) => `${a.content_id}\0${a.gmail_attachment_id}\0${a.mime_type ?? ""}`)
      .join("\n");
  }, [inlineAttachments]);

  // Resolve cid: references by fetching inline attachment data
  useEffect(() => {
    if (!accountId || !messageId || !cidFetchKey) {
      setCidMap((prev) => (prev.size > 0 ? new Map() : prev));
      return;
    }

    const cidAttachments = (inlineAttachmentsRef.current ?? []).filter(
      (a) => a.content_id && a.gmail_attachment_id,
    );
    if (cidAttachments.length === 0) return;

    let cancelled = false;

    (async () => {
      try {
        const provider = await getEmailProvider(accountId);
        const resolved = new Map<string, string>();

        await Promise.all(
          cidAttachments.map(async (att) => {
            try {
              const rawMime = (att.mime_type ?? "image/png").trim().toLowerCase();
              const baseMime = (rawMime.split(";")[0] ?? "").trim();
              // Strictly allow only safe raster image MIME types so a crafted Content-Type
              // can never break out of `<img src="...">` or inject SVG/HTML post-sanitization.
              if (!/^image\/(?:png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif)$/.test(baseMime)) {
                return;
              }
              const response = await provider.fetchAttachment(
                messageId,
                att.gmail_attachment_id!,
              );
              const base64 = response.data
                .replace(/-/g, "+")
                .replace(/_/g, "/")
                .replace(/[^A-Za-z0-9+/=]/g, "");
              if (!base64) return;
              resolved.set(att.content_id!, `data:${baseMime};base64,${base64}`);
            } catch {
              // Skip individual failures
            }
          }),
        );

        if (!cancelled) {
          setCidMap(resolved);
        }
      } catch {
        // Non-critical — images just won't render
      }
    })();

    return () => { cancelled = true; };
  }, [accountId, messageId, cidFetchKey]);

  // Sanitize once — reused by both content and blocked-image check
  const sanitizedBody = useMemo(() => {
    if (!html) return null;
    const sanitized = sanitizeHtml(html);
    const audit = auditTrackingPixels(sanitized);
    if (audit.hasTrackers && onTrackersDetected) {
      onTrackersDetected(audit.trackers);
    }
    return audit.sanitizedHtml;
  }, [html, onTrackersDetected]);

  const isPlainText = !sanitizedBody;

  const bodyHtml = useMemo(() => {
    let body = sanitizedBody
      ?? `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(text ?? "")}</pre>`;

    if (sanitizedBody) {
      if (shouldBlock) body = stripRemoteImages(body);
      else if (hasNativeImageLoader) body = deferHttpImageSources(body);
    }

    // Replace cid: references with resolved data URIs
    if (cidMap.size > 0) {
      body = body.replace(
        /\bcid:([^"'\s)]+)/gi,
        (match, cidRef: string) => cidMap.get(cidRef) ?? match,
      );
    }

    return body;
  }, [sanitizedBody, text, shouldBlock, hasNativeImageLoader, cidMap]);

  const blocked = useMemo(() => {
    if (!shouldBlock || !sanitizedBody) return false;
    return hasBlockedImages(stripRemoteImages(sanitizedBody));
  }, [shouldBlock, sanitizedBody]);

  // Write content directly into iframe document — synchronous, no srcDoc async parsing
  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    observerRef.current?.disconnect();

    const doc = iframe.contentDocument;
    if (!doc) return;

    doc.open();
    let disposed = false;
    const reportedImages = new WeakSet<HTMLImageElement>();
    const reportImageError = (image: HTMLImageElement) => {
      if (reportedImages.has(image) || image.hasAttribute("data-blocked-src")) return;
      reportedImages.add(image);
      const source = image.getAttribute(HTTP_IMAGE_SOURCE_ATTRIBUTE) || image.currentSrc || image.getAttribute("src");
      recordDiagnosticLog("warn", ["[email-image] Failed to load", describeImageSource(source)]);
    };
    const onImageError = (event: Event) => {
      const image = event.target as HTMLImageElement | null;
      if (image?.tagName === "IMG") reportImageError(image);
    };
    if (!isPlainText) doc.addEventListener("error", onImageError, true);
    // Start HTML from sender colors, then selectively darken before the first paint.
    const plainTextDark = isDark && isPlainText;
    doc.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${shouldBlock
    ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: cid:; media-src data: blob: cid:; font-src data:; script-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    : "script-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes">
  <meta name="color-scheme" content="light only">
  <style>
    *, *::before, *::after {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      -webkit-text-size-adjust: 100%;
      -moz-text-size-adjust: 100%;
      text-size-adjust: 100%;
    }
    ${android ? `
    html { overflow-x: auto; overflow-y: hidden; }
    * { scrollbar-width: none !important; }
    ::-webkit-scrollbar { display: none; }
    body { display: flow-root; }
    ` : ""}
    body {
      padding: ${android ? "0" : isPlainText ? "8px 2px 14px 2px" : "12px 10px"};
      font-family: -apple-system, BlinkMacSystemFont, "Roboto", "Segoe UI", system-ui, sans-serif;
      font-size: ${androidMobile ? 16 : 15}px;
      line-height: 1.65;
      color: ${plainTextDark ? "#e8eaed" : "#202124"};
      background: ${isPlainText ? "transparent" : "#ffffff"};
      word-wrap: break-word;
      overflow-wrap: break-word;
      overflow-x: ${android ? "visible" : "auto"};
      touch-action: ${android ? "pan-x pan-y pinch-zoom" : "pan-y pinch-zoom"};
    }
    @media (min-width: 640px) {
      body {
        padding: ${android ? "0" : isPlainText ? "8px 2px 14px 2px" : "16px"};
        font-size: ${androidMobile ? 16 : 14}px;
        line-height: 1.6;
      }
    }
    img {
      max-width: 100% !important;
      height: auto !important;
      object-fit: contain;
    }
    table {
      max-width: 100% !important;
      border-collapse: collapse;
    }
    a {
      color: ${plainTextDark ? "#81c995" : "#188038"};
      text-decoration-thickness: 1px;
      text-underline-offset: 2px;
      touch-action: manipulation;
    }
    a:hover {
      text-decoration: underline;
    }
    blockquote {
      border-left: 3px solid ${plainTextDark ? "#3c4043" : "#dadce0"};
      margin: 8px 0;
      padding: 4px 12px;
      color: ${plainTextDark ? "#9aa0a6" : "#5f6368"};
    }
    pre {
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, "Roboto Mono", Menlo, Consolas, monospace;
      font-size: 13px;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, "Roboto Mono", Menlo, Consolas, monospace;
      font-size: 13px;
    }
    @media (max-width: 767px) {
      body {
        --suitemail-email-width-limit: 100%;
        --suitemail-email-min-width: 0px;
        overflow-wrap: anywhere;
      }
      table {
        overflow-wrap: anywhere;
      }
      th:not(:only-child),
      td:not(:only-child) {
        /* Keep whole words in the minimum width of auto-sized multi-column cells. */
        overflow-wrap: break-word;
      }
      [style*="--suitemail-email-width-limit"] {
        box-sizing: border-box !important;
      }
    }
  </style>
</head>
<body>${bodyHtml}</body>
</html>`);
    doc.close();
    if (!isPlainText) {
      const downloads = new Map<string, Promise<string>>();
      for (const image of doc.images) {
        const source = image.getAttribute(HTTP_IMAGE_SOURCE_ATTRIBUTE);
        if (source && hasNativeImageLoader && !shouldBlock && !image.hasAttribute("data-blocked-src")) {
          let download = downloads.get(source);
          if (!download) {
            download = platformInvoke<string>("fetch_http_email_image", { url: source });
            downloads.set(source, download);
          }
          void download.then((dataUrl) => {
            if (!disposed && image.isConnected) image.src = dataUrl;
          }, () => {
            if (!disposed && image.isConnected) reportImageError(image);
          });
        } else if (!image.getAttribute("src")?.trim() && !image.getAttribute("srcset")?.trim()) {
          reportImageError(image);
        }
      }
    }
    if (!isPlainText) makeSenderWidthsResponsive(doc);
    if (isDark && !isPlainText && !disableDarkMode) {
      applyEmailDarkMode(doc);
    }

    // Calculate and set height synchronously before paint
    const applyHeight = () => {
      if (!doc.body) return;
      // Size Android's frame to the body, including its children's margins.
      // The document's scrollHeight also includes the previous frame height.
      const h = android
        ? Math.max(doc.body.scrollHeight, doc.body.offsetHeight)
        : Math.max(doc.body.scrollHeight, doc.documentElement.scrollHeight, doc.body.offsetHeight);
      if (h > 0) {
        iframe.style.height = h + "px";
      }
    };
    applyHeight();

    // Watch for dynamic changes (images loading, etc.) — batched with rAF
    const resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(applyHeight);
    });
    resizeObserver.observe(doc.body);
    observerRef.current = resizeObserver;

    // Route link activations through the app before they can navigate the message frame.
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      const link = target?.closest?.("a[href], area[href]");
      if (!link) return;
      e.preventDefault();
      const href = link.getAttribute("href")?.trim();
      if (!href) return;
      let url: URL;
      try {
        url = new URL(href, doc.baseURI);
      } catch {
        return;
      }
      if (!["https:", "http:", "mailto:", "tel:"].includes(url.protocol)) return;
      void openUrl(url.href).catch((err) => {
        console.error("Failed to open link:", err);
        useToastStore.getState().showToast({ message: "Couldn’t open the link." });
      });
    };
    doc.addEventListener("click", handleClick, true);
    const stopSelectionScroll = ios ? scrollEmailSelection(iframe, doc) : undefined;

    return () => {
      disposed = true;
      stopSelectionScroll?.();
      doc.removeEventListener("error", onImageError, true);
      doc.removeEventListener("click", handleClick, true);
      observerRef.current?.disconnect();
      cancelAnimationFrame(rafRef.current);
    };
  }, [bodyHtml, isDark, isPlainText, disableDarkMode, android, androidMobile, ios, shouldBlock, hasNativeImageLoader]);

  const handleLoadImages = useCallback(() => {
    setOverrideShow(true);
  }, []);

  const handleAlwaysLoad = useCallback(async () => {
    if (!accountId || !senderAddress) return;
    try {
      await addToAllowlist(accountId, senderAddress);
      if (senderAllowlisted === undefined) setOverrideShow(true);
    } catch (err) {
      console.error("Could not save trusted image sender:", err);
      useToastStore.getState().showToast({ message: "Couldn’t save trusted image sender." });
    }
  }, [accountId, senderAddress, senderAllowlisted]);

  return (
    <div data-email-renderer className="min-w-0 max-w-full">
      {blocked && (
        <div
          className="flex items-center gap-2 flex-wrap px-2.5 py-1 mb-2 text-xs bg-bg-tertiary rounded-md border border-border-secondary"
          title="Images hidden to protect your privacy"
        >
          <ImageOff size={14} className="text-text-tertiary shrink-0" aria-label="Images hidden" />
          <button
            onClick={handleLoadImages}
            className="text-accent hover:text-accent-hover font-semibold min-h-[32px] px-2 py-1 rounded-md active:bg-accent/15 transition-all touch-manipulation"
          >
            Load images
          </button>
          {senderAddress && accountId && (
            <button
              onClick={handleAlwaysLoad}
              className="text-accent hover:text-accent-hover font-semibold min-h-[32px] px-2 py-1 rounded-md active:bg-accent/15 transition-all touch-manipulation"
            >
              Always load from sender
            </button>
          )}
        </div>
      )}
      <iframe
        ref={iframeRef}
        // WebKit needs this sandbox flag to dispatch pointer events to the
        // parent's listeners. The frame's CSP blocks scripts in email content.
        sandbox={ios ? "allow-same-origin allow-scripts" : "allow-same-origin"}
        className={`block w-full max-w-full min-w-0 border-0 ${!android && isDark && !isPlainText ? "rounded-md" : ""}`}
        style={{ overflow: "hidden" }}
        title="Email content"
      />
    </div>
  );
}

