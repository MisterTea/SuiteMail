/**
 * Record the Top 20 Email Workflow Storyboards in the real iOS Simulator app
 * (`com.suitemail.app`) using the DEBUG-only DebugStoryboardDriver and FakeServer.
 *
 * Usage:
 *   npx tsx scripts/record-ios-simulator.ts            # Record all 20 storyboards
 *   npx tsx scripts/record-ios-simulator.ts 1          # Record storyboard 1
 *   npx tsx scripts/record-ios-simulator.ts 1-5        # Record storyboards 1 through 5
 *   npx tsx scripts/record-ios-simulator.ts 2,6,10     # Record specific storyboards
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FakeServer } from "../e2e/fakeServer";
import { getElectronBridgeScript } from "../e2e/electronBridge";

const FAKE_SERVER_PORT = 3334;
const DRIVER_PORT = Number(process.env.IOS_DRIVER_PORT || 9224);
const DRIVER_URL = `http://127.0.0.1:${DRIVER_PORT}`;
const BUNDLE_ID = "com.suitemail.app";
const SLOW_MO = Number(process.env.SLOW_MO || 350);
const OUTPUT_DIR = path.resolve("recordings/ios");

function findBootedSimulator(): { udid: string; name: string } {
  if (process.env.IOS_SIMULATOR_UDID) {
    return { udid: process.env.IOS_SIMULATOR_UDID, name: process.env.IOS_SIMULATOR_UDID };
  }
  const json = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], { encoding: "utf8" }));
  const booted: Array<{ udid: string; name: string }> = [];
  for (const list of Object.values(json.devices) as Array<Array<{ udid: string; name: string; state: string }>>) {
    for (const dev of list) {
      if (dev.state === "Booted") booted.push({ udid: dev.udid, name: dev.name });
    }
  }
  if (!booted.length) throw new Error("No booted iOS Simulator found.");
  const preferred = booted.find((d) => d.name.toLowerCase().includes("iphone")) || booted[0]!;
  return preferred;
}

const SIM = findBootedSimulator();

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function driverPost<T = any>(endpoint: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${DRIVER_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok: boolean; value?: T; error?: string };
  if (!data.ok) throw new Error(`Driver ${endpoint} error: ${data.error || "unknown"}`);
  return data.value as T;
}

async function waitForDriver(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${DRIVER_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`DebugStoryboardDriver on ${DRIVER_URL} did not respond within ${timeoutMs}ms`);
}

function getAppLogPath(): string | null {
  try {
    const container = execFileSync("xcrun", ["simctl", "get_app_container", SIM.udid, BUNDLE_ID, "data"], {
      encoding: "utf8",
    }).trim();
    return path.join(container, "Library", "Logs", "suitemail.log");
  } catch {
    return null;
  }
}

/**
 * In-page helper injected via WKUserScript alongside the FakeServer bridge.
 * Captures console.error / pageerror / unhandledrejection and exposes DOM query/action helpers.
 */
const HELPER_INIT_SCRIPT = `
(() => {
  window.__iosErrors = [];
  const recordErr = (kind, msg) => {
    try {
      window.__iosErrors.push({ kind, message: String(msg), time: Date.now() });
    } catch {}
  };
  const origError = console.error.bind(console);
  console.error = (...args) => {
    recordErr('console.error', args.map(a => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object' && a !== null) { try { return JSON.stringify(a); } catch { return String(a); } }
      return String(a);
    }).join(' '));
    origError(...args);
  };
  window.addEventListener('error', (e) => {
    recordErr('pageerror', e.error ? (e.error.stack || e.error.message) : e.message);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    recordErr('unhandledrejection', r instanceof Error ? (r.stack || r.message) : String(r));
  });

  window.__iosTest = {
    isVisible(el) {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
    queryAll(spec) {
      const root = spec.rootSelector ? document.querySelector(spec.rootSelector) : document;
      if (!root) return [];
      let nodes = [];
      if (spec.css) {
        nodes = Array.from(root.querySelectorAll(spec.css));
      } else if (spec.role) {
        const sel = spec.role === 'button' ? 'button, [role="button"]'
          : spec.role === 'dialog' ? '[role="dialog"]'
          : spec.role === 'heading' ? 'h1, h2, h3, h4, h5, h6, [role="heading"]'
          : '[role="' + spec.role + '"]';
        nodes = Array.from(root.querySelectorAll(sel));
      } else if (spec.text != null) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur;
        while ((cur = walker.nextNode())) {
          const t = (cur.textContent || '').trim();
          if (spec.exact ? t === spec.text : t.includes(spec.text)) {
            // Prefer innermost matching element
            const childMatches = Array.from(cur.children).some(ch => {
              const ct = (ch.textContent || '').trim();
              return spec.exact ? ct === spec.text : ct.includes(spec.text);
            });
            if (!childMatches) nodes.push(cur);
          }
        }
      }
      if (spec.hasText != null) {
        nodes = nodes.filter(el => {
          const t = (el.textContent || '').trim();
          return spec.exact ? t === spec.hasText : t.includes(spec.hasText);
        });
      }
      if (spec.name != null) {
        nodes = nodes.filter(el => {
          const aria = (el.getAttribute('aria-label') || '').trim();
          const labelledBy = el.getAttribute('aria-labelledby');
          const labelledText = labelledBy ? (document.getElementById(labelledBy)?.textContent || '').trim() : '';
          const title = (el.getAttribute('title') || '').trim();
          const text = (el.textContent || '').trim();
          const match = (s) => spec.exact ? s === spec.name : s.includes(spec.name);
          return match(aria) || match(labelledText) || match(title) || match(text);
        });
      }
      if (spec.onlyVisible) {
        nodes = nodes.filter(el => this.isVisible(el));
      }
      return nodes;
    },
    tapElement(el) {
      if (!el) throw new Error('Element not found for tap');
      if (el.closest && el.closest('.modal-panel')) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      } else {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'touch', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, pointerType: 'touch', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
    },
    fillElement(el, value) {
      if (!el) throw new Error('Element not found for fill');
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      el.focus();
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, value);
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    },
    pressKey(el, key) {
      if (!el) throw new Error('Element not found for pressKey');
      el.focus();
      const init = { key, code: key, keyCode: key === 'Enter' ? 13 : 0, which: key === 'Enter' ? 13 : 0, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keypress', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
    }
  };
})();
`;

type QuerySpec = {
  css?: string;
  role?: string;
  name?: string;
  text?: string;
  hasText?: string;
  exact?: boolean;
  onlyVisible?: boolean;
  rootSelector?: string;
  desc?: string;
};

class IOSDriver {
  async eval<T = any>(code: string, args: Record<string, unknown> = {}): Promise<T> {
    return driverPost<T>("/eval", { code, args });
  }

  async addInitScript(script: string) {
    await driverPost("/addInitScript", { script });
  }

  async goto(url: string) {
    await driverPost("/goto", { url });
  }

  async waitVisible(spec: QuerySpec, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const ok = await this.eval<boolean>(
          `if (!window.__iosTest) return false;
           const els = window.__iosTest.queryAll(spec);
           return els.some(e => window.__iosTest.isVisible(e));`,
          { spec },
        );
        if (ok) return;
      } catch {
        // Page may still be reloading/navigating
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for visible: ${spec.desc || JSON.stringify(spec)}`);
  }

  async isVisible(spec: QuerySpec): Promise<boolean> {
    try {
      return await this.eval<boolean>(
        `if (!window.__iosTest) return false;
         const els = window.__iosTest.queryAll(spec);
         return els.some(e => window.__iosTest.isVisible(e));`,
        { spec },
      );
    } catch {
      return false;
    }
  }

  async waitCount(spec: QuerySpec, expected: number, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = -1;
    while (Date.now() < deadline) {
      try {
        last = await this.eval<number>(
          `if (!window.__iosTest) return -1;
           return window.__iosTest.queryAll(spec).length;`,
          { spec },
        );
        if (last === expected) return;
      } catch {
        // retry
      }
      await sleep(150);
    }
    throw new Error(`Expected count ${expected} (got ${last}) for: ${spec.desc || JSON.stringify(spec)}`);
  }

  async tap(spec: QuerySpec, timeoutMs = 15_000): Promise<void> {
    await this.waitVisible(spec, timeoutMs);
    await sleep(SLOW_MO);
    await this.eval(
      `const els = window.__iosTest.queryAll(spec).filter(e => window.__iosTest.isVisible(e));
       if (!els.length) throw new Error('No visible element for tap');
       window.__iosTest.tapElement(els[0]);`,
      { spec },
    );
  }

  async fill(spec: QuerySpec, value: string, timeoutMs = 15_000): Promise<void> {
    await this.waitVisible(spec, timeoutMs);
    await sleep(SLOW_MO);
    await this.eval(
      `const els = window.__iosTest.queryAll(spec).filter(e => window.__iosTest.isVisible(e));
       if (!els.length) throw new Error('No visible element for fill');
       window.__iosTest.fillElement(els[0], value);`,
      { spec, value },
    );
  }

  async press(spec: QuerySpec, key: string, timeoutMs = 15_000): Promise<void> {
    await this.waitVisible(spec, timeoutMs);
    await sleep(150);
    await this.eval(
      `const els = window.__iosTest.queryAll(spec).filter(e => window.__iosTest.isVisible(e));
       if (!els.length) throw new Error('No visible element for press');
       window.__iosTest.pressKey(els[0], key);`,
      { spec, key },
    );
  }

  async waitIframeText(text: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(
        `const frames = Array.from(document.querySelectorAll('iframe'));
         for (const f of frames) {
           try {
             const doc = f.contentDocument;
             if (doc && doc.body && (doc.body.textContent || '').includes(text)) return true;
           } catch {}
         }
         return false;`,
        { text },
      );
      if (ok) return;
      await sleep(200);
    }
    throw new Error(`Timed out waiting for iframe text: ${text}`);
  }

  async getErrors(): Promise<Array<{ kind: string; message: string; time: number }>> {
    try {
      return (await this.eval(`return window.__iosErrors || [];`)) || [];
    } catch {
      return [];
    }
  }
}

async function tapSidebarFolder(d: IOSDriver, folderName: string) {
  const navSpec: QuerySpec = { css: "aside button", hasText: folderName, onlyVisible: true, desc: `sidebar ${folderName}` };
  if (!(await d.isVisible(navSpec))) {
    await d.tap({
      css: '[data-testid="mobile-menu-button"], [data-testid="mobile-nav-menu"]',
      onlyVisible: true,
      desc: "mobile menu button",
    });
    await d.waitVisible(navSpec);
  }
  await d.tap(navSpec);
}

async function openMobileActions(d: IOSDriver) {
  await d.tap({ role: "button", name: "More message actions", exact: true, desc: "More message actions" });
  await d.waitVisible({ role: "dialog", name: "Message actions", exact: true, desc: "Message actions dialog" });
}

const DIALOG_ROOT = '[role="dialog"]';
const READER_TOP_BAR = '[data-testid="android-message-actions"]';

async function waitPoll(fn: () => boolean, desc: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(150);
  }
  throw new Error(`Poll condition failed: ${desc}`);
}

interface StoryboardDef {
  num: number;
  title: string;
  slug: string;
  run: (d: IOSDriver, fakeServer: FakeServer) => Promise<void>;
}

const STORYBOARDS: StoryboardDef[] = [
  {
    num: 1,
    title: "1. Read & Browse Inbox: navigates to thread, views formatted email, and marks as read",
    slug: "1-read-browse-inbox",
    async run(d) {
      await d.tap({ css: 'button[aria-label*="Team Welcome & Onboarding Guide"]', desc: "welcome thread" });
      await d.waitVisible({ css: "h1", hasText: "Team Welcome & Onboarding Guide", desc: "subject heading" });
      // Verify seven touch-sized message action buttons (>= 48x48).
      const actionMetrics = await d.eval<Array<{ w: number; h: number; label: string }>>(`
        const bar = document.querySelector('[data-testid="android-message-actions"]');
        if (!bar) throw new Error('Missing android-message-actions bar');
        return Array.from(bar.querySelectorAll('button')).map(b => {
          const r = b.getBoundingClientRect();
          return { w: r.width, h: r.height, label: b.getAttribute('title') || b.getAttribute('aria-label') || b.textContent || '' };
        });
      `);
      if (actionMetrics.length !== 7) throw new Error(`Expected 7 action buttons, got ${actionMetrics.length}`);
      for (const m of actionMetrics) {
        if (m.w < 48 || m.h < 48) {
          throw new Error(`Touch target too small (${m.w.toFixed(1)}x${m.h.toFixed(1)}) for "${m.label}"`);
        }
      }
      await d.waitVisible({ text: "SuperMail Team", onlyVisible: true, desc: "sender info" });
      await d.waitIframeText("Welcome to SuperMail! Enjoy your fast email client.");
      await d.waitCount({ text: "1 message in this thread", exact: true }, 0);
    },
  },
  {
    num: 2,
    title: "2. Compose and Send New Email: opens composer, addresses recipient, fills content, and sends email",
    slug: "2-compose-and-send-new-email",
    async run(d, fakeServer) {
      await d.tap({
        css: 'button[aria-label="Compose email"], button[aria-label="Compose"]',
        onlyVisible: true,
        desc: "Compose button",
      });
      await d.waitVisible({ text: "New Message", desc: "New Message header" });
      await d.fill({ css: 'input[aria-label="To"]', desc: "To input" }, "colleague@workplace.org");
      await d.press({ css: 'input[aria-label="To"]', desc: "To input" }, "Enter");
      await d.waitVisible({ css: "span", hasText: "colleague@workplace.org", desc: "recipient chip" });
      await d.fill({ css: 'input[placeholder="Subject"]', desc: "Subject input" }, "Project Milestone Review");
      await d.tap({ css: ".tiptap.ProseMirror", desc: "TipTap editor" });
      await d.fill({ css: ".tiptap.ProseMirror", desc: "TipTap editor" }, "Hi Dave, here is the milestone breakdown for our review.");
      await d.tap({ role: "button", name: "Send", exact: true, desc: "Send button" });
      await d.waitCount({ css: ".slide-up-panel", desc: "composer closed" }, 0);
      await waitPoll(() => fakeServer.state.sentEmails.length >= 1, "SMTP sentEmails >= 1");
    },
  },
  {
    num: 3,
    title: "3. Reply to Sender: opens reply mode with quoted context, types response, and sends",
    slug: "3-reply-to-sender",
    async run(d, fakeServer) {
      await d.tap({ css: 'button[aria-label*="Sprint Retrospective Notes"]', desc: "Sprint Retrospective thread" });
      await d.tap({ rootSelector: READER_TOP_BAR, css: 'button[title*="Reply (r)"]', desc: "Reply button" });
      await d.waitVisible({ css: ".slide-up-panel", desc: "composer panel" });
      await d.waitVisible({ css: 'input[value*="Re: Sprint Retrospective Notes"]', desc: "Re: subject" });
      await d.tap({ css: ".tiptap.ProseMirror", desc: "editor" });
      await d.fill({ css: ".tiptap.ProseMirror", desc: "editor" }, "Thanks Sarah, looks great! I will review the action items.");
      await d.tap({ role: "button", name: "Send", exact: true, desc: "Send button" });
      await d.waitCount({ css: ".slide-up-panel" }, 0);
      await waitPoll(() => fakeServer.state.sentEmails.length >= 1, "SMTP sentEmails >= 1");
    },
  },
  {
    num: 4,
    title: "4. Reply All: preserves all original recipients and CC addresses on reply",
    slug: "4-reply-all",
    async run(d, fakeServer) {
      await d.tap({ css: 'button[aria-label*="Quarterly Planning Sync"]', desc: "Quarterly Planning thread" });
      await d.tap({ rootSelector: READER_TOP_BAR, css: 'button[title*="Reply All (a)"]', desc: "Reply All button" });
      await d.waitVisible({ css: ".slide-up-panel", desc: "composer panel" });
      await d.waitVisible({ rootSelector: ".slide-up-panel", css: "span", hasText: "sarah@workplace.org", desc: "sarah chip" });
      await d.tap({ css: ".tiptap.ProseMirror", desc: "editor" });
      await d.fill({ css: ".tiptap.ProseMirror", desc: "editor" }, "Confirmed, see everyone at the sync.");
      await d.tap({ role: "button", name: "Send", exact: true, desc: "Send button" });
      await d.waitCount({ css: ".slide-up-panel" }, 0);
      await waitPoll(() => fakeServer.state.sentEmails.length >= 1, "SMTP sentEmails >= 1");
    },
  },
  {
    num: 5,
    title: "5. Forward Email: opens forward composer with 'Fwd:' subject prefix and quotes",
    slug: "5-forward-email",
    async run(d, fakeServer) {
      await d.tap({ css: 'button[aria-label*="Quarterly Client Growth Report"]', desc: "Client Growth thread" });
      await d.tap({ rootSelector: READER_TOP_BAR, css: 'button[title*="Forward (f)"]', desc: "Forward button" });
      await d.waitVisible({ css: ".slide-up-panel", desc: "composer panel" });
      await d.waitVisible({ css: 'input[value*="Fwd: Quarterly Client Growth Report"]', desc: "Fwd: subject" });
      await d.fill({ css: 'input[aria-label="To"]', desc: "To input" }, "manager@workplace.org");
      await d.press({ css: 'input[aria-label="To"]', desc: "To input" }, "Enter");
      await d.tap({ role: "button", name: "Send", exact: true, desc: "Send button" });
      await d.waitCount({ css: ".slide-up-panel" }, 0);
      await waitPoll(() => fakeServer.state.sentEmails.length >= 1, "SMTP sentEmails >= 1");
    },
  },
  {
    num: 6,
    title: "6. Archive Email: removes thread from Inbox toward Inbox Zero",
    slug: "6-archive-email",
    async run(d) {
      const threadTitle = "DevOps System Maintenance Notification";
      await d.waitVisible({ text: threadTitle, desc: threadTitle });
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await d.tap({ css: 'button[title*="Archive (e)"]', desc: "Archive button" });
      await d.waitCount({ text: threadTitle, desc: "removed from inbox" }, 0);
    },
  },
  {
    num: 7,
    title: "7. Delete / Trash Email: moves unwanted email from Inbox into Trash folder",
    slug: "7-delete-trash-email",
    async run(d) {
      const threadTitle = "Special Limited 50% Off Discount";
      await d.waitVisible({ text: threadTitle });
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Delete (#)"]', desc: "Delete button" });
      await d.waitCount({ text: threadTitle }, 0);
      await tapSidebarFolder(d, "Trash");
      await d.waitVisible({ text: threadTitle, desc: "visible in Trash" });
    },
  },
  {
    num: 8,
    title: "8. Star / Flag Important Email: marks thread with star and displays in Starred view",
    slug: "8-star-flag-important-email",
    async run(d) {
      const threadTitle = "Annual Tax Statement & Salary Slip";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await d.tap({ css: 'button[title*="Star (s)"]', desc: "Star button" });
      await d.waitVisible({ css: 'button[title*="Unstar (s)"]', desc: "Unstar button" });
      await tapSidebarFolder(d, "Starred");
      await d.waitVisible({ text: threadTitle, desc: "visible in Starred" });
    },
  },
  {
    num: 9,
    title: "9. Pin Urgent Thread: pins high-priority thread to the top of the email list",
    slug: "9-pin-urgent-thread",
    async run(d) {
      const threadTitle = "URGENT: Production Server Latency Alert";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Pin (p)"]', desc: "Pin button" });
      await openMobileActions(d);
      await d.waitVisible({ rootSelector: DIALOG_ROOT, css: 'button[title*="Unpin (p)"]', desc: "Unpin button" });
      if (await d.isVisible({ role: "dialog", name: "Message actions", exact: true })) {
        await d.tap({ rootSelector: DIALOG_ROOT, role: "button", name: "Close", exact: true, desc: "Close dialog" });
      }
      if (await d.isVisible({ css: 'button[title="Back to list"]', onlyVisible: true })) {
        await d.tap({ css: 'button[title="Back to list"]', onlyVisible: true, desc: "Back to list" });
      }
      await d.waitVisible({ text: "Other emails", desc: "Other emails divider" });
    },
  },
  {
    num: 10,
    title: "10. Search Emails: filters list by query keywords and isolates matching conversations",
    slug: "10-search-emails",
    async run(d) {
      const searchSpec: QuerySpec = { css: 'input[placeholder*="Search"]', desc: "Search input" };
      await d.tap(searchSpec);
      await d.fill(searchSpec, "Roadmap");
      await d.press(searchSpec, "Enter");
      await d.waitVisible({ text: "Q4 Product Roadmap & Vision", desc: "Roadmap thread" });
      await d.waitCount({ text: "Special Limited 50% Off Discount" }, 0);
      await d.waitVisible({ css: '[data-testid="search-results-badge"]', desc: "search results badge" });
      await d.tap({ css: 'button[aria-label="Clear search"]', desc: "Clear search" });
      await d.waitVisible({ text: "Special Limited 50% Off Discount", desc: "restored threads" });
    },
  },
  {
    num: 11,
    title: "11. Organize / Move to Folder: moves thread into user-created label folder",
    slug: "11-organize-move-to-folder",
    async run(d) {
      const threadTitle = "Client Alpha Contract Discussion";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Move to folder (v)"]', desc: "Move to folder" });
      await d.waitVisible({ css: '[role="listbox"]', desc: "Move listbox" });
      await d.tap({ rootSelector: '[role="listbox"]', css: "button", hasText: "Projects", desc: "Projects option" });
      await d.waitCount({ css: '[role="listbox"]' }, 0);
    },
  },
  {
    num: 12,
    title: "12. Mark as Unread: toggles an opened email back to unread status for later follow-up",
    slug: "12-mark-as-unread",
    async run(d) {
      const threadTitle = "Annual Benefits Enrollment Deadline";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title="Mark unread"]', desc: "Mark unread" });
      await openMobileActions(d);
      await d.waitVisible({ rootSelector: DIALOG_ROOT, css: 'button[title="Mark read"]', desc: "Mark read" });
    },
  },
  {
    num: 13,
    title: "13. Snooze Email: snoozes an email until tomorrow, temporarily removing it from Inbox",
    slug: "13-snooze-email",
    async run(d) {
      const threadTitle = "Weekly Book Club Suggestions";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Snooze (h)"]', desc: "Snooze" });
      await d.tap({ css: "button", hasText: "Tomorrow", desc: "Tomorrow preset" });
      await d.waitCount({ css: `button[aria-label*="${threadTitle}"]` }, 0);
      await d.waitCount({ css: "h1", hasText: threadTitle }, 0);
      await tapSidebarFolder(d, "Snoozed");
      await d.waitVisible({ css: `button[aria-label*="${threadTitle}"]`, desc: "snoozed thread" });
    },
  },
  {
    num: 14,
    title: "14. Schedule Send: sets a future delivery time for an outbound email",
    slug: "14-schedule-send",
    async run(d) {
      await d.tap({
        css: 'button[aria-label="Compose email"], button[aria-label="Compose"]',
        onlyVisible: true,
        desc: "Compose button",
      });
      await d.fill({ css: 'input[aria-label="To"]', desc: "To input" }, "team@workplace.org");
      await d.press({ css: 'input[aria-label="To"]', desc: "To input" }, "Enter");
      await d.fill({ css: 'input[placeholder="Subject"]', desc: "Subject" }, "Morning Standup Agenda");
      await d.tap({ role: "button", name: "Send later", exact: true, desc: "Send later" });
      await d.tap({ css: "button", hasText: "Tomorrow morning", desc: "Tomorrow morning" });
      await d.waitCount({ css: ".slide-up-panel" }, 0);
    },
  },
  {
    num: 15,
    title: "15. Auto-Save & Resume Draft: navigates to Drafts and resumes composing saved message",
    slug: "15-auto-save-resume-draft",
    async run(d) {
      await tapSidebarFolder(d, "Drafts");
      const draftTitle = "Draft Proposal for Q3 Campaign";
      await d.waitVisible({ text: draftTitle, desc: draftTitle });
      await d.tap({ text: draftTitle, desc: draftTitle });
      await d.waitVisible({ css: 'input[value="Draft Proposal for Q3 Campaign"]', desc: "draft subject" });
      await d.waitVisible({ css: "span", hasText: "marketing@workplace.org", desc: "draft recipient" });
      await d.tap({ rootSelector: ".slide-up-panel", role: "button", name: "More", exact: true, desc: "Composer More" });
      await d.tap({ rootSelector: ".slide-up-panel", css: "button", hasText: "Discard", desc: "Discard" });
      await d.waitVisible({ role: "dialog", name: "Discard this draft?", exact: true, desc: "Confirm discard dialog" });
      await sleep(SLOW_MO);
      await d.eval(`
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
        const confirm = dialogs.find(el => (el.textContent || '').includes('Discard this draft?'));
        if (!confirm) throw new Error('Discard confirmation dialog not found');
        const btn = Array.from(confirm.querySelectorAll('button')).find(b => (b.textContent || '').trim() === 'Discard draft');
        if (!btn) throw new Error('Discard draft confirm button not found');
        window.__iosTest.tapElement(btn);
      `);
      await d.waitCount({ css: ".slide-up-panel" }, 0);
    },
  },
  {
    num: 16,
    title: "16. Attach Files & Attachment Library: displays message attachments and centralized attachment browser",
    slug: "16-attach-files-attachment-library",
    async run(d) {
      await d.tap({ css: 'button[aria-label*="Financial Report Attached"]', desc: "Financial Report thread" });
      await d.waitVisible({ text: "Quarterly_Financial_Report.pdf", desc: "PDF attachment badge" });
      await tapSidebarFolder(d, "Attachments");
      await d.waitVisible({ text: "Quarterly_Financial_Report.pdf", desc: "PDF in Attachment Library" });
    },
  },
  {
    num: 17,
    title: "17. Calendar Invite & RSVP: detects .ics event and allows one-click Accept response",
    slug: "17-calendar-invite-rsvp",
    async run(d) {
      await d.tap({ css: 'button[aria-label*="Meeting: Design System Architecture Review"]', desc: "Meeting invite thread" });
      await d.waitVisible({ text: "Design System Architecture Review", onlyVisible: true, desc: "Invite title" });
      await d.waitVisible({ text: "Conference Room B", onlyVisible: true, desc: "Invite location" });
      await d.tap({ css: "button", hasText: "Accept", desc: "Accept button" });
      await d.waitVisible({ text: "Accepted", desc: "Accepted status" });
      await d.waitVisible({ text: "You accepted this invitation", desc: "Accepted confirmation" });
    },
  },
  {
    num: 18,
    title: "18. One-Click Unsubscribe: executes RFC 8058 one-click unsubscribe and auto-archives newsletter",
    slug: "18-one-click-unsubscribe",
    async run(d, fakeServer) {
      const threadTitle = "Weekly Retail Promotions & Discounts";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Unsubscribe"]', desc: "Unsubscribe" });
      await waitPoll(() => fakeServer.state.unsubscribes.length >= 1, "unsubscribes >= 1");
      await d.waitCount({ text: threadTitle }, 0);
    },
  },
  {
    num: 19,
    title: "19. Report Spam / Phishing Safety: displays auth failure warning and moves email to Spam",
    slug: "19-report-spam-phishing-safety",
    async run(d) {
      const threadTitle = "URGENT: Verify Your Bank Account Immediately";
      await d.tap({ css: `button[aria-label*="${threadTitle}"]`, desc: threadTitle });
      await d.waitVisible({ role: "heading", name: "Sender couldn’t be verified", exact: true, desc: "Auth warning heading" });
      await openMobileActions(d);
      await d.tap({ rootSelector: DIALOG_ROOT, css: 'button[title*="Report Spam (!)"]', desc: "Report Spam" });
      await d.waitCount({ text: threadTitle }, 0);
      await tapSidebarFolder(d, "Spam");
      await d.waitVisible({ text: threadTitle, desc: "visible in Spam" });
    },
  },
  {
    num: 20,
    title: "20. Multi-Select Bulk Actions: selects multiple threads and archives them simultaneously",
    slug: "20-multi-select-bulk-actions",
    async run(d, fakeServer) {
      const threadA = "Weekly Analytics Digest Vol 1";
      const threadB = "Weekly Analytics Digest Vol 2";
      await d.waitVisible({ css: `button[aria-label*="${threadA}"]` });
      await d.waitVisible({ css: `button[aria-label*="${threadB}"]` });
      await d.tap({ css: `button[aria-label*="${threadA}"] [role="checkbox"]`, desc: "checkbox A" });
      await d.tap({ css: `button[aria-label*="${threadB}"] [role="checkbox"]`, desc: "checkbox B" });
      await d.waitVisible({ text: "2 selected", desc: "2 selected bar" });
      await d.tap({ css: 'button[title="Archive selected"]', desc: "Archive selected" });
      await d.waitCount({ text: threadA }, 0);
      await d.waitCount({ text: threadB }, 0);
      await waitPoll(() => {
        const row = fakeServer.db
          .prepare(
            "SELECT COUNT(*) AS count FROM thread_labels WHERE account_id = 'acc-test-1' AND label_id = 'INBOX' AND thread_id IN (SELECT id FROM threads WHERE subject IN (?, ?))",
          )
          .get(threadA, threadB) as { count: number };
        return row.count === 0;
      }, "DB INBOX labels removed for both threads");
    },
  },
];

function parseSelection(arg?: string): Set<number> | null {
  if (!arg || arg === "all") return null;
  const set = new Set<number>();
  for (const part of arg.split(",")) {
    const p = part.trim();
    if (p.includes("-")) {
      const [a, b] = p.split("-").map((x) => parseInt(x.trim(), 10));
      if (!isNaN(a) && !isNaN(b)) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) set.add(i);
      }
    } else {
      const n = parseInt(p, 10);
      if (!isNaN(n)) set.add(n);
    }
  }
  return set;
}

interface ManifestEntry {
  num: number;
  title: string;
  status: "passed" | "failed";
  error?: string;
  jsErrors: Array<{ kind: string; message: string }>;
  nativeErrors: string[];
  file: string;
  screenshot: string;
  duration: number;
  width: number;
  height: number;
  codec: string;
  device: string;
  sha256: string;
}

function writeReport(entries: ManifestEntry[]) {
  const manifestPath = path.join(OUTPUT_DIR, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(entries, null, 2));
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const passed = entries.filter((e) => e.status === "passed").length;
  const withJsErrors = entries.filter((e) => e.jsErrors.length > 0).length;
  const withNativeErrors = entries.filter((e) => e.nativeErrors.length > 0).length;
  const cards = entries
    .map((e) => {
      const errs = [
        ...(e.error ? [`TEST ERROR: ${e.error}`] : []),
        ...e.jsErrors.map((j) => `[JS ${j.kind}] ${j.message}`),
        ...e.nativeErrors.map((n) => `[iOS] ${n}`),
      ];
      return `<article class="${e.status}"><h2>${esc(e.title)}</h2><p><strong>${esc(e.status.toUpperCase())}</strong> · ${e.duration.toFixed(1)}s · ${e.width}×${e.height} · JS errors: ${e.jsErrors.length} · Native errors: ${e.nativeErrors.length}</p>${errs.length ? `<pre class="errs">${esc(errs.join("\n"))}</pre>` : ""}<video controls preload="none" poster="${encodeURI(e.screenshot)}" src="${encodeURI(e.file)}"></video><p><a href="${encodeURI(e.file)}" download>Download MP4</a></p></article>`;
    })
    .join("");
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "index.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SuiteMail iOS storyboards</title><style>body{margin:0;padding:32px;background:#f4f7f5;color:#18372b;font:16px system-ui}main{max-width:1280px;margin:auto}h1{font-size:32px}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:24px}article{background:white;border:1px solid #dce7df;border-radius:16px;padding:20px}article.failed{border-color:#d93025;background:#fff8f7}h2{font-size:17px;min-height:64px}p{color:#55675b;font-size:14px}video{width:100%;max-height:600px;background:#edf2ee;border-radius:8px}pre.errs{background:#fff0ef;color:#a50e0e;padding:10px;border-radius:8px;font-size:12px;overflow:auto;max-height:180px;white-space:pre-wrap}a{color:#188038}</style><main><h1>SuiteMail on iOS Simulator (${esc(SIM.name)})</h1><p>${passed} of ${entries.length} scenarios passed · ${withJsErrors} with JS errors · ${withNativeErrors} with native log errors.</p><section>${cards}</section></main></html>`,
  );
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const selected = parseSelection(process.argv[2]);
  const list = selected ? STORYBOARDS.filter((s) => selected.has(s.num)) : STORYBOARDS;

  console.log(`\n=== SuiteMail iOS Simulator Storyboard Recorder ===`);
  console.log(`Simulator : ${SIM.name} (${SIM.udid})`);
  console.log(`Scenarios : ${list.map((s) => s.num).join(", ")}`);
  console.log(`Output    : ${OUTPUT_DIR}\n`);

  const fakeServer = new FakeServer(FAKE_SERVER_PORT);
  await fakeServer.start();

  const existingManifestPath = path.join(OUTPUT_DIR, "manifest.json");
  const manifestMap = new Map<number, ManifestEntry>();
  if (selected && fs.existsSync(existingManifestPath)) {
    try {
      for (const e of JSON.parse(fs.readFileSync(existingManifestPath, "utf8")) as ManifestEntry[]) {
        manifestMap.set(e.num, e);
      }
    } catch {
      // ignore
    }
  }

  const logPath = getAppLogPath();
  const driver = new IOSDriver();

  try {
    for (const sb of list) {
      fakeServer.reset();
      const filename = `storyboard-${sb.slug}.mp4`;
      const screenshotName = `storyboard-${sb.slug}.png`;
      const mp4Path = path.join(OUTPUT_DIR, filename);
      const pngPath = path.join(OUTPUT_DIR, screenshotName);
      if (fs.existsSync(mp4Path)) fs.unlinkSync(mp4Path);

      const logOffset = logPath && fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;

      process.stdout.write(`[${String(sb.num).padStart(2, "0")}/20] ${sb.title.split(":")[0]}... `);

      // Fresh app launch per storyboard
      try {
        execFileSync("xcrun", ["simctl", "terminate", SIM.udid, BUNDLE_ID], { stdio: "ignore" });
      } catch {
        // ignore if not running
      }
      execFileSync("xcrun", ["simctl", "launch", SIM.udid, BUNDLE_ID, "-SuiteMailDebugDriverPort", String(DRIVER_PORT)], {
        stdio: "ignore",
      });
      await waitForDriver();

      // Inject error capture + FakeServer fixture bridge
      const bridgeScript = `${HELPER_INIT_SCRIPT}\n${getElectronBridgeScript(FAKE_SERVER_PORT)}\n(() => {
        const fixtureBridge = window.supermail;
        fixtureBridge.isElectron = false;
        Object.defineProperty(window, 'supermail', {
          configurable: true,
          get: () => fixtureBridge,
          set: value => { window.__nativeSuiteMail = value; }
        });
      })();`;
      await driver.addInitScript(bridgeScript);
      await driver.goto("capacitor://localhost/#/mail/inbox");

      // Wait for app + fixture inbox to load before starting recording
      await driver.waitVisible({ css: "[data-app-content]", desc: "app content" }, 30_000);
      await driver.waitVisible({ text: "Team Welcome & Onboarding Guide", desc: "inbox welcome email" }, 20_000);

      // Start simulator video recording
      const recorder = spawn("xcrun", ["simctl", "io", SIM.udid, "recordVideo", "--codec=h264", "--force", mp4Path], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const recClosed = new Promise<void>((resolve) => recorder.once("exit", () => resolve()));
      await sleep(700);

      let status: "passed" | "failed" = "passed";
      let errorMsg: string | undefined;
      try {
        await sb.run(driver, fakeServer);
        await sleep(900);
      } catch (err: any) {
        status = "failed";
        errorMsg = err?.message || String(err);
      }

      // Capture final screenshot & stop video recording
      try {
        execFileSync("xcrun", ["simctl", "io", SIM.udid, "screenshot", pngPath], { stdio: "ignore" });
      } catch {
        // ignore
      }
      recorder.kill("SIGINT");
      await Promise.race([recClosed, sleep(5000)]);

      // Collect JS errors
      const jsErrors = (await driver.getErrors()).map(({ kind, message }) => ({ kind, message }));

      // Collect native iOS log errors/warnings emitted during this storyboard
      const nativeErrors: string[] = [];
      if (logPath && fs.existsSync(logPath)) {
        const buf = fs.readFileSync(logPath);
        if (buf.length > logOffset) {
          const delta = buf.subarray(logOffset).toString("utf8");
          for (const line of delta.split("\n")) {
            if (/\b(error|ERROR|fault|FAULT)\b/.test(line) && !line.includes("DebugStoryboardDriver")) {
              nativeErrors.push(line.trim());
            }
          }
        }
      }

      // Probe MP4
      let duration = 0;
      let width = 0;
      let height = 0;
      let codec = "";
      let sha256 = "";
      if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0) {
        try {
          const probe = JSON.parse(
            execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", mp4Path], {
              encoding: "utf8",
            }),
          );
          const video = probe.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
          if (video) {
            width = video.width;
            height = video.height;
            codec = video.codec_name;
          }
          duration = Number(probe.format?.duration || 0);
          sha256 = createHash("sha256").update(fs.readFileSync(mp4Path)).digest("hex");
        } catch {
          // ignore
        }
      }

      const entry: ManifestEntry = {
        num: sb.num,
        title: sb.title,
        status,
        ...(errorMsg ? { error: errorMsg } : {}),
        jsErrors,
        nativeErrors,
        file: filename,
        screenshot: screenshotName,
        duration,
        width,
        height,
        codec,
        device: `${SIM.name} (${SIM.udid})`,
        sha256,
      };
      manifestMap.set(sb.num, entry);

      const errSummary = [
        errorMsg ? `FAIL: ${errorMsg}` : "",
        jsErrors.length ? `jsErr=${jsErrors.length}` : "",
        nativeErrors.length ? `nativeErr=${nativeErrors.length}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      console.log(`${status.toUpperCase()} (${duration.toFixed(1)}s)${errSummary ? " — " + errSummary : ""}`);
    }
  } finally {
    await fakeServer.stop();
    try {
      execFileSync("xcrun", ["simctl", "terminate", SIM.udid, BUNDLE_ID], { stdio: "ignore" });
    } catch {
      // ignore
    }
  }

  const allEntries = Array.from(manifestMap.values()).sort((a, b) => a.num - b.num);
  writeReport(allEntries);

  const passed = allEntries.filter((e) => e.status === "passed").length;
  const failed = allEntries.length - passed;
  console.log(`\n=== Done: ${passed}/${allEntries.length} passed, ${failed} failed ===`);
  console.log(`Report: ${path.join(OUTPUT_DIR, "index.html")}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
