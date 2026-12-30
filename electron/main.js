import { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, nativeImage, globalShortcut, Notification, powerMonitor, safeStorage } from 'electron';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSupermailCore } from './loadAddon.js';
import { showStartupError } from './startupError.js';
import { setupUpdater, checkForUpdates, installUpdate } from './updater.js';
import { createStartupTelemetry } from './telemetry.js';
import { createCrashReporter } from './crashReporter.js';
import { createRendererSecurity, isExternalUrl } from './rendererSecurity.js';
import { invokeAppleModel } from './appleModel.js';
import { createProtonBridge, isEmbeddedProtonHost } from './protonBridge.js';
import { DESKTOP_NAME, createAutostart, createComposeShortcut, createDeferredShortcutRegistration, createMailtoQueue, backgroundWindow, cancelBackgrounding, queryGlobalShortcutPortal } from './desktopIntegration.js';
import { initSuiteMailMcp, mcpSettingsPath } from './mcp/ipc.js';
import { parseMcpCliInvocation, runMcpCliCommand } from './mcp/cli.js';

// Configure application name before resolving userData or acquiring the single-instance lock
app.name = 'SuiteMail';
if (typeof app.setName === 'function') {
  app.setName('SuiteMail');
}

if (process.env.SUITEMAIL_USER_DATA_DIR) {
  app.setPath('userData', process.env.SUITEMAIL_USER_DATA_DIR);
}

if (process.platform === 'linux') app.setDesktopName(DESKTOP_NAME);
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('com.suitemail.app');
}

// Avoid VPN / corporate proxy interception on local development ports
app.commandLine.appendSwitch('no-proxy-server');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isPackagedApp = app.isPackaged && !isDevMode();

let rustCore = null;
let mainWindow = null;
let splashWindow = null;
let tray = null;
let mcpController = null;
let isQuitting = false;

// 0. Check for `SuiteMail mcp` stdio bridge before acquiring the GUI single-instance lock
const { isMcpCli, launchArgs: mcpLaunchArgs } = parseMcpCliInvocation(process.argv, app.isPackaged);

let gotTheLock = false;
if (isMcpCli) {
  isQuitting = true;
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide();
  }
  const dataDir = app.getPath('userData');
  void runMcpCliCommand({
    dataDir,
    settingsPath: mcpSettingsPath(dataDir),
    execPath: process.execPath,
    launchArgs: mcpLaunchArgs,
    appName: 'SuiteMail',
  }).then((code) => app.exit(code)).catch((err) => {
    console.error(err);
    app.exit(1);
  });
} else {
  // 1. Single instance lock (bypassed only when running isolated test instances)
  gotTheLock = process.env.SUITEMAIL_ALLOW_MULTIPLE_INSTANCES === '1'
    ? true
    : app.requestSingleInstanceLock();
  if (!gotTheLock) {
    isQuitting = true;
    if (process.platform === 'darwin' && app.dock) {
      app.dock.hide();
    }
    app.quit();
  }
}

const appleModelExecutable = process.platform === 'darwin' && process.arch === 'arm64' &&
    Number.parseInt(process.getSystemVersion(), 10) >= 26
  ? (isPackagedApp
    ? path.join(process.resourcesPath, '..', 'Helpers', 'suitemail-apple-model')
    : path.join(__dirname, '..', 'build', 'macos', 'suitemail-apple-model'))
  : null;

const protonBridgeBinaryName = process.platform === 'win32'
  ? 'suitemail-proton-bridge.exe'
  : 'suitemail-proton-bridge';
const protonBridgeExecutable = isPackagedApp
  ? (process.platform === 'darwin'
    ? path.join(process.resourcesPath, '..', 'Helpers', protonBridgeBinaryName)
    : path.join(process.resourcesPath, 'proton-bridge', protonBridgeBinaryName))
  : path.join(__dirname, '..', 'build', 'proton-bridge', protonBridgeBinaryName);

const protonBridge = createProtonBridge({
  executable: protonBridgeExecutable,
  userDataDir: app.getPath('userData'),
  safeStorage,
});

const appIconPath = fs.existsSync(path.join(__dirname, '..', 'assets', 'icon.png'))
  ? path.join(__dirname, '..', 'assets', 'icon.png')
  : path.join(__dirname, 'icons', 'icon.png');

const STARTUP_TIMEOUT_MS = 30000;
let startupTimer = null;
let startupReady = false;
let startupErrorShown = false;
let startupErrorAbort = null;
const startupMarker = path.join(app.getPath('userData'), '.startup-ready');
const firstStartup = !fs.existsSync(startupMarker);
let startHidden = process.argv.includes('--hidden');
let pendingCompose = false;
let shortcutPortalSupport;
const activeMailNotifications = new Map();
const appFile = path.join(__dirname, '..', 'dist', 'index.html');
const preload = path.join(__dirname, 'preload.cjs');
const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:1420';
const rendererSecurity = createRendererSecurity({
  ipcMain,
  preload,
  appUrl: isDevMode() ? devUrl : pathToFileURL(appFile).href,
  openExternal: (url) => shell.openExternal(url),
});
const telemetry = createStartupTelemetry({
  userData: app.getPath('userData'),
  version: app.getVersion(),
  platform: process.platform,
  packaged: app.isPackaged && !isDevMode(),
});
const crashReporter = createCrashReporter({
  userData: app.getPath('userData'),
  version: app.getVersion(),
  platform: process.platform,
  packaged: app.isPackaged && !isDevMode(),
  isEnabled: () => telemetry.enabled,
});
if (gotTheLock && !isQuitting) {
  crashReporter.install(app);
  void crashReporter.uploadPending();
}
const autostart = createAutostart(app);
function showMainWindow() {
  startHidden = false;
  if (!mainWindow || mainWindow.isDestroyed() || isQuitting) return;
  cancelBackgrounding(mainWindow);
  if (mainWindow.isMinimized()) mainWindow.restore();
  // show() already activates a hidden window. On Wayland, avoid issuing a
  // second activation request that can consume/replace a one-use desktop token.
  if (mainWindow.isVisible()) mainWindow.focus();
  else mainWindow.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  // Flush after this turn so a second-instance mailto is delivered before
  // Wayland shortcut registration can reopen a consent dialog.
  shortcutRegistration.scheduleFlush();
}
const mailtoQueue = createMailtoQueue(process.argv, (url) => {
  showMainWindow();
  mainWindow?.webContents.send('supermail:open-url', url);
});
const composeShortcut = createComposeShortcut(globalShortcut, () => {
  showMainWindow();
  if (startupReady) mainWindow?.webContents.send('supermail:compose');
  else pendingCompose = true;
});
const shortcutRegistration = createDeferredShortcutRegistration(composeShortcut, () => startHidden);

function armStartupTimer() {
  clearTimeout(startupTimer);
  startupTimer = setTimeout(() => {
    reportStartupError('Startup has taken more than thirty seconds. The mail window has not become ready.');
  }, STARTUP_TIMEOUT_MS);
}

function reportStartupError(detail) {
  if (startupReady || startupErrorShown || isQuitting) return;
  startupErrorShown = true;
  clearTimeout(startupTimer);
  void telemetry.record('failed');
  console.error("[Startup]", detail);
  const abortController = new AbortController();
  startupErrorAbort = abortController;
  showStartupError({
    app, dialog, window: mainWindow,
    getParent: () => splashWindow || mainWindow,
    detail,
    signal: abortController.signal,
  }).then((action) => {
    if (startupErrorAbort === abortController) startupErrorAbort = null;
    startupErrorShown = false;
    if (action === 'dismissed' || startupReady || isQuitting) return;
    if (action === 'wait') {
      armStartupTimer();
      return;
    }
    if (action === 'restart') app.relaunch();
    isQuitting = true;
    app.quit();
  }).catch((err) => {
    if (startupErrorAbort === abortController) startupErrorAbort = null;
    startupErrorShown = false;
    console.error("[Startup] Could not show error:", err);
  });
}

if (gotTheLock && !isQuitting) {
  app.on('second-instance', (_event, argv) => {
    const hasMailto = argv.some(arg => typeof arg === 'string' && /^mailto:/i.test(arg));
    const wantsHidden = argv.includes('--hidden');
    mailtoQueue.push(argv);
    if (!hasMailto && !wantsHidden) showMainWindow();
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    mailtoQueue.push([url]);
  });
  app.on('activate', showMainWindow);
}

function isDevMode() {
  if (process.env.NODE_ENV === 'development') return true;
  if (process.env.NODE_ENV === 'production') return false;
  return Boolean(process.defaultApp || !fs.existsSync(path.join(process.resourcesPath, 'app.asar')));
}

const APPROVED_DIALOG_PATH_TTL_MS = 5 * 60 * 1000;
const approvedSavePaths = new Map();
const approvedOpenPaths = new Map();

function recordApprovedDialogPath(map, filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) return;
  const now = Date.now();
  for (const [k, exp] of map) {
    if (exp <= now) map.delete(k);
  }
  map.set(path.resolve(filePath), now + APPROVED_DIALOG_PATH_TTL_MS);
}

function hasApprovedDialogPath(map, resolvedPath, consume = false) {
  const exp = map.get(resolvedPath);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    map.delete(resolvedPath);
    return false;
  }
  if (consume) map.delete(resolvedPath);
  return true;
}

function isPathInsideDir(rootDir, candidatePath, forbidRoot = false) {
  const rel = path.relative(rootDir, candidatePath);
  if (forbidRoot && rel === '') return false;
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveFsPath(targetPath, options = {}) {
  const { allowApprovedSave = false, allowApprovedOpen = false, forbidRoot = false } = options;
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    throw new Error('Access denied: invalid path');
  }

  const rawUserData = path.resolve(app.getPath('userData'));
  let userDataRoot = rawUserData;
  try {
    userDataRoot = fs.realpathSync(rawUserData);
  } catch {
    // userData may not exist yet on first launch
  }

  if (path.isAbsolute(targetPath)) {
    const resolvedAbs = path.resolve(targetPath);
    if (allowApprovedSave && hasApprovedDialogPath(approvedSavePaths, resolvedAbs, true)) {
      return resolvedAbs;
    }
    if (allowApprovedOpen && hasApprovedDialogPath(approvedOpenPaths, resolvedAbs, false)) {
      return resolvedAbs;
    }
  }

  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(userDataRoot, targetPath);

  if (!isPathInsideDir(userDataRoot, resolved, forbidRoot)) {
    throw new Error('Access denied: path outside userData directory');
  }

  // Symlink-escape check: verify the nearest existing ancestor also resolves within userDataRoot.
  let probe = resolved;
  while (true) {
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      if (!isPathInsideDir(userDataRoot, realProbe, false)) {
        throw new Error('Access denied: symlink escapes userData directory');
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  return resolved;
}

function createTray() {
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  let icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    icon = nativeImage.createEmpty();
  } else {
    icon = icon.resize({ width: 16, height: 16 });
  }

  tray = new Tray(icon);
  tray.setToolTip('SuiteMail');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show SuiteMail',
      click: () => {
        showMainWindow();
      },
    },
    {
      label: 'Check for Mail',
      click: () => {
        mainWindow?.webContents.send('tray-check-mail');
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    title: 'SuiteMail',
    icon: appIconPath,
    width: 400,
    height: 300,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    center: true,
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const splashFile = path.join(__dirname, '..', 'splashscreen.html');
  if (fs.existsSync(splashFile)) {
    splashWindow.loadFile(splashFile);
  }
}

async function createMainWindow() {
  mainWindow = new BrowserWindow({
    title: 'SuiteMail',
    icon: appIconPath,
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false, // frameless window for SuiteMail custom TitleBar
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  rendererSecurity.protect(mainWindow.webContents);

  // Keep syncing in the background; Linux stays reachable without a tray.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      backgroundWindow(mainWindow, process.platform, Boolean(tray));
    }
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.control && !input.alt && !input.shift && input.key.toLowerCase() === 'q') {
      event.preventDefault();
      app.quit();
    }
  });

  const isDev = isDevMode();

  // Start the watchdog before navigation: a failed page never finishes loading.
  armStartupTimer();

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      reportStartupError(`The mail window could not load (${errorCode}: ${errorDescription}).`);
    }
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    reportStartupError(`The mail window stopped unexpectedly (${details.reason}).`);
  });
  mainWindow.webContents.on('preload-error', (_event, _preloadPath, error) => {
    reportStartupError(`SuiteMail could not load its desktop connection: ${error.message}`);
  });

  mainWindow.webContents.on('console-message', (event, ...args) => {
    const msg = typeof event === 'object' && event?.message !== undefined
      ? event.message
      : args[1] !== undefined
        ? args[1]
        : event;
    console.log('[Renderer]', msg);
  });

  if (isDev) {
    // Probe dev server readiness before loadURL to prevent Chromium socket hang
    let devServerReady = false;
    for (let attempt = 1; attempt <= 30; attempt++) {
      try {
        devServerReady = await new Promise((resolve) => {
          const req = http.get(devUrl, (res) => {
            resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 500);
          });
          req.on('error', () => resolve(false));
          req.setTimeout(800, () => {
            req.destroy();
            resolve(false);
          });
        });
      } catch {
        devServerReady = false;
      }

      if (devServerReady) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    try {
      await mainWindow.loadURL(devUrl);
    } catch (err) {
      reportStartupError(`The development server could not be loaded: ${err.message}`);
    }
  } else {
    mainWindow.loadFile(appFile)
      .catch((err) => reportStartupError(`The installed mail window could not be loaded: ${err.message}`));
  }
}

function openThreadWindow(threadId, accountId) {
  const isDev = isDevMode();
  const threadWin = new BrowserWindow({
    title: 'SuiteMail',
    icon: appIconPath,
    width: 800,
    height: 700,
    frame: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  rendererSecurity.protect(threadWin.webContents);

  const params = `?thread=${encodeURIComponent(threadId)}&account=${encodeURIComponent(accountId)}`;
  if (isDev) {
    threadWin.loadURL(new URL(params, devUrl).href);
  } else {
    threadWin.loadFile(appFile, {
      query: { thread: threadId, account: accountId },
    });
  }
}

app.whenReady().then(() => {
  // ESM imports can finish after Electron becomes ready. A losing second
  // instance must not create windows in an already-resolved ready callback.
  if (!gotTheLock || isQuitting) return;
  // 0. Set macOS dock icon
  if (process.platform === 'darwin' && app.dock) {
    const dockIcon = nativeImage.createFromPath(appIconPath);
    if (!dockIcon.isEmpty()) {
      app.dock.setIcon(dockIcon);
    }
  }

  // 1. Load Rust addon and initialize SQLite database in Rust
  try {
    rustCore = loadSupermailCore();
    const dbPath = path.join(app.getPath('userData'), 'suitemail.db');
    rustCore.initDatabase(dbPath);
    console.log(`[Main] SuperMail Rust core and SQLite DB initialized at ${dbPath}`);
  } catch (err) {
    console.error('[Main] Failed to initialize SuperMail Rust core:', err);
  }

  // 2. Setup System Tray
  try { createTray(); } catch (error) { console.warn('[Tray] Unavailable:', error); }

  // 3. Start Desktop MCP Server on launch (enabled by default; toggleable in Settings)
  mcpController = initSuiteMailMcp({
    ipcMain,
    rendererSecurity,
    getMainWindow: () => mainWindow,
    showMainWindow,
    dataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    cliPath: process.execPath,
    cliArgs: isPackagedApp ? ['mcp'] : [app.getAppPath(), 'mcp'],
  });
  void mcpController.ready.catch((err) => {
    console.warn('[MCP] Failed to initialize SuiteMail MCP server:', err);
  });

  // 4. Open splash and main windows
  if (!startHidden || mailtoQueue.hasPending()) createSplashWindow();
  createMainWindow();
  powerMonitor.on('resume', () => mainWindow?.webContents.send('supermail:system-resume'));

  // 5. Setup electron-updater
  setupUpdater(mainWindow);

});

app.on('will-quit', () => {
  if (gotTheLock && app.isReady()) globalShortcut.unregisterAll();
  mcpController?.shutdownSync();
  void mcpController?.shutdown();
});

app.on('before-quit', () => {
  clearTimeout(startupTimer);
  isQuitting = true;
  void protonBridge.stop();
  void mcpController?.shutdown();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // Keep running in tray unless explicit quit
  }
});

// ---------- IPC Handlers ----------

// Database queries forwarded directly into Rust
rendererSecurity.handle('db:select', async (_event, query, bindValues = []) => {
  if (!rustCore) throw new Error('Rust core not loaded');
  const res = rustCore.dbSelect(query, JSON.stringify(bindValues ?? []));
  return JSON.parse(res);
});

rendererSecurity.handle('db:execute', async (_event, query, bindValues = []) => {
  if (!rustCore) throw new Error('Rust core not loaded');
  const res = rustCore.dbExecute(query, JSON.stringify(bindValues ?? []));
  return JSON.parse(res);
});

// Native command dispatcher
rendererSecurity.handle('supermail:invoke', async (_event, cmd, args = {}) => {
  if (cmd === 'apple_model_status' || cmd === 'apple_model_generate') {
    return invokeAppleModel(appleModelExecutable, cmd, args);
  }
  if (cmd === 'close_splashscreen') {
    if (_event.sender !== mainWindow?.webContents) return undefined;
    const showTelemetryPrompt = !startupReady && args.hasConfiguredAccounts === true && telemetry.shouldPrompt;
    startupReady = true;
    clearTimeout(startupTimer);
    if (startupErrorAbort) {
      startupErrorAbort.abort();
      startupErrorAbort = null;
    }
    startupErrorShown = false;
    void telemetry.record('ready');
    if (firstStartup) {
      try { fs.writeFileSync(startupMarker, 'ready\n', { mode: 0o600 }); }
      catch (error) { console.warn('[Startup] Could not save startup state:', error.message); }
    }
    if (splashWindow) {
      splashWindow.close();
      splashWindow = null;
    }
    if (startHidden && !mailtoQueue.hasPending() && !pendingCompose) backgroundWindow(mainWindow, process.platform, Boolean(tray));
    else if (!mailtoQueue.hasPending()) showMainWindow();
    mailtoQueue.ready();
    if (pendingCompose) {
      pendingCompose = false;
      mainWindow?.webContents.send('supermail:compose');
    }
    return showTelemetryPrompt;
  }

  if (cmd === 'get_autostart') return autostart.get();
  if (cmd === 'set_autostart') {
    if (typeof args.enabled !== 'boolean') throw new Error('Expected an enabled boolean');
    return autostart.set(args.enabled);
  }
  if (cmd === 'register_compose_shortcut') {
    const ozone = app.commandLine.getSwitchValue('ozone-platform');
    if (process.platform === 'linux' && ozone !== 'x11' && (ozone === 'wayland' || process.env.WAYLAND_DISPLAY)) {
      shortcutPortalSupport ??= queryGlobalShortcutPortal();
      if (await shortcutPortalSupport === false) {
        throw new Error('This desktop does not provide global shortcuts on Wayland. Use GNOME 48 or newer, a compatible KDE desktop, or launch SuiteMail with --ozone-platform=x11.');
      }
    }
    return shortcutRegistration.request(args.shortcut);
  }
  if (cmd === 'unregister_compose_shortcut') return shortcutRegistration.cancel();
  if (cmd === 'get_app_version') return app.getVersion();
  if (cmd === 'get_startup_telemetry') return telemetry.enabled;
  if (cmd === 'set_startup_telemetry') {
    const enabled = telemetry.setEnabled(args.enabled);
    if (enabled) void crashReporter.uploadPending();
    return enabled;
  }
  if (cmd === 'record_breadcrumb') {
    crashReporter.recordBreadcrumb(args.category, args.detail);
    return true;
  }
  if (cmd === 'report_js_error') {
    crashReporter.recordJsError(args.summary, args.stack);
    return true;
  }
  if (cmd === 'is_debug_build') return !app.isPackaged || isDevMode();
  if (cmd === 'trigger_test_crash') return crashReporter.triggerTestCrash();
  if (cmd === 'show_main_window') return showMainWindow();
  if (cmd === 'show_grouped_mail_notification') {
    if (process.env.SUITEMAIL_DISABLE_NOTIFICATIONS === '1') return false;
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || !Notification.isSupported()) return false;
    const { title, body, group, groupTitle, accountId, threadId } = args;
    // When posting a grouped account summary (no threadId), replace any earlier
    // summary notification for the same account so summaries never stack.
    if (accountId && !threadId) {
      for (const [existing, meta] of [...activeMailNotifications.entries()]) {
        if (meta?.accountId === accountId && !meta?.threadId) {
          activeMailNotifications.delete(existing);
          try { existing.close(); } catch { /* ignore */ }
        }
      }
    }
    return new Promise((resolve) => {
      const notification = new Notification({
        title,
        body,
        icon: process.platform === 'win32' ? appIconPath : undefined,
        groupId: group ?? `mail:${randomUUID()}`,
        groupTitle,
        subtitle: groupTitle !== title ? groupTitle : undefined,
      });
      // Keep click handlers alive after the banner moves into the notification center.
      activeMailNotifications.set(notification, { accountId, threadId });
      if (activeMailNotifications.size > 200) {
        activeMailNotifications.delete(activeMailNotifications.keys().next().value);
      }
      notification.once('click', () => {
        activeMailNotifications.delete(notification);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('supermail:mail-notification-opened', { accountId, threadId });
        }
      });
      notification.on('close', ({ reason } = {}) => {
        if (reason !== 'timedOut' && reason !== 'applicationHidden') activeMailNotifications.delete(notification);
      });
      notification.once('failed', () => {
        activeMailNotifications.delete(notification);
        resolve(false);
      });
      notification.once('show', () => resolve(true));
      notification.show();
    });
  }

  if (cmd === 'clear_thread_notifications') {
    const accountId = typeof args?.accountId === 'string' ? args.accountId.trim() : '';
    const threadId = typeof args?.threadId === 'string' ? args.threadId.trim() : '';
    if (!accountId || !threadId) return 0;
    let cleared = 0;
    for (const [notification, meta] of [...activeMailNotifications.entries()]) {
      if (meta?.accountId === accountId && meta?.threadId === threadId) {
        activeMailNotifications.delete(notification);
        try {
          notification.close();
        } catch {
          // Ignore notifications that are already closed.
        }
        cleared += 1;
      }
    }
    return cleared;
  }

  if (cmd === 'clear_account_notifications') {
    const accountId = typeof args?.accountId === 'string' ? args.accountId.trim() : '';
    if (!accountId) return 0;
    let cleared = 0;
    for (const [notification, meta] of [...activeMailNotifications.entries()]) {
      if (meta?.accountId === accountId) {
        activeMailNotifications.delete(notification);
        try {
          notification.close();
        } catch {
          // Ignore notifications that are already closed.
        }
        cleared += 1;
      }
    }
    return cleared;
  }

  if (cmd === 'set_tray_tooltip') {
    if (tray && args.tooltip) tray.setToolTip(args.tooltip);
    return undefined;
  }

  if (cmd === 'open_devtools') {
    mainWindow?.webContents.openDevTools();
    return undefined;
  }

  if (cmd === 'check_for_updates') {
    return await checkForUpdates();
  }

  if (cmd === 'install_update') {
    await installUpdate();
    return undefined;
  }

  if (cmd === 'proton_available') {
    return protonBridge.isAvailable();
  }
  if (cmd === 'proton_login' || cmd === 'proton_remove' || cmd === 'proton_status' || cmd === 'proton_repair') {
    return await protonBridge.invoke(cmd.slice('proton_'.length), args ?? {});
  }

  let forwardedArgs = args ?? {};
  if (
    (cmd.startsWith('imap_') || cmd.startsWith('smtp_')) &&
    forwardedArgs?.config &&
    isEmbeddedProtonHost(forwardedArgs.config.host)
  ) {
    const resolvedConfig = await protonBridge.configure(forwardedArgs.config, cmd.startsWith('smtp_'));
    forwardedArgs = { ...forwardedArgs, config: resolvedConfig };
  }

  if (!rustCore) throw new Error('Rust core not loaded');
  const res = await rustCore.invoke(cmd, JSON.stringify(forwardedArgs));
  return JSON.parse(res);
});

// Window controls
rendererSecurity.handle('feedback:captureScreenshot', async (event) => {
  const image = await event.sender.capturePage();
  return image.toDataURL();
});

rendererSecurity.handle('window:minimize', () => mainWindow?.minimize());
rendererSecurity.handle('window:toggleMaximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
rendererSecurity.handle('window:close', () => backgroundWindow(mainWindow, process.platform, Boolean(tray)));
rendererSecurity.handle('window:openThread', (_event, threadId, accountId) => openThreadWindow(threadId, accountId));

// Filesystem operations (strictly confined to app userData, plus dialog-approved paths for save/open)
rendererSecurity.handle('fs:mkdir', async (_event, dir, options) => {
  const fullPath = resolveFsPath(dir);
  await fs.promises.mkdir(fullPath, { recursive: options?.recursive ?? true });
});

rendererSecurity.handle('fs:writeFile', async (_event, file, data) => {
  const fullPath = resolveFsPath(file, { allowApprovedSave: true });
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, Buffer.from(data));
});

rendererSecurity.handle('fs:readFile', async (_event, file) => {
  const fullPath = resolveFsPath(file, { allowApprovedOpen: true });
  const buf = await fs.promises.readFile(fullPath);
  return new Uint8Array(buf);
});

rendererSecurity.handle('fs:readTextFile', async (_event, file) => {
  const fullPath = resolveFsPath(file, { allowApprovedOpen: true });
  return await fs.promises.readFile(fullPath, 'utf-8');
});

rendererSecurity.handle('fs:writeTextFile', async (_event, file, text) => {
  const fullPath = resolveFsPath(file);
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, text, 'utf-8');
});

rendererSecurity.handle('fs:remove', async (_event, targetPath, options) => {
  const fullPath = resolveFsPath(targetPath, { forbidRoot: true });
  await fs.promises.rm(fullPath, { recursive: options?.recursive ?? true, force: true });
});

rendererSecurity.handle('fs:exists', async (_event, targetPath) => {
  const fullPath = resolveFsPath(targetPath);
  return fs.existsSync(fullPath);
});

// Dialogs & Shell
rendererSecurity.handle('dialog:save', async (_event, options) => {
  const res = await dialog.showSaveDialog(mainWindow, options);
  if (!res.canceled && res.filePath) {
    recordApprovedDialogPath(approvedSavePaths, res.filePath);
    return res.filePath;
  }
  return null;
});

rendererSecurity.handle('dialog:open', async (_event, options) => {
  const res = await dialog.showOpenDialog(mainWindow, options);
  if (!res.canceled && Array.isArray(res.filePaths)) {
    for (const fp of res.filePaths) {
      recordApprovedDialogPath(approvedOpenPaths, fp);
    }
    return res.filePaths;
  }
  return [];
});

rendererSecurity.handle('shell:openExternal', async (_event, url) => {
  if (!isExternalUrl(url)) throw new Error('Unsupported external URL');
  await shell.openExternal(url);
});
