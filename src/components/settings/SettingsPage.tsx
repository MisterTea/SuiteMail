import { AccountNotificationSettings } from "./AccountNotificationSettings";
import { ImageAllowlistSettings, AddTrustedSenderForm } from "./ImageAllowlistSettings";
import { isElectron, platformInvoke, platformOpenUrl } from "@/platform";
import { requestMailNotificationPermission } from "@/services/notifications/notificationManager";
import {
  areMailboxNotificationsEnabled,
  getMailboxNotificationFilters,
  setMailboxNotificationSetting,
  type MailboxNotificationSetting,
} from "@/services/notifications/notificationPreferences";
import {
  COMPOSING_DEFAULTS,
  getMailboxComposingSetting,
  SEND_CHECKS,
  setMailboxComposingSetting,
  type ComposingSetting,
} from "@/services/db/mailboxComposingSettings";
import { isAndroidAiRuntime, isAndroidEmulator, resolveOllamaServerUrl } from "@/services/ai/androidHostAi";
import { SandboxAccountSettings } from "./SandboxAccountSettings";
import { AiCoreSettings } from "./AiCoreSettings";
import { MediaPipeSettings } from "./MediaPipeSettings";
import { AppleIntelligenceSettings } from "./AppleIntelligenceSettings";
import { AndroidBackgroundSyncSettings } from "./AndroidBackgroundSyncSettings";
import { MobileGmailPushSettings } from "./MobileGmailPushSettings";
import { exportDiagnosticLogs, isVerboseLogcatEnabled, setVerboseLogcatEnabled } from "@/services/diagnostics/diagnosticLogs";
import { useNativePhone } from "@/hooks/useNativePhone";
import { useScrollReset } from "@/hooks/useScrollReset";
import { Capacitor } from "@capacitor/core";
import { useState, useEffect, useCallback, useRef } from "react";
import { useParams } from "@tanstack/react-router";
import { useUIStore } from "@/stores/uiStore";
import { navigateToLabel, navigateToSettings } from "@/router/navigate";
import { hasMailAccount, useAccountStore, type Account } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";
import { getSetting, setSetting, getSecureSetting, setSecureSetting } from "@/services/db/settings";
import {
  loadMailboxAiSettings,
  setMailboxAiBoolean,
  setMailboxAutoArchiveCategories,
  type MailboxAiSettings as MailboxAiSettingsState,
} from "@/services/ai/mailboxAiSettings";
import { PROVIDER_MODELS, type AiProvider } from "@/services/ai/types";
import { supportsDesktopAppleIntelligence } from "@/services/ai/providers/appleProvider";
import { DEFAULT_PI_SERVER_URL, loadPiServerUrl, piServerPort } from "@/services/ai/llamaServer";
import { deleteAccount, getAccount, getAllAccounts, type DbAccount } from "@/services/db/accounts";
import { clearFailedOperations, getFailedOpsCount, getPendingOpsCount, retryFailedOperations } from "@/services/db/pendingOperations";
import { removeClient, reauthorizeAccount, getEnvGmailCredentials } from "@/services/gmail/tokenManager";
import { triggerSync, forceFullSync } from "@/services/gmail/syncManager";
import { getMailboxSyncPeriod, setMailboxSyncPeriod } from "@/services/sync/mailboxSyncPeriod";
import {
  defaultShowFoldersForProvider,
  getMailboxShowFolders,
  setMailboxShowFolders,
} from "@/services/sync/mailboxFolderVisibility";
import { AddMicrosoftAccount, type MicrosoftReconnect } from "@/components/accounts/AddMicrosoftAccount";
import {
  registerComposeShortcut,
  getCurrentShortcut,
  getComposeShortcutError,
  DEFAULT_SHORTCUT,
} from "@/services/globalShortcut";
import {
  ArrowLeft,
  Bug,
  RefreshCw,
  Settings,
  PenLine,
  Bell,
  Tag,
  Filter,
  Users,
  UserCircle,
  Keyboard,
  Sparkles,
  Check,
  Mail,
  Info,
  ExternalLink,
  Github,
  Scale,
  Download,
  ChevronUp,
  ChevronDown,
  RotateCcw,
  type LucideIcon,
} from "lucide-react";
import { SignatureEditor } from "./SignatureEditor";
import { TemplateEditor } from "./TemplateEditor";
import { FilterEditor } from "./FilterEditor";
import { LabelEditor } from "./LabelEditor";
import { ContactEditor } from "./ContactEditor";
import { SubscriptionManager } from "./SubscriptionManager";
import { SmartFolderEditor } from "./SmartFolderEditor";
import { QuickStepEditor } from "./QuickStepEditor";
import { SmartLabelEditor } from "./SmartLabelEditor";
import { MetadataHistorySettings } from "./MetadataHistorySettings";
import { MessageTopBarSettings } from "./MessageTopBarSettings";
import { SettingsTray } from "./SettingsTray";
import { SHORTCUTS, getDefaultKeyMap } from "@/constants/shortcuts";
import { useShortcutStore } from "@/stores/shortcutStore";
import { COLOR_THEMES } from "@/constants/themes";
import { getSettingsGroup, SETTINGS_GROUPS } from "@/constants/settingsGroups";
import {
  getAliasesForAccount,
  setDefaultAlias,
  mapDbAlias,
  type SendAsAlias,
} from "@/services/db/sendAsAliases";
import { ALL_NAV_ITEMS } from "@/components/layout/Sidebar";
import type { SidebarNavItem } from "@/stores/uiStore";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { TextField } from "@/components/ui/TextField";
import appIcon from "@/assets/icon.png";
import { getActiveProviderName, clearProviderClients, isAiAvailable } from "@/services/ai/providerManager";
import { testConnection } from "@/services/ai/aiService";
import { getAvailableUpdate, checkForUpdateNow, installUpdate } from "@/services/updateManager";
import { getBundleRules, setBundleRule } from "@/services/db/bundleRules";

type SettingsTab = "general" | "compose" | "mailbox-general" | "notifications" | "composing" | "labels" | "mail-rules" | "people" | "accounts" | "shortcuts" | "ai" | "mailbox-ai" | "about" | "developer";

const tabs: { id: SettingsTab; label: string; icon: LucideIcon }[] = [
  { id: "general", label: "General", icon: Settings },
  { id: "compose", label: "Compose", icon: PenLine },
  { id: "mailbox-general", label: "General", icon: Settings },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "composing", label: "Composing", icon: PenLine },
  { id: "labels", label: "Labels", icon: Tag },
  { id: "mail-rules", label: "Mail Rules", icon: Filter },
  { id: "people", label: "People", icon: Users },
  { id: "accounts", label: "Accounts", icon: UserCircle },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
  { id: "ai", label: "AI", icon: Sparkles },
  { id: "mailbox-ai", label: "AI", icon: Sparkles },
  { id: "about", label: "About", icon: Info },
  { id: "developer", label: "Developer", icon: Bug },
];

export function SettingsPage() {
  const androidMobile = useNativePhone();
  const android = Capacitor.getPlatform() === "android";
  const ios = Capacitor.getPlatform() === "ios";
  const theme = useUIStore((s) => s.theme);
  const setTheme = useUIStore((s) => s.setTheme);
  const readingPanePosition = useUIStore((s) => s.readingPanePosition);
  const setReadingPanePosition = useUIStore((s) => s.setReadingPanePosition);
  const emailDensity = useUIStore((s) => s.emailDensity);
  const setEmailDensity = useUIStore((s) => s.setEmailDensity);
  const fontScale = useUIStore((s) => s.fontScale);
  const setFontScale = useUIStore((s) => s.setFontScale);
  const colorTheme = useUIStore((s) => s.colorTheme);
  const setColorTheme = useUIStore((s) => s.setColorTheme);
  const inboxViewMode = useUIStore((s) => s.inboxViewMode);
  const setInboxViewMode = useUIStore((s) => s.setInboxViewMode);
  const reduceMotion = useUIStore((s) => s.reduceMotion);
  const setReduceMotion = useUIStore((s) => s.setReduceMotion);
  const accounts = useAccountStore((s) => s.accounts);
  const removeAccountFromStore = useAccountStore((s) => s.removeAccount);
  const [isDebugBuild, setIsDebugBuild] = useState(false);
  const [testCrashError, setTestCrashError] = useState<string | null>(null);
  const { tab } = useParams({ strict: false }) as { tab?: string };
  const mobileNative = android || ios;
  const activeTab = (
    tab && tabs.some((t) => t.id === tab) && (tab !== "shortcuts" || !mobileNative)
      ? tab
      : "general"
  ) as SettingsTab;
  const scrollRef = useScrollReset(activeTab);
  const settingsGroup = getSettingsGroup(activeTab);
  const visibleTabs = tabs.filter(
    (item) =>
      getSettingsGroup(item.id) === settingsGroup &&
      (item.id !== "shortcuts" || !mobileNative),
  );
  const setActiveTab = (t: SettingsTab) => navigateToSettings(t);
  const [lastSync, setLastSync] = useState<Record<string, number | null>>({});
  useEffect(() => {
    if (!ios || activeTab !== "mailbox-general") return;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void getAllAccounts().then((rows) => {
        if (revision === request) setLastSync(Object.fromEntries(rows.map((account) => [account.id, account.last_sync_at])));
      }).catch(() => {});
    };
    refresh();
    window.addEventListener("suitemail-sync-done", refresh);
    return () => { revision++; window.removeEventListener("suitemail-sync-done", refresh); };
  }, [ios, activeTab, accounts]);
  const activeAccountId = useAccountStore((state) => state.activeAccountId);
  const activeMailbox = accounts.find((account) => account.id === activeAccountId && account.provider !== "caldav");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [apiSettingsSaved, setApiSettingsSaved] = useState(false);
  const [microsoftReconnect, setMicrosoftReconnect] = useState<MicrosoftReconnect | null>(null);
  const [blockRemoteImages, setBlockRemoteImages] = useState(true);
  const [startupTelemetry, setStartupTelemetry] = useState<boolean | null>(null);
  const [startupTelemetryError, setStartupTelemetryError] = useState(false);
  const [exportingLogs, setExportingLogs] = useState(false);
  const [logExportMessage, setLogExportMessage] = useState<string | null>(null);
  const [verboseLogcat, setVerboseLogcat] = useState(() => isVerboseLogcatEnabled());
  const [phishingDetectionEnabled, setPhishingDetectionEnabled] = useState(true);
  const [phishingSensitivity, setPhishingSensitivity] = useState<"low" | "default" | "high">("default");
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const desktopApple = supportsDesktopAppleIntelligence();
  const [aiProvider, setAiProvider] = useState<AiProvider>(desktopApple ? "apple" : "ollama");
  const [providerReady, setProviderReady] = useState<boolean | null>(null);
  const [mailboxPendingRemoval, setMailboxPendingRemoval] = useState<Account | null>(null);
  const [claudeApiKey, setClaudeApiKey] = useState("");
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [copilotApiKey, setCopilotApiKey] = useState("");
  const [androidEmulator, setAndroidEmulator] = useState(false);
  const [ollamaServerUrl, setOllamaServerUrl] = useState("http://localhost:11434");
  const [ollamaModel, setOllamaModel] = useState("llama3.2");
  const [piServerUrl, setPiServerUrl] = useState(DEFAULT_PI_SERVER_URL);
  const [piModel, setPiModel] = useState("gemma-4-e4b");
  const [isAndroidPlatform, setIsAndroidPlatform] = useState(false);
  const [claudeModel, setClaudeModel] = useState("claude-haiku-4-5-20251001");
  const [openaiModel, setOpenaiModel] = useState("gpt-4o-mini");
  const [geminiModel, setGeminiModel] = useState("gemini-2.5-flash-preview-05-20");
  const [copilotModel, setCopilotModel] = useState("openai/gpt-4o-mini");
  const [aiKeySaved, setAiKeySaved] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<"success" | "fail" | null>(null);
  const [cacheMaxMb, setCacheMaxMb] = useState("500");
  const [cacheSizeMb, setCacheSizeMb] = useState<number | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [reauthStatus, setReauthStatus] = useState<Record<string, "idle" | "authorizing" | "done" | "error">>({});
  const [exportStatus, setExportStatus] = useState<Record<string, "idle" | "exporting" | "done" | "error">>({});
  const [pgpIdentity, setPgpIdentity] = useState<{ publicKey: string; fingerprint: string } | null>(null);
  const [pgpCopied, setPgpCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function detectDebugBuild() {
      if (android || ios || isElectron()) {
        try {
          const debug = await platformInvoke<boolean>("is_debug_build");
          if (!cancelled) setIsDebugBuild(debug === true);
        } catch {
          if (!cancelled) setIsDebugBuild(false);
        }
      } else if (!cancelled) {
        setIsDebugBuild(import.meta.env.DEV);
      }
    }
    void detectDebugBuild();
    return () => { cancelled = true; };
  }, [android, ios]);

  // Load settings from DB
  useEffect(() => {
    async function load() {
      let envCredentials: { clientId: string; clientSecret: string } | undefined;
      try {
        envCredentials = getEnvGmailCredentials();
      } catch (err) {
        console.error(err);
      }
      if (envCredentials) {
        setClientId(envCredentials.clientId);
        setClientSecret(envCredentials.clientSecret);
      } else {
        const id = await getSetting("google_client_id");
        setClientId(id || "");
        const secret = await getSecureSetting("google_client_secret");
        setClientSecret(secret ?? "");
      }
      const blockImg = await getSetting("block_remote_images");
      setBlockRemoteImages(blockImg !== "false");
      const phishingEnabled = await getSetting("phishing_detection_enabled");
      setPhishingDetectionEnabled(phishingEnabled !== "false");
      const phishingSens = await getSetting("phishing_sensitivity");
      if (phishingSens === "low" || phishingSens === "high") setPhishingSensitivity(phishingSens);

      // Load autostart state
      if (isElectron()) {
        try { setAutostartEnabled(await platformInvoke<boolean>("get_autostart")); }
        catch (error) { setAutostartError(String(error)); }
      }
      if (android || ios || isElectron()) {
        try { setStartupTelemetry(await platformInvoke<boolean>("get_startup_telemetry")); }
        catch { setStartupTelemetryError(true); }
      }

      // Load AI settings
      setIsAndroidPlatform(isAndroidAiRuntime());

      const emulator = await isAndroidEmulator();
      setAndroidEmulator(emulator);
      const provider = await getActiveProviderName();
      setAiProvider(provider);
      setProviderReady(await isAiAvailable().catch(() => false));
      const ollamaUrl = await getSetting("ollama_server_url");
      setOllamaServerUrl(await resolveOllamaServerUrl(ollamaUrl));
      const ollamaModelVal = await getSetting("ollama_model");
      if (ollamaModelVal) setOllamaModel(ollamaModelVal);
      setPiServerUrl(await loadPiServerUrl());
      const piModelVal = await getSetting("pi_model");
      if (piModelVal) setPiModel(piModelVal);
      const claudeModelVal = await getSetting("claude_model");
      if (claudeModelVal) setClaudeModel(claudeModelVal);
      const openaiModelVal = await getSetting("openai_model");
      if (openaiModelVal) setOpenaiModel(openaiModelVal);
      const geminiModelVal = await getSetting("gemini_model");
      if (geminiModelVal) setGeminiModel(geminiModelVal);
      const aiKey = await getSecureSetting("claude_api_key");
      setClaudeApiKey(aiKey ?? "");
      const oaiKey = await getSecureSetting("openai_api_key");
      setOpenaiApiKey(oaiKey ?? "");
      const gemKey = await getSecureSetting("gemini_api_key");
      setGeminiApiKey(gemKey ?? "");
      const copKey = await getSecureSetting("copilot_api_key");
      setCopilotApiKey(copKey ?? "");
      const copilotModelVal = await getSetting("copilot_model");
      if (copilotModelVal) setCopilotModel(copilotModelVal);

      // Load cache settings
      const cacheMax = await getSetting("attachment_cache_max_mb");
      setCacheMaxMb(cacheMax ?? "500");
      try {
        const { getCacheSize } = await import("@/services/attachments/cacheManager");
        const size = await getCacheSize();
        setCacheSizeMb(Math.round(size / (1024 * 1024) * 10) / 10);
      } catch {
        // cache manager may not be available
      }

      // Load OpenPGP identity from global settings / service
      try {
        const { getPgpIdentity } = await import("@/services/crypto/pgpService");
        const ident = await getPgpIdentity();
        if (ident) {
          setPgpIdentity({
            publicKey: ident.armored_public_key,
            fingerprint: ident.fingerprint,
          });
        }
      } catch {
        // PGP not initialized yet
      }
    }
    load();
  }, []);

  useEffect(() => {
    let active = true;
    isAiAvailable()
      .then((ready) => { if (active) setProviderReady(ready); })
      .catch(() => { if (active) setProviderReady(false); });
    return () => { active = false; };
  }, [aiProvider, claudeApiKey, openaiApiKey, geminiApiKey, copilotApiKey, ollamaServerUrl]);

  const handleSaveApiSettings = useCallback(async () => {
    const trimmedId = clientId.trim();
    if (trimmedId) {
      await setSetting("google_client_id", trimmedId);
    }
    const trimmedSecret = clientSecret.trim();
    if (trimmedSecret) {
      await setSecureSetting("google_client_secret", trimmedSecret);
    }
    setApiSettingsSaved(true);
    setTimeout(() => setApiSettingsSaved(false), 2000);
  }, [clientId, clientSecret]);

  const handleAutostartToggle = useCallback(async () => {
    setAutostartError(null);
    try {
      if (!isElectron()) throw new Error("Launch at login is available in the desktop app.");
      setAutostartEnabled(await platformInvoke<boolean>("set_autostart", { enabled: !autostartEnabled }));
    } catch (error) { setAutostartError(error instanceof Error ? error.message : String(error)); }
  }, [autostartEnabled]);

  const handleRemoveAccount = useCallback(
    async (accountId: string) => {
      const removedAccount = useAccountStore.getState().accounts.find((a) => a.id === accountId);
      const isMailbox = removedAccount?.provider !== "caldav";
      removeClient(accountId);
      await deleteAccount(accountId);
      removeAccountFromStore(accountId);
      if (Capacitor.getPlatform() === "android" || Capacitor.getPlatform() === "ios") {
        void import("@/services/gmail/mobileGmailPush").then(push => push.setGmailPushEnabled(accountId, false)).catch(() => {});
      }
      if (isMailbox) {
        useThreadStore.getState().selectThread(null);
        navigateToLabel("inbox");
        if (!hasMailAccount(useAccountStore.getState().accounts)) {
          window.dispatchEvent(new CustomEvent("suitemail-open-add-account"));
        }
      }
    },
    [removeAccountFromStore],
  );

  const handleReauthorizeAccount = useCallback(
    async (accountId: string, email: string, provider?: string) => {
      setReauthStatus((prev) => ({ ...prev, [accountId]: "authorizing" }));
      try {
        if (provider === "msgraph") {
          const account = await getAccount(accountId);
          if (!account || account.provider !== "msgraph") throw new Error("This Microsoft mailbox is unavailable.");
          setMicrosoftReconnect({ id: accountId, email, provider, tenant: account.oauth_tenant, clientId: account.oauth_client_id });
          setReauthStatus((prev) => ({ ...prev, [accountId]: "idle" }));
          return;
        }
        await reauthorizeAccount(accountId, email);
        if (ios) void triggerSync([accountId]);
        setReauthStatus((prev) => ({ ...prev, [accountId]: "done" }));
        setTimeout(() => {
          setReauthStatus((prev) => ({ ...prev, [accountId]: "idle" }));
        }, 3000);
      } catch (err) {
        console.error("Re-authorization failed:", err);
        setReauthStatus((prev) => ({ ...prev, [accountId]: "error" }));
        setTimeout(() => {
          setReauthStatus((prev) => ({ ...prev, [accountId]: "idle" }));
        }, 3000);
      }
    },
    [ios],
  );

  const handleExportMailbox = useCallback(
    async (accountId: string, email: string) => {
      setExportStatus((prev) => ({ ...prev, [accountId]: "exporting" }));
      try {
        const { exportAccountToMbox } = await import("@/utils/mailboxExport");
        const res = await exportAccountToMbox(accountId, email);
        if (res.filePath) {
          setExportStatus((prev) => ({ ...prev, [accountId]: "done" }));
          setTimeout(() => {
            setExportStatus((prev) => ({ ...prev, [accountId]: "idle" }));
          }, 3000);
        } else {
          setExportStatus((prev) => ({ ...prev, [accountId]: "idle" }));
        }
      } catch (err) {
        console.error("Export mailbox failed:", err);
        setExportStatus((prev) => ({ ...prev, [accountId]: "error" }));
        setTimeout(() => {
          setExportStatus((prev) => ({ ...prev, [accountId]: "idle" }));
        }, 3000);
      }
    },
    [],
  );

  const activeTabDef = tabs.find((t) => t.id === activeTab);

  return (
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-bg-primary/50">
      {/* Header */}
      <div className="flex items-center gap-3 px-5 py-3 border-b border-border-primary shrink-0 bg-bg-primary/60 backdrop-blur-sm">
        <button
          onClick={() => navigateToLabel("inbox")}
          className={`${androidMobile ? "min-h-12 min-w-12 flex items-center justify-center" : "p-1.5 -ml-1"} rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors`}
          aria-label="Back to Inbox"
          title="Back to Inbox"
        >
          <ArrowLeft size={18} />
        </button>
        <h1 className="text-base font-semibold text-text-primary">
          {SETTINGS_GROUPS[settingsGroup].label} settings
        </h1>
      </div>

      {/* Body: sidebar nav + content */}
      <div className={`flex flex-1 min-h-0 ${androidMobile ? "flex-col" : ""}`}>
        {/* Vertical tab sidebar */}
        <nav aria-label="Settings categories" className={androidMobile ? "flex flex-wrap shrink-0 border-b border-border-primary p-2 gap-1" : "w-48 border-r border-border-primary py-2 overflow-y-auto shrink-0 bg-bg-primary/30"}>
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                aria-current={isActive ? "page" : undefined}
                className={`flex items-center gap-2.5 ${androidMobile ? "min-h-12 shrink-0 whitespace-nowrap px-3 text-sm rounded-lg" : "w-full px-4 py-2 text-[0.8125rem]"} transition-colors ${
                  isActive
                    ? "bg-bg-selected text-accent font-medium"
                    : "text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                }`}
              >
                <Icon size={15} className="shrink-0" />
                {tab.label}
              </button>
            );
          })}
        </nav>

        {/* Scrollable content */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto">
          <div className={androidMobile ? "min-w-0 px-4 py-5" : "max-w-2xl px-8 py-6"}>
            {/* Tab title */}
            {activeTabDef && (
              <div className="mb-6">
                <h2 className="text-lg font-semibold text-text-primary">
                  {activeTabDef.label}
                </h2>
              </div>
            )}

            <div className="space-y-8">
              {activeTab === "compose" && <MessageTopBarSettings />}
              {activeTab === "general" && (
                <>
                  <Section title="Appearance">
                    <SettingRow label="Theme">
                      <select
                        value={theme}
                        onChange={(e) => {
                          const val = e.target.value as "light" | "dark" | "system";
                          setTheme(val);
                          setSetting("theme", val);
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="system">System</option>
                        <option value="light">Light</option>
                        <option value="dark">Dark</option>
                      </select>
                    </SettingRow>
                    <SettingRow label="Reading pane">
                      <select
                        value={readingPanePosition}
                        onChange={(e) => {
                          setReadingPanePosition(e.target.value as "right" | "bottom" | "hidden");
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="right">Right</option>
                        <option value="bottom">Bottom</option>
                        <option value="hidden">Off</option>
                      </select>
                    </SettingRow>
                    <SettingRow label="Email density">
                      <select
                        value={emailDensity}
                        onChange={(e) => {
                          setEmailDensity(e.target.value as "compact" | "default" | "spacious");
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="compact">Compact</option>
                        <option value="default">Default</option>
                        <option value="spacious">Spacious</option>
                      </select>
                    </SettingRow>
                    <SettingRow label="Font size">
                      <select
                        value={fontScale}
                        onChange={(e) => {
                          setFontScale(e.target.value as "small" | "default" | "large" | "xlarge");
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="small">Small</option>
                        <option value="default">Default</option>
                        <option value="large">Large</option>
                        <option value="xlarge">Extra Large</option>
                      </select>
                    </SettingRow>
                    <SettingRow label="Accent color" stacked={androidMobile}>
                      <div className="flex flex-wrap items-center gap-2">
                        {COLOR_THEMES.map((t) => {
                          const isSelected = colorTheme === t.id;
                          return (
                            <button
                              key={t.id}
                              onClick={() => setColorTheme(t.id)}
                              title={t.name}
                              aria-label={t.name}
                              aria-pressed={isSelected}
                              className="flex w-7 h-7 shrink-0 items-center justify-center"
                            >
                              <span
                                className={`relative w-7 h-7 rounded-full transition-all ${
                                  isSelected
                                    ? "ring-2 ring-offset-2 ring-offset-bg-primary scale-110"
                                    : "hover:scale-105"
                                }`}
                                style={{
                                  backgroundColor: t.swatch,
                                  boxShadow: isSelected
                                    ? `0 0 0 2px var(--color-bg-primary), 0 0 0 4px ${t.swatch}`
                                    : undefined,
                                }}
                              >
                                {isSelected && (
                                  <Check size={14} className="absolute inset-0 m-auto text-white drop-shadow-sm" />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </SettingRow>
                    <SettingRow label="Inbox view mode">
                      <select
                        value={inboxViewMode}
                        onChange={(e) => {
                          setInboxViewMode(e.target.value as "unified" | "split");
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="unified">Unified</option>
                        <option value="split">Split (Categories)</option>
                      </select>
                    </SettingRow>
                    <ToggleRow
                      label="Reduce motion"
                      description="Disable animated background effects (fixes flickering on some GPUs)"
                      checked={reduceMotion}
                      onToggle={() => setReduceMotion(!reduceMotion)}
                    />
                  </Section>

                  <SidebarNavEditor />

                  {!android && (
                    <Section title="Startup">
                      <ToggleRow
                        label="Launch at login"
                        description="Start SuiteMail in the background when you log in. On Linux it stays accessible in the taskbar."
                        checked={autostartEnabled}
                        onToggle={handleAutostartToggle}
                      />
                      {autostartError && <p role="alert" className="text-xs text-danger mt-1">{autostartError}</p>}
                    </Section>
                  )}

                  <Section title="Privacy & Security">
                    {startupTelemetry !== null && (
                      <ToggleRow
                        label="Share diagnostics & crash reports"
                        description="From your next launch, share app version, OS, startup status, and redacted crash reports (never email content)."
                        checked={startupTelemetry}
                        onToggle={async () => {
                          try {
                            setStartupTelemetry(await platformInvoke<boolean>("set_startup_telemetry", { enabled: !startupTelemetry }));
                            setStartupTelemetryError(false);
                          } catch {
                            setStartupTelemetryError(true);
                          }
                        }}
                      />
                    )}
                    {startupTelemetryError && <p role="alert" className="text-xs text-danger">Could not access the startup diagnostics setting.</p>}
                    <ToggleRow
                      label="Block remote images"
                      description="Hides tracking pixels and remote images until you choose to load them"
                      checked={blockRemoteImages}
                      onToggle={async () => {
                        const newVal = !blockRemoteImages;
                        setBlockRemoteImages(newVal);
                        await setSetting("block_remote_images", newVal ? "true" : "false");
                      }}
                    />
                    <ToggleRow
                      label="Phishing link detection"
                      description="Scan message links for phishing indicators and show warnings"
                      checked={phishingDetectionEnabled}
                      onToggle={async () => {
                        const newVal = !phishingDetectionEnabled;
                        setPhishingDetectionEnabled(newVal);
                        await setSetting("phishing_detection_enabled", newVal ? "true" : "false");
                      }}
                    />
                    {phishingDetectionEnabled && (
                      <SettingRow label="Detection sensitivity">
                        <select
                          value={phishingSensitivity}
                          onChange={async (e) => {
                            const val = e.target.value as "low" | "default" | "high";
                            setPhishingSensitivity(val);
                            await setSetting("phishing_sensitivity", val);
                          }}
                          className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                        >
                          <option value="low">Low (fewer warnings)</option>
                          <option value="default">Default</option>
                          <option value="high">High (more warnings)</option>
                        </select>
                      </SettingRow>
                    )}

                    {pgpIdentity && (
                      <div className="pt-3 mt-1 border-t border-border-primary/50 flex items-center justify-between">
                        <div>
                          <span className="text-sm text-text-primary font-medium">OpenPGP Keypair</span>
                          <p className="text-xs text-text-tertiary mt-0.5 font-mono">
                            Fingerprint: {pgpIdentity.fingerprint}
                          </p>
                          <p className="text-xs text-text-secondary mt-0.5">
                            Private and public keys stored in global settings
                          </p>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            navigator.clipboard.writeText(pgpIdentity.publicKey);
                            setPgpCopied(true);
                            setTimeout(() => setPgpCopied(false), 2000);
                          }}
                        >
                          {pgpCopied ? "Copied!" : "Copy Public Key"}
                        </Button>
                      </div>
                    )}
                  </Section>

                  <Section title="Storage">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-sm text-text-secondary">Attachment cache</span>
                        <p className="text-xs text-text-tertiary mt-0.5">
                          {cacheSizeMb !== null ? `${cacheSizeMb} MB used` : "Calculating..."}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        onClick={async () => {
                          setClearingCache(true);
                          try {
                            const { clearAllCache } = await import("@/services/attachments/cacheManager");
                            await clearAllCache();
                            setCacheSizeMb(0);
                          } catch (err) {
                            console.error("Failed to clear cache:", err);
                          } finally {
                            setClearingCache(false);
                          }
                        }}
                        disabled={clearingCache}
                        className="bg-bg-tertiary text-text-primary border border-border-primary"
                      >
                        {clearingCache ? "Clearing..." : "Clear Cache"}
                      </Button>
                    </div>
                    <SettingRow label="Max cache size">
                      <select
                        value={cacheMaxMb}
                        onChange={async (e) => {
                          const val = e.target.value;
                          setCacheMaxMb(val);
                          await setSetting("attachment_cache_max_mb", val);
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        <option value="100">100 MB</option>
                        <option value="250">250 MB</option>
                        <option value="500">500 MB</option>
                        <option value="1000">1 GB</option>
                        <option value="2000">2 GB</option>
                      </select>
                    </SettingRow>
                  </Section>

                </>
              )}

              {activeTab === "developer" && (
                <>
                  <Section title="Diagnostics">
                    {android && (
                      <ToggleRow
                        label="Verbose logcat"
                        description="Forward JS console.log and console.info output (with tokens and passwords redacted) to Android logcat under tag SuiteMailJs."
                        checked={verboseLogcat}
                        onToggle={() => {
                          const next = !verboseLogcat;
                          setVerboseLogcat(next);
                          setVerboseLogcatEnabled(next);
                        }}
                      />
                    )}
                    <div className="flex items-center justify-between gap-4 py-1.5">
                      <div>
                        <p className="text-sm text-text-primary">Diagnostic logs</p>
                        <p className="text-xs text-text-tertiary">
                          Package recent sync and app logs (with passwords and tokens redacted) to share for troubleshooting.
                        </p>
                        {logExportMessage && (
                          <p className="text-xs text-text-secondary mt-1">{logExportMessage}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={exportingLogs}
                        onClick={async () => {
                          setExportingLogs(true);
                          setLogExportMessage(null);
                          try {
                            const { filename, method } = await exportDiagnosticLogs();
                            setLogExportMessage(
                              method === "share" ? `Ready to share ${filename}` : `Saved ${filename}`,
                            );
                          } catch (err) {
                            setLogExportMessage(
                              err instanceof Error ? err.message : "Could not package diagnostic logs.",
                            );
                          } finally {
                            setExportingLogs(false);
                          }
                        }}
                        className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-md border border-border-primary bg-bg-tertiary text-text-primary hover:bg-bg-hover disabled:opacity-50"
                      >
                        {exportingLogs ? "Packaging..." : "Package logs"}
                      </button>
                    </div>
                  </Section>

                  <SandboxAccountSettings />

                  {!ios && (
                    <Section title="Google API">
                      <div className="space-y-3">
                        <TextField
                          label="Client ID"
                          size="md"
                          type="text"
                          value={clientId}
                          onChange={(e) => setClientId(e.target.value)}
                          placeholder="Google OAuth Client ID"
                        />
                        <TextField
                          label="Client Secret (optional)"
                          size="md"
                          type="password"
                          value={clientSecret}
                          onChange={(e) => setClientSecret(e.target.value)}
                          placeholder="Google OAuth client secret"
                        />
                        <p className="text-text-tertiary text-xs">
                          GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET in .env are used together when both are set. Otherwise the Client ID and Client Secret saved here are used.
                        </p>
                        <Button
                          variant="primary"
                          size="md"
                          onClick={handleSaveApiSettings}
                          disabled={!clientId.trim()}
                        >
                          {apiSettingsSaved ? "Saved!" : "Save"}
                        </Button>
                      </div>
                    </Section>
                  )}

                  {isDebugBuild && (
                    <Section title="Crash Reporting">
                      <div className="flex items-center justify-between gap-4 py-1.5">
                        <div>
                          <p className="text-sm text-text-primary">Crash app</p>
                          <p className="text-xs text-text-tertiary">
                            Trigger a test crash to verify crash capture and telemetry dashboard reporting. Hidden in release builds.
                          </p>
                          {testCrashError && (
                            <p role="alert" className="text-xs text-danger mt-1">{testCrashError}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            setTestCrashError(null);
                            try {
                              await platformInvoke("trigger_test_crash");
                            } catch (err) {
                              setTestCrashError(err instanceof Error ? err.message : "Could not trigger test crash.");
                            }
                          }}
                          className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-md border border-danger/40 bg-danger/10 text-danger hover:bg-danger/20"
                        >
                          Crash app
                        </button>
                      </div>
                    </Section>
                  )}
                </>
              )}

              {activeTab === "mailbox-general" && (
                <>
                  <MailboxGeneralSettings
                    accounts={accounts}
                    activeAccountId={activeAccountId}
                    android={android}
                    ios={ios}
                    lastSync={lastSync}
                    reauthStatus={reauthStatus}
                    exportStatus={exportStatus}
                    onReauthorize={handleReauthorizeAccount}
                    onExport={handleExportMailbox}
                    onRemove={handleRemoveAccount}
                    onReconnectEws={(id, email) => setMicrosoftReconnect({ id, email, provider: "ews" })}
                  />
                  {microsoftReconnect && (
                    <AddMicrosoftAccount
                      reconnectAccount={microsoftReconnect}
                      onClose={() => setMicrosoftReconnect(null)}
                      onBack={() => setMicrosoftReconnect(null)}
                      onSuccess={() => {
                        void triggerSync([microsoftReconnect.id]);
                        setMicrosoftReconnect(null);
                      }}
                    />
                  )}
                </>
              )}

              {activeTab === "notifications" && (
                <MailboxNotificationsTab accounts={accounts} activeAccountId={activeAccountId} />
              )}

              {activeTab === "composing" && activeMailbox && (
                <div key={activeMailbox.id} className="space-y-8">
                  <MailboxComposingPreferences accountId={activeMailbox.id} />
                  <Section title="Signatures">
                    <SignatureEditor />
                  </Section>
                  <Section title="Templates">
                    <TemplateEditor />
                  </Section>
                </div>
              )}

              {activeTab === "labels" && activeMailbox && (
                <div key={activeMailbox.id} className="space-y-8">
                  <Section title="Labels">
                    <p className="text-xs text-text-tertiary mb-3">
                      Create, rename, recolor, delete, or reorder your Gmail labels.
                    </p>
                    <LabelEditor />
                  </Section>
                </div>
              )}

              {activeTab === "mail-rules" && activeMailbox && (
                <div key={activeMailbox.id} className="space-y-8">
                  <Section title="Filters">
                    <p className="text-xs text-text-tertiary mb-3">
                      Filters automatically apply actions to new incoming emails during sync.
                    </p>
                    <FilterEditor />
                  </Section>

                  <Section title="Deep Email Classification">
                    <p className="text-xs text-text-tertiary mb-3">
                      Describe what emails should get a label using plain English. AI automatically labels matching emails during sync.
                    </p>
                    <SmartLabelEditor />
                  </Section>

                  <Section title="Smart Folders">
                    <p className="text-xs text-text-tertiary mb-3">
                      Smart folders are saved searches that automatically show matching emails. Use search operators like <code className="bg-bg-tertiary px-1 rounded">is:unread</code>, <code className="bg-bg-tertiary px-1 rounded">from:</code>, <code className="bg-bg-tertiary px-1 rounded">has:attachment</code>, <code className="bg-bg-tertiary px-1 rounded">after:</code>.
                    </p>
                    <SmartFolderEditor />
                  </Section>

                  <Section title="Quick Steps">
                    <p className="text-xs text-text-tertiary mb-3">
                      Quick steps let you chain multiple actions together into a single click.
                      Apply them from the right-click menu on any thread.
                    </p>
                    <QuickStepEditor />
                  </Section>
                </div>
              )}

              {activeTab === "people" && (
                <>
                  <Section title="Contacts">
                    <p className="text-xs text-text-tertiary mb-3">
                      Contacts are automatically added when you send or receive emails. Edit display names or remove contacts below.
                    </p>
                    <ContactEditor />
                  </Section>

                  <Section title="Subscriptions">
                    <p className="text-xs text-text-tertiary mb-3">
                      View all detected newsletter and promotional senders. Unsubscribe using RFC 8058 one-click POST, mailto, or browser fallback.
                    </p>
                    <SubscriptionManager />
                  </Section>

                </>
              )}

              {activeTab === "accounts" && (
                <>
                  <Section title="Mailboxes">
                    {accounts.filter((account) => account.provider !== "caldav").length === 0 ? (
                      <p className="text-sm text-text-secondary">No mail accounts yet.</p>
                    ) : (
                      <div className="space-y-2">
                        {accounts.filter((account) => account.provider !== "caldav").map((account) => (
                          <div key={account.id} className="flex flex-col gap-2 py-2.5 px-4 bg-bg-secondary rounded-lg sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0">
                              <div className="text-sm font-medium text-text-primary break-words">{account.displayName || account.email}</div>
                              <div className="text-xs text-text-tertiary break-all">{account.email}</div>
                            </div>
                            <div className="flex items-center justify-between gap-3 sm:shrink-0">
                              <span className="text-[0.65rem] font-medium px-1.5 py-0.5 rounded-full bg-accent/10 text-accent">{mailboxProviderLabel(account.provider ?? "mail")}</span>
                              <button
                                type="button"
                                onClick={() => setMailboxPendingRemoval(account)}
                                className="text-xs text-text-primary hover:underline"
                                aria-label={`Remove mailbox ${account.email}`}
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </Section>
                  <ConfirmDialog
                    isOpen={mailboxPendingRemoval !== null}
                    onClose={() => setMailboxPendingRemoval(null)}
                    onConfirm={() => {
                      const account = mailboxPendingRemoval;
                      setMailboxPendingRemoval(null);
                      if (account) void handleRemoveAccount(account.id);
                    }}
                    title="Remove mailbox"
                    message={mailboxPendingRemoval ? `Remove ${mailboxPendingRemoval.displayName || mailboxPendingRemoval.email} (${mailboxPendingRemoval.email}) from SuiteMail? Cached mail for this mailbox is deleted from this device.` : ""}
                    confirmLabel="Remove"
                    variant="danger"
                  />
                  <AndroidBackgroundSyncSettings />
                  {!ios && <Section title="Address Book Sync (Google & CardDAV)">
                    <ContactsSyncSection />
                  </Section>}

                  {accounts.some((a) => a.provider === "caldav") && (
                    <Section title="Calendar Accounts">
                      <div className="space-y-2">
                        {accounts.filter((a) => a.provider === "caldav").map((account) => (
                          <div
                            key={account.id}
                            className="flex items-center justify-between py-2.5 px-4 bg-bg-secondary rounded-lg"
                          >
                            <div>
                              <div className="text-sm font-medium text-text-primary flex items-center gap-2">
                                {account.displayName ?? account.email}
                                <span className="text-[0.6rem] font-medium px-1.5 py-0.5 rounded-full bg-accent/10 text-accent">
                                  CalDAV
                                </span>
                              </div>
                              <div className="text-xs text-text-tertiary">
                                {account.email}
                              </div>
                            </div>
                            <button
                              onClick={() => handleRemoveAccount(account.id)}
                              className="text-xs text-danger hover:text-danger/80 transition-colors"
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                      </div>
                    </Section>
                  )}
                </>
              )}

              {activeTab === "shortcuts" && (
                <ShortcutsTab />
              )}

              {activeTab === "ai" && ios && (
                <Section title="Apple Intelligence">
                  <AppleIntelligenceSettings />
                </Section>
              )}

              {activeTab === "ai" && !ios && (
                <>
                  {android && (
                    <Section title="MediaPipe">
                      <MediaPipeSettings />
                    </Section>
                  )}
                  <Section title="Provider">
                    <p className="text-xs text-text-tertiary mb-3">
                      Choose which AI provider to use for summarization, compose assistance, and smart categorization.
                    </p>
                    <SettingRow label="AI Provider">
                      <select
                        value={aiProvider}
                        onChange={async (e) => {
                          const val = e.target.value as AiProvider;
                          setAiProvider(val);
                          setAiTestResult(null);
                          await setSetting("ai_provider", val);
                          clearProviderClients();
                        }}
                        className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                      >
                        {desktopApple && <option value="apple">Apple Intelligence</option>}
                        <option value="claude">Claude (Anthropic)</option>
                        <option value="openai">OpenAI</option>
                        <option value="gemini">Gemini (Google)</option>
                        <option value="copilot">GitHub Copilot</option>
                        {isAndroidPlatform ? (
                          <>
                            <option value="aicore">AiCore</option>
                            {androidEmulator && <option value="ollama">Host AI (Ollama / LMStudio)</option>}
                          </>
                        ) : (
                          <>
                            <option value="ollama">Local AI (Ollama / LMStudio)</option>
                            <option value="pi">Desktop Llama / Pi Harness (Local)</option>
                          </>
                        )}
                      </select>
                    </SettingRow>
                    <p className="text-xs text-text-tertiary">
                      {aiProvider === "claude" && `Uses ${PROVIDER_MODELS.claude.find((m) => m.id === claudeModel)?.label ?? claudeModel}.`}
                      {aiProvider === "openai" && `Uses ${PROVIDER_MODELS.openai.find((m) => m.id === openaiModel)?.label ?? openaiModel}.`}
                      {aiProvider === "gemini" && `Uses ${PROVIDER_MODELS.gemini.find((m) => m.id === geminiModel)?.label ?? geminiModel}.`}
                      {aiProvider === "ollama" && "Connect to a local Ollama or LMStudio server. No API key required."}
                      {aiProvider === "copilot" && `Uses ${PROVIDER_MODELS.copilot.find((m) => m.id === copilotModel)?.label ?? copilotModel}. Requires a GitHub PAT with models:read permission.`}
                      {aiProvider === "pi" && `Uses ${PROVIDER_MODELS.pi.find((m) => m.id === piModel)?.label ?? piModel} loaded via local Llama server & Pi harness. No cloud API key required.`}
                      {aiProvider === "aicore" && `Uses Android’s on-device AI. Availability depends on your device.`}
                    </p>
                    {(["claude", "openai", "gemini", "copilot"] as const).includes(aiProvider as "claude") && !(
                      aiProvider === "claude" ? claudeApiKey
                        : aiProvider === "openai" ? openaiApiKey
                          : aiProvider === "gemini" ? geminiApiKey
                            : copilotApiKey
                    ).trim() && (
                      <p role="alert" className="mt-3 text-sm text-text-primary">
                        Add an API key to use this provider. AI features stay off on every mailbox until a key is saved.
                      </p>
                    )}
                    {aiProvider === "ollama" && providerReady === false && (
                      <p role="status" className="mt-3 text-sm text-text-primary">
                        Ollama and LM Studio were not detected. AI features stay off until a local server is running.
                      </p>
                    )}
                  </Section>

                  {aiProvider === "apple" ? (
                    <Section title="Apple Intelligence">
                      <AppleIntelligenceSettings />
                    </Section>
                  ) : aiProvider === "pi" ? (
                    <Section title="Desktop Llama Server & Pi Harness">
                      <div className="space-y-3">
                        <TextField
                          label="Llama Server URL"
                          size="md"
                          value={piServerUrl}
                          onChange={(e) => setPiServerUrl(e.target.value)}
                          placeholder={DEFAULT_PI_SERVER_URL}
                        />
                        <SettingRow label="Model">
                          <select
                            value={piModel}
                            onChange={(e) => setPiModel(e.target.value)}
                            className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                          >
                            {PROVIDER_MODELS.pi.map((m) => (
                              <option key={m.id} value={m.id}>{m.label}</option>
                            ))}
                          </select>
                        </SettingRow>
                        <div className="flex items-center gap-2">
                          <Button
                            variant="primary"
                            size="md"
                            onClick={async () => {
                              await setSetting("pi_server_url", piServerUrl.trim());
                              await setSetting("pi_model", piModel.trim());
                              clearProviderClients();
                              setAiKeySaved(true);
                              setTimeout(() => setAiKeySaved(false), 2000);
                            }}
                            disabled={!piServerUrl.trim() || !piModel.trim()}
                          >
                            {aiKeySaved ? "Saved!" : "Save"}
                          </Button>
                          <Button
                            variant="secondary"
                            size="md"
                            onClick={async () => {
                              try {
                                await platformInvoke("start_llama_server", {
                                  modelId: piModel,
                                  port: piServerPort(piServerUrl),
                                });
                              } catch (e) {
                                console.error("Start llama server error:", e);
                              }
                            }}
                            className="bg-bg-tertiary text-text-primary border border-border-primary"
                          >
                            Start Llama Server
                          </Button>
                          <Button
                            variant="secondary"
                            size="md"
                            onClick={async () => {
                              setAiTesting(true);
                              setAiTestResult(null);
                              try {
                                const ok = await testConnection();
                                setAiTestResult(ok ? "success" : "fail");
                              } catch {
                                setAiTestResult("fail");
                              } finally {
                                setAiTesting(false);
                              }
                            }}
                            disabled={!piServerUrl.trim() || !piModel.trim() || aiTesting}
                            className="bg-bg-tertiary text-text-primary border border-border-primary"
                          >
                            {aiTesting ? "Testing..." : "Test Connection"}
                          </Button>
                          {aiTestResult === "success" && (
                            <span className="text-xs text-success">Connected!</span>
                          )}
                          {aiTestResult === "fail" && (
                            <span className="text-xs text-danger">Connection failed</span>
                          )}
                        </div>
                      </div>
                    </Section>
                  ) : aiProvider === "aicore" ? (
                    <Section title="Android AiCore">
                      <AiCoreSettings />
                    </Section>
                  ) : aiProvider === "ollama" ? (
                    <Section title={androidEmulator ? "Host AI server" : "Local Server"}>
                      <div className="space-y-3">
                        {androidEmulator && <p className="text-xs text-text-secondary">
                          Connects to AI running on your computer. Use port 11434 for Ollama or 1234 for LM Studio, and enter a model loaded on that server.
                        </p>}
                        <TextField
                          label="Server URL"
                          size="md"
                          value={ollamaServerUrl}
                          onChange={(e) => setOllamaServerUrl(e.target.value)}
                          placeholder={androidEmulator ? "http://10.0.2.2:11434" : "http://localhost:11434"}
                        />
                        <TextField
                          label="Model Name"
                          size="md"
                          value={ollamaModel}
                          onChange={(e) => setOllamaModel(e.target.value)}
                          placeholder="llama3.2"
                        />
                        <div className="flex items-center gap-2">
                          <Button
                            variant="primary"
                            size="md"
                            onClick={async () => {
                              await setSetting("ollama_server_url", ollamaServerUrl.trim());
                              await setSetting("ollama_model", ollamaModel.trim());
                              clearProviderClients();
                              setAiKeySaved(true);
                              setTimeout(() => setAiKeySaved(false), 2000);
                            }}
                            disabled={!ollamaServerUrl.trim() || !ollamaModel.trim()}
                          >
                            {aiKeySaved ? "Saved!" : "Save"}
                          </Button>
                          <Button
                            variant="secondary"
                            size="md"
                            onClick={async () => {
                              setAiTesting(true);
                              setAiTestResult(null);
                              try {
                                const ok = await testConnection();
                                setAiTestResult(ok ? "success" : "fail");
                              } catch {
                                setAiTestResult("fail");
                              } finally {
                                setAiTesting(false);
                              }
                            }}
                            disabled={!ollamaServerUrl.trim() || !ollamaModel.trim() || aiTesting}
                            className="bg-bg-tertiary text-text-primary border border-border-primary"
                          >
                            {aiTesting ? "Testing..." : "Test Connection"}
                          </Button>
                          {aiTestResult === "success" && (
                            <span className="text-xs text-success">Connected!</span>
                          )}
                          {aiTestResult === "fail" && (
                            <span className="text-xs text-danger">Connection failed</span>
                          )}
                        </div>
                      </div>
                    </Section>
                  ) : (
                    <Section title="API Key">
                      <div className="space-y-3">
                        <TextField
                          label={
                            aiProvider === "claude" ? "Anthropic API Key"
                            : aiProvider === "openai" ? "OpenAI API Key"
                            : aiProvider === "copilot" ? "GitHub Personal Access Token"
                            : "Google AI API Key"
                          }
                          size="md"
                          type="password"
                          value={
                            aiProvider === "claude" ? claudeApiKey
                            : aiProvider === "openai" ? openaiApiKey
                            : aiProvider === "copilot" ? copilotApiKey
                            : geminiApiKey
                          }
                          onChange={(e) => {
                            if (aiProvider === "claude") setClaudeApiKey(e.target.value);
                            else if (aiProvider === "openai") setOpenaiApiKey(e.target.value);
                            else if (aiProvider === "copilot") setCopilotApiKey(e.target.value);
                            else setGeminiApiKey(e.target.value);
                          }}
                          placeholder={
                            aiProvider === "claude" ? "sk-ant-..."
                            : aiProvider === "openai" ? "sk-..."
                            : aiProvider === "copilot" ? "ghp_..."
                            : "AI..."
                          }
                        />
                        <SettingRow label="Model">
                          <select
                            value={
                              aiProvider === "claude" ? claudeModel
                              : aiProvider === "openai" ? openaiModel
                              : aiProvider === "copilot" ? copilotModel
                              : geminiModel
                            }
                            onChange={async (e) => {
                              const val = e.target.value;
                              const modelSettingMap = {
                                claude: "claude_model",
                                openai: "openai_model",
                                gemini: "gemini_model",
                                copilot: "copilot_model",
                              } as const;
                              if (aiProvider === "claude") setClaudeModel(val);
                              else if (aiProvider === "openai") setOpenaiModel(val);
                              else if (aiProvider === "copilot") setCopilotModel(val);
                              else setGeminiModel(val);
                              await setSetting(modelSettingMap[aiProvider], val);
                              clearProviderClients();
                            }}
                            className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
                          >
                            {PROVIDER_MODELS[aiProvider].map((m) => (
                              <option key={m.id} value={m.id}>{m.label}</option>
                            ))}
                          </select>
                        </SettingRow>
                        <div className="flex items-center gap-2">
                          <Button
                            variant="primary"
                            size="md"
                            onClick={async () => {
                              const keySettingMap = {
                                claude: "claude_api_key",
                                openai: "openai_api_key",
                                gemini: "gemini_api_key",
                                copilot: "copilot_api_key",
                              } as const;
                              const keyValue =
                                aiProvider === "claude" ? claudeApiKey.trim()
                                : aiProvider === "openai" ? openaiApiKey.trim()
                                : aiProvider === "copilot" ? copilotApiKey.trim()
                                : geminiApiKey.trim();
                              if (keyValue) {
                                await setSecureSetting(keySettingMap[aiProvider], keyValue);
                                clearProviderClients();
                              }
                              setAiKeySaved(true);
                              setTimeout(() => setAiKeySaved(false), 2000);
                            }}
                            disabled={
                              !(aiProvider === "claude" ? claudeApiKey.trim()
                              : aiProvider === "openai" ? openaiApiKey.trim()
                              : aiProvider === "copilot" ? copilotApiKey.trim()
                              : geminiApiKey.trim())
                            }
                          >
                            {aiKeySaved ? "Saved!" : "Save Key"}
                          </Button>
                          <Button
                            variant="secondary"
                            size="md"
                            onClick={async () => {
                              setAiTesting(true);
                              setAiTestResult(null);
                              try {
                                const ok = await testConnection();
                                setAiTestResult(ok ? "success" : "fail");
                              } catch {
                                setAiTestResult("fail");
                              } finally {
                                setAiTesting(false);
                              }
                            }}
                            disabled={
                              !(aiProvider === "claude" ? claudeApiKey.trim()
                              : aiProvider === "openai" ? openaiApiKey.trim()
                              : aiProvider === "copilot" ? copilotApiKey.trim()
                              : geminiApiKey.trim()) || aiTesting
                            }
                            className="bg-bg-tertiary text-text-primary border border-border-primary"
                          >
                            {aiTesting ? "Testing..." : "Test Connection"}
                          </Button>
                          {aiTestResult === "success" && (
                            <span className="text-xs text-success">Connected!</span>
                          )}
                          {aiTestResult === "fail" && (
                            <span className="text-xs text-danger">Connection failed</span>
                          )}
                        </div>
                      </div>
                    </Section>
                  )}
                </>
              )}

              {activeTab === "mailbox-ai" && (
                activeMailbox
                  ? <MailboxAiSettings key={activeMailbox.id} account={activeMailbox} />
                  : <p className="text-sm text-text-tertiary">No mail account selected</p>
              )}

              {activeTab === "about" && (
                <>
                  <DeveloperTab />
                  <AboutTab />
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function MailboxGeneralSettings({
  accounts,
  activeAccountId,
  android,
  ios,
  lastSync,
  reauthStatus,
  exportStatus,
  onReauthorize,
  onReconnectEws,
  onExport,
  onRemove,
}: {
  accounts: Account[];
  activeAccountId: string | null;
  android: boolean;
  ios: boolean;
  lastSync: Record<string, number | null>;
  reauthStatus: Record<string, "idle" | "authorizing" | "done" | "error">;
  exportStatus: Record<string, "idle" | "exporting" | "done" | "error">;
  onReauthorize: (accountId: string, email: string, provider?: string) => void;
  onReconnectEws: (accountId: string, email: string) => void;
  onExport: (accountId: string, email: string) => void;
  onRemove: (accountId: string) => void;
}) {
  const mailAccounts = accounts.filter((account) => account.provider !== "caldav");
  const account = mailAccounts.find((a) => a.id === activeAccountId);

  if (!account) {
    return (
      <p className="text-sm text-text-tertiary">
        No mail accounts connected
      </p>
    );
  }

  return (
    <>
      <Section title="Mailbox">
        <dl className="flex items-baseline justify-between gap-3 text-sm">
          <dt className="text-text-secondary">Account</dt>
          <dd className="min-w-0 text-right text-text-primary [overflow-wrap:anywhere]">{account.email}</dd>
        </dl>
      </Section>

      <Section title="Account">
        {ios && account.provider !== "sandbox" && (
          <p className="text-xs text-text-secondary">
            {lastSync[account.id] ? `Last synced ${new Date(lastSync[account.id]! * 1000).toLocaleString()}` : "Waiting for first sync"}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {account.provider === "ews" && (
            <Button
              variant="secondary"
              size="md"
              type="button"
              onClick={() => onReconnectEws(account.id, account.email)}
              className="bg-bg-tertiary text-text-primary border border-border-primary"
            >
              Reconnect with Microsoft Graph
            </Button>
          )}
          {(account.provider === "msgraph" || account.provider === "gmail_api" ||
            (!ios && account.provider !== "ews")) && (
            <Button
              variant="secondary"
              size="md"
              type="button"
              onClick={() => onReauthorize(account.id, account.email, account.provider)}
              disabled={reauthStatus[account.id] === "authorizing"}
              className="bg-bg-tertiary text-text-primary border border-border-primary"
            >
              {reauthStatus[account.id] === "authorizing" && "Waiting..."}
              {reauthStatus[account.id] === "done" && "Done!"}
              {reauthStatus[account.id] === "error" && "Failed"}
              {(!reauthStatus[account.id] || reauthStatus[account.id] === "idle") && (ios ? "Reconnect" : "Re-Authorize")}
            </Button>
          )}
          {!android && !ios && (
            <Button
              variant="secondary"
              size="md"
              type="button"
              onClick={() => onExport(account.id, account.email)}
              disabled={exportStatus[account.id] === "exporting"}
              className="bg-bg-tertiary text-text-primary border border-border-primary"
            >
              {exportStatus[account.id] === "exporting" && "Exporting..."}
              {exportStatus[account.id] === "done" && "Done!"}
              {exportStatus[account.id] === "error" && "Failed"}
              {(!exportStatus[account.id] || exportStatus[account.id] === "idle") && "Export MBOX"}
            </Button>
          )}
        </div>
      </Section>

      <Section title="Trusted Image Senders">
        <ImageAllowlistSettings accountId={account.id} hideHeading hideAddForm />
      </Section>

      <Section title="Add trusted sender">
        <AddTrustedSenderForm accountId={account.id} />
      </Section>

      {!ios && <SendAsAliasesSection accountId={account.id} />}

      {!ios && <ImapCalDavSection accountId={account.id} />}
      <Section title="Metadata & Audit History">
        <MetadataHistorySettings key={account.id} accountId={account.id} />
      </Section>

      <MailboxSyncSettings key={`sync:${account.id}`} account={account} ios={ios} />

      <Section title="Danger">
        <div className="flex items-center justify-between gap-3">
          <div>
            <span className="text-sm text-text-secondary">Remove account</span>
            <p className="text-xs text-text-tertiary mt-0.5">
              Remove this mailbox and its locally cached mail from SuiteMail.
            </p>
          </div>
          <Button
            variant="danger"
            size="md"
            type="button"
            onClick={() => onRemove(account.id)}
          >
            Remove
          </Button>
        </div>
      </Section>
    </>
  );
}

function SendAsAliasesSection({ accountId }: { accountId: string }) {
  const [aliases, setAliases] = useState<SendAsAlias[]>([]);

  useEffect(() => {
    let cancelled = false;
    setAliases([]);
    getAliasesForAccount(accountId).then((dbAliases) => {
      if (cancelled) return;
      setAliases(dbAliases.map(mapDbAlias));
    });
    return () => { cancelled = true; };
  }, [accountId]);

  const handleSetDefault = async (alias: SendAsAlias) => {
    await setDefaultAlias(accountId, alias.id);
    setAliases((prev) =>
      prev.map((a) => ({
        ...a,
        isDefault: a.id === alias.id,
      })),
    );
  };

  return (
    <Section title="Send-As Aliases">
      <p className="text-xs text-text-tertiary mb-3">
        These aliases are synced from your Gmail settings. You can select which alias to use as the default sender.
      </p>
      {aliases.length === 0 ? (
        <p className="text-sm text-text-tertiary">
          No aliases found. Aliases are fetched from Gmail on startup.
        </p>
      ) : (
        <div className="space-y-2">
          {aliases.map((alias) => (
            <div
              key={alias.id}
              className="flex items-center justify-between py-2.5 px-4 bg-bg-secondary rounded-lg"
            >
              <div className="flex items-center gap-3 min-w-0">
                <Mail size={15} className="text-text-tertiary shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-text-primary truncate">
                    {alias.displayName ? `${alias.displayName} <${alias.email}>` : alias.email}
                  </div>
                  <div className="flex items-center gap-2 mt-0.5">
                    {alias.isPrimary && (
                      <span className="text-[0.625rem] bg-accent/15 text-accent px-1.5 py-0.5 rounded-full">
                        Primary
                      </span>
                    )}
                    {alias.isDefault && (
                      <span className="text-[0.625rem] bg-success/15 text-success px-1.5 py-0.5 rounded-full">
                        Default
                      </span>
                    )}
                    {alias.verificationStatus !== "accepted" && (
                      <span className="text-[0.625rem] bg-warning/15 text-warning px-1.5 py-0.5 rounded-full">
                        {alias.verificationStatus}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {!alias.isDefault && (
                <button
                  onClick={() => handleSetDefault(alias)}
                  className="text-xs text-accent hover:text-accent-hover transition-colors shrink-0 ml-3"
                >
                  Set as default
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function MailboxSyncSettings({ account, ios }: { account: Account; ios: boolean }) {
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [syncPeriodDays, setSyncPeriodDays] = useState<number | null>(null);
  const [savingPeriod, setSavingPeriod] = useState(false);
  const [periodError, setPeriodError] = useState("");
  const [showFolders, setShowFolders] = useState<boolean>(() =>
    defaultShowFoldersForProvider(account.provider),
  );
  const [foldersError, setFoldersError] = useState("");

  useEffect(() => {
    let cancelled = false;
    getMailboxSyncPeriod(account.id).then((days) => {
      if (!cancelled) setSyncPeriodDays(days);
    }).catch(() => {
      if (!cancelled) setPeriodError("Could not load the sync period.");
    });
    getMailboxShowFolders(account.id, account.provider).then((visible) => {
      if (!cancelled) setShowFolders(visible);
    }).catch(() => {
      if (!cancelled) setFoldersError("Could not load folder visibility.");
    });
    return () => { cancelled = true; };
  }, [account.id, account.provider]);

  const handleToggleFolders = async () => {
    const next = !showFolders;
    setShowFolders(next);
    setFoldersError("");
    try {
      await setMailboxShowFolders(account.id, next);
    } catch {
      setShowFolders(!next);
      setFoldersError("Could not save folder visibility.");
    }
  };

  const handleSync = async (full: boolean) => {
    setIsSyncing(true);
    setSyncError("");
    try {
      if (full) await forceFullSync([account.id]);
      else await triggerSync([account.id]);
    } catch (error) {
      console.error("Mailbox sync failed:", error);
      setSyncError(full ? "Could not resync this mailbox." : "Could not sync this mailbox.");
    } finally {
      setIsSyncing(false);
    }
  };

  const handlePeriodChange = async (days: number) => {
    setSavingPeriod(true);
    setPeriodError("");
    try {
      await setMailboxSyncPeriod(account.id, days);
      setSyncPeriodDays(days);
    } catch {
      setPeriodError("Could not save the sync period.");
    } finally {
      setSavingPeriod(false);
    }
  };

  return (
    <>
      <Section title="Sync">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">Check for new mail</span>
            {ios && (account.provider === "gmail_api" || account.provider === "gmail") && <p className="text-xs text-text-tertiary">iOS checks Gmail in the background when it grants refresh time.</p>}
          </div>
          <Button
            variant="primary"
            size="md"
            icon={<RefreshCw size={14} className={isSyncing ? "animate-spin" : ""} />}
            onClick={() => handleSync(false)}
            disabled={isSyncing || savingPeriod || !account.isActive}
          >
            {isSyncing ? "Syncing..." : "Sync now"}
          </Button>
        </div>
        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">
              Full resync
            </span>
            <p className="text-xs text-text-tertiary mt-0.5">
              Re-sync this mailbox from scratch
            </p>
          </div>
          <Button
            variant="secondary"
            size="md"
            icon={<RefreshCw size={14} className={isSyncing ? "animate-spin" : ""} />}
            onClick={() => handleSync(true)}
            disabled={isSyncing || savingPeriod || !account.isActive}
            className="bg-bg-tertiary text-text-primary border border-border-primary"
          >
            {isSyncing ? "Syncing..." : "Full resync"}
          </Button>
        </div>
        {syncError && <p role="alert" className="text-sm text-danger">{syncError}</p>}
      </Section>

      <Section title="Sync Period">
        <SettingRow label="Sync emails from">
          <select
            aria-label="Sync emails from"
            value={syncPeriodDays ?? ""}
            disabled={syncPeriodDays === null || savingPeriod}
            onChange={(event) => void handlePeriodChange(Number(event.currentTarget.value))}
            className="w-48 bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
          >
            {syncPeriodDays === null && <option value="">Select a sync period</option>}
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
            <option value="180">Last 180 days</option>
            <option value="365">Last 1 year</option>
          </select>
        </SettingRow>
        {periodError && <p role="alert" className="text-sm text-danger">{periodError}</p>}
        <p className="text-xs text-text-tertiary">
          Changes apply on the next full resync.
        </p>
      </Section>

      <Section title="Folders">
        <ToggleRow
          label="Show folders"
          description="Show server folders in the sidebar and move menu on this device (not synced)"
          checked={showFolders}
          onToggle={() => void handleToggleFolders()}
        />
        {foldersError && <p role="alert" className="text-sm text-danger">{foldersError}</p>}
      </Section>

      <SyncOfflineSection accountId={account.id} />
    </>
  );
}

function SyncOfflineSection({ accountId }: { accountId: string }) {
  const [pendingCount, setPendingCount] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const loadCounts = useCallback(async () => {
    const [pending, failed] = await Promise.all([getPendingOpsCount(accountId), getFailedOpsCount(accountId)]);
    setPendingCount(pending);
    setFailedCount(failed);
  }, [accountId]);

  useEffect(() => {
    void loadCounts().catch(() => setError("Could not load offline operations."));
  }, [loadCounts]);

  const handleFailedOperations = async (action: (id: string) => Promise<void>) => {
    setLoading(true);
    setError("");
    try {
      await action(accountId);
      await loadCounts();
    } catch {
      setError("Could not update offline operations.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Section title="Sync & Offline">
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">Pending operations</span>
            <p className="text-xs text-text-tertiary mt-0.5">
              Changes waiting to sync to the server
            </p>
          </div>
          <span className="text-sm font-mono text-text-primary">{pendingCount}</span>
        </div>

        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">Failed operations</span>
            <p className="text-xs text-text-tertiary mt-0.5">
              Changes that could not be synced after multiple retries
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-mono text-text-primary">{failedCount}</span>
            {failedCount > 0 && (
              <>
                <button
                  onClick={() => handleFailedOperations(retryFailedOperations)}
                  disabled={loading}
                  className="text-xs text-accent hover:text-accent-hover transition-colors disabled:opacity-50"
                >
                  Retry
                </button>
                <button
                  onClick={() => handleFailedOperations(clearFailedOperations)}
                  disabled={loading}
                  className="text-xs text-danger hover:opacity-80 transition-colors disabled:opacity-50"
                >
                  Clear
                </button>
              </>
            )}
          </div>
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      </div>
    </Section>
  );
}

function DeveloperTab() {
  const [appVersion, setAppVersion] = useState("");
  const [webviewVersion, setWebviewVersion] = useState("");
  const [platformLabel, setPlatformLabel] = useState("...");
  const [checkingForUpdate, setCheckingForUpdate] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [updateCheckDone, setUpdateCheckDone] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      setAppVersion(await window.supermail?.invoke?.<string>("get_app_version") ?? "0.1.0");

      // Extract WebView version from user agent
      const ua = navigator.userAgent;
      const chromeMatch = /Chrome\/(\S+)/.exec(ua);
      setWebviewVersion(chromeMatch?.[1] ?? "Chromium");

      // Detect platform
      const isMac = /macintosh|mac os x/i.test(ua);
      const isWin = /windows/i.test(ua);
      const isLinux = /linux/i.test(ua);
      setPlatformLabel(/android/i.test(ua) ? "Android" : isMac ? "macOS" : isWin ? "Windows" : isLinux ? "Linux" : "Desktop");

      // Check if there's already a known update
      const existing = getAvailableUpdate();
      if (existing) setUpdateVersion(existing.version);
    }
    load();
  }, []);

  const handleCheckForUpdate = async () => {
    setCheckingForUpdate(true);
    setUpdateError(null);
    setUpdateCheckDone(false);
    setUpdateVersion(null);
    try {
      const result = await checkForUpdateNow();
      if (result) {
        setUpdateVersion(result.version);
      } else {
        setUpdateCheckDone(true);
      }
    } catch (err) {
      console.error("Update check failed:", err);
      setUpdateError(err instanceof Error ? err.message : "Could not check for updates. Try again.");
    } finally {
      setCheckingForUpdate(false);
    }
  };

  const handleInstallUpdate = async () => {
    setInstallingUpdate(true);
    setUpdateError(null);
    try {
      await installUpdate();
    } catch (err) {
      console.error("Update install failed:", err);
      setUpdateError(err instanceof Error ? err.message : "Update failed. Try again.");
    } finally {
      setInstallingUpdate(false);
    }
  };

  return (
    <>
      <Section title="App Info">
        <InfoRow label="App version" value={appVersion || "..."} />
        <InfoRow label="App framework" value={platformLabel === "Android" ? "Capacitor" : "Electron"} />
        <InfoRow label="WebView version" value={webviewVersion || "..."} />
        <InfoRow label="Platform" value={platformLabel} />
      </Section>

      <Section title="Updates">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">Software updates</span>
            {platformLabel === "Linux" && <p className="text-xs text-text-tertiary mt-0.5">AppImage updates replace the original file, which must be writable. Debian package updates may ask for administrator authentication.</p>}
            {updateError && <p role="alert" className="text-xs text-danger mt-0.5">{updateError}</p>}
            {updateVersion && (
              <p className="text-xs text-accent mt-0.5">
                v{updateVersion} available
              </p>
            )}
            {updateCheckDone && !updateVersion && (
              <p className="text-xs text-success mt-0.5">Up to date</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {updateVersion ? (
              <Button
                variant="primary"
                size="md"
                icon={<Download size={14} />}
                onClick={handleInstallUpdate}
                disabled={installingUpdate}
              >
                {installingUpdate ? "Updating..." : platformLabel === "Android" ? "Update Now" : "Update & Restart"}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="md"
                icon={<RefreshCw size={14} className={checkingForUpdate ? "animate-spin" : ""} />}
                onClick={handleCheckForUpdate}
                disabled={checkingForUpdate}
                className="bg-bg-tertiary text-text-primary border border-border-primary"
              >
                {checkingForUpdate ? "Checking..." : "Check for Updates"}
              </Button>
            )}
          </div>
        </div>
      </Section>

      {!(Capacitor.getPlatform() === "android" || Capacitor.getPlatform() === "ios") && (
        <Section title="Developer Tools">
          <div className="flex items-center justify-between">
            <div>
              <span className="text-sm text-text-secondary">Open DevTools</span>
              <p className="text-xs text-text-tertiary mt-0.5">
                Open the WebView developer tools inspector
              </p>
            </div>
            <Button
              variant="secondary"
              size="md"
              onClick={async () => {
                await platformInvoke("open_devtools");
              }}
              className="bg-bg-tertiary text-text-primary border border-border-primary"
            >
              Open DevTools
            </Button>
          </div>
        </Section>
      )}
    </>
  );
}

function AboutTab() {
  const [appVersion, setAppVersion] = useState("");

  useEffect(() => {
    setAppVersion("0.1.0");
  }, []);

  const openExternal = async (url: string) => {
    await platformOpenUrl(url);
  };

  return (
    <>
      <Section title="SuiteMail">
        <div className="flex items-center gap-3 mb-2">
          <img src={appIcon} alt="SuiteMail" className="w-12 h-12 rounded-xl" />
          <div>
            <h3 className="text-base font-semibold text-text-primary">SuiteMail</h3>
            <p className="text-sm text-text-tertiary">
              {appVersion ? `Version ${appVersion}` : "Loading..."}
            </p>
          </div>
        </div>
        <p className="text-sm text-text-secondary leading-relaxed">
          A fast, open-source desktop email client built with privacy in mind. Your emails stay on your machine — no cloud, no tracking.
        </p>
      </Section>

      <Section title="Links">
        <div className="space-y-1">
          <button
            onClick={() => openExternal("https://github.com/MisterTea/SuiteMail")}
            className="flex items-center gap-3 w-full px-4 py-2.5 rounded-lg bg-bg-secondary hover:bg-bg-hover transition-colors text-left"
          >
            <Github size={16} className="text-text-tertiary shrink-0" />
            <div className="min-w-0 flex-1">
              <span className="text-sm text-text-primary">GitHub Repository</span>
              <p className="text-xs text-text-tertiary">MisterTea/SuiteMail</p>
            </div>
            <ExternalLink size={14} className="text-text-tertiary shrink-0" />
          </button>
        </div>
      </Section>

      <Section title="License">
        <div className="px-4 py-3 bg-bg-secondary rounded-lg">
          <div className="flex items-center gap-2 mb-2">
            <Scale size={15} className="text-text-tertiary" />
            <span className="text-sm font-medium text-text-primary">Apache License 2.0</span>
          </div>
          <p className="text-xs text-text-secondary leading-relaxed mb-3">
            Licensed under the Apache License, Version 2.0. You may obtain a copy of the License at{" "}
            <button
              onClick={() => openExternal("https://www.apache.org/licenses/LICENSE-2.0")}
              className="text-accent hover:text-accent-hover transition-colors"
            >
              apache.org/licenses/LICENSE-2.0
            </button>
          </p>
          <p className="text-xs text-text-tertiary leading-relaxed">
            Copyright 2025-2026 SuiteMail. You may use, distribute, and modify this software under the terms of the Apache 2.0 license. This software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.
          </p>
        </div>
      </Section>
    </>
  );
}


function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-text-secondary">{label}</span>
      <span className="text-sm text-text-primary font-mono">{value}</span>
    </div>
  );
}

function ShortcutsTab() {
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const keyMap = useShortcutStore((s) => s.keyMap);
  const setKey = useShortcutStore((s) => s.setKey);
  const resetKey = useShortcutStore((s) => s.resetKey);
  const resetAll = useShortcutStore((s) => s.resetAll);
  const defaults = getDefaultKeyMap();
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [composeShortcut, setComposeShortcut] = useState(DEFAULT_SHORTCUT);
  const [recordingGlobal, setRecordingGlobal] = useState(false);
  const globalRecorderRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const current = getCurrentShortcut();
    if (current) setComposeShortcut(current);
    setShortcutError(getComposeShortcutError());
  }, []);

  const handleGlobalRecord = useCallback((e: React.KeyboardEvent) => {
    if (!recordingGlobal) return;
    e.preventDefault();
    e.stopPropagation();

    const parts: string[] = [];
    if (e.ctrlKey || e.metaKey) parts.push("CmdOrCtrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");

    const key = e.key;
    if (key !== "Control" && key !== "Meta" && key !== "Shift" && key !== "Alt") {
      parts.push(key.length === 1 ? key.toUpperCase() : key);
      const shortcut = parts.join("+");
      setRecordingGlobal(false);
      setShortcutError(null);
      registerComposeShortcut(shortcut).then(() => setComposeShortcut(shortcut)).catch((err) => {
        setShortcutError(err instanceof Error ? err.message : String(err));
      });
    }
  }, [recordingGlobal]);

  const handleKeyRecord = useCallback((e: React.KeyboardEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();

    const parts: string[] = [];
    if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");

    const key = e.key;
    if (key === "Control" || key === "Meta" || key === "Shift" || key === "Alt") return;

    if (parts.length > 0) {
      parts.push(key.length === 1 ? key.toUpperCase() : key);
    } else {
      parts.push(key);
    }

    setKey(id, parts.join("+"));
    setRecordingId(null);
  }, [setKey]);

  const hasCustom = Object.entries(keyMap).some(([id, keys]) => defaults[id] !== keys);

  return (
    <>
      <Section title="Global Shortcut">
        {shortcutError && <p role="alert" className="text-xs text-danger mb-2">{shortcutError}</p>}
        <div className="flex items-center justify-between">
          <div>
            <span className="text-sm text-text-secondary">Quick compose</span>
            <p className="text-xs text-text-tertiary mt-0.5">
              Open compose window from any app
            </p>
            {/linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent) && (
              <p className="text-xs text-text-tertiary mt-0.5">On Wayland, approve the shortcut in your desktop's permission dialog. Your desktop settings control the final binding.</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <kbd className="text-xs bg-bg-tertiary px-2 py-1 rounded border border-border-primary font-mono">
              {composeShortcut}
            </kbd>
            <button
              ref={globalRecorderRef}
              onClick={() => setRecordingGlobal(true)}
              onKeyDown={handleGlobalRecord}
              onBlur={() => setRecordingGlobal(false)}
              className={`text-xs px-2.5 py-1 rounded-md transition-colors ${
                recordingGlobal
                  ? "bg-accent text-white"
                  : "bg-bg-tertiary text-text-secondary hover:text-text-primary border border-border-primary"
              }`}
            >
              {recordingGlobal ? "Press keys..." : "Change"}
            </button>
          </div>
        </div>
      </Section>

      <div className="flex items-center justify-between mb-4">
        <p className="text-sm text-text-tertiary">
          Click a shortcut to rebind it. Press any key or key combination to set.
        </p>
        {hasCustom && (
          <button
            onClick={resetAll}
            className="text-xs text-accent hover:text-accent-hover transition-colors shrink-0 ml-4"
          >
            Reset all
          </button>
        )}
      </div>
      {SHORTCUTS.map((section) => (
        <Section key={section.category} title={section.category}>
          <div className="space-y-1">
            {section.items.map((item) => {
              const currentKey = keyMap[item.id] ?? item.keys;
              const isDefault = currentKey === defaults[item.id];
              const isRecording = recordingId === item.id;

              return (
                <div
                  key={item.id}
                  className="flex items-center justify-between py-2 px-1"
                >
                  <span className="text-sm text-text-secondary">
                    {item.desc}
                  </span>
                  <div className="flex items-center gap-2 ml-4 shrink-0">
                    <button
                      onClick={() => setRecordingId(isRecording ? null : item.id)}
                      onKeyDown={(e) => {
                        if (isRecording) handleKeyRecord(e, item.id);
                      }}
                      onBlur={() => { if (isRecording) setRecordingId(null); }}
                      className={`text-xs px-2.5 py-1 rounded-md font-mono transition-colors ${
                        isRecording
                          ? "bg-accent text-white"
                          : "bg-bg-tertiary text-text-tertiary hover:text-text-primary border border-border-primary"
                      }`}
                    >
                      {isRecording ? "Press key..." : currentKey}
                    </button>
                    {!isDefault && (
                      <button
                        onClick={() => resetKey(item.id)}
                        className="text-xs text-text-tertiary hover:text-text-primary"
                        title={`Reset to ${defaults[item.id]}`}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>
      ))}
    </>
  );
}

function ImapCalDavSection({ accountId }: { accountId: string }) {
  const accounts = useAccountStore((s) => s.accounts);
  const [account, setAccount] = useState<DbAccount | null>(null);

  useEffect(() => {
    let cancelled = false;
    setAccount(null);
    void getAccount(accountId).then((loaded) => {
      if (!cancelled) setAccount(loaded);
    });
    return () => { cancelled = true; };
  }, [accountId]);

  const activeUiAccount = accounts.find((a) => a.id === accountId);
  const isImap = activeUiAccount?.provider === "imap";

  if (!isImap || !account) return null;

  return (
    <Section title="Calendar (CalDAV)">
      <CalDavSettingsInline key={account.id} account={account} onSaved={() => {
        // Reload account
        void getAccount(account.id).then(setAccount);
      }} />
    </Section>
  );
}

function CalDavSettingsInline({ account, onSaved }: { account: DbAccount; onSaved: () => void }) {
  const [CalDav, setCalDav] = useState<typeof import("@/components/settings/CalDavSettings").CalDavSettings | null>(null);

  useEffect(() => {
    import("@/components/settings/CalDavSettings").then((m) => setCalDav(() => m.CalDavSettings));
  }, []);

  if (!CalDav) return <div className="text-xs text-text-tertiary">Loading...</div>;

  return <CalDav account={account} onSaved={onSaved} />;
}

function SidebarNavEditor() {
  const sidebarNavConfig = useUIStore((s) => s.sidebarNavConfig);
  const setSidebarNavConfig = useUIStore((s) => s.setSidebarNavConfig);

  const items: SidebarNavItem[] = (() => {
    if (!sidebarNavConfig) return ALL_NAV_ITEMS.map((i) => ({ id: i.id, visible: true }));
    // Append any ALL_NAV_ITEMS entries missing from saved config (e.g. newly added sections)
    const savedIds = new Set(sidebarNavConfig.map((i) => i.id));
    const missing = ALL_NAV_ITEMS.filter((i) => !savedIds.has(i.id)).map((i) => ({ id: i.id, visible: true }));
    return [...sidebarNavConfig, ...missing];
  })();
  const navLookup = new Map(ALL_NAV_ITEMS.map((n) => [n.id, n]));

  const moveItem = (index: number, direction: -1 | 1) => {
    const next = [...items];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    const a = next[index];
    const b = next[target];
    if (!a || !b) return;
    next[index] = b;
    next[target] = a;
    setSidebarNavConfig(next);
  };

  const toggleItem = (index: number) => {
    const next = [...items];
    const current = next[index];
    // Inbox cannot be hidden
    if (!current || current.id === "inbox") return;
    next[index] = { ...current, visible: !current.visible };
    setSidebarNavConfig(next);
  };

  const resetToDefaults = () => {
    setSidebarNavConfig(ALL_NAV_ITEMS.map((i) => ({ id: i.id, visible: true })));
  };

  const isDefault =
    !sidebarNavConfig ||
    (items.length === ALL_NAV_ITEMS.length &&
      items.every((item, i) => item.id === ALL_NAV_ITEMS[i]?.id && item.visible));

  return (
    <SettingsTray title="Sidebar">
      <div className="space-y-1">
        {items.map((item, index) => {
          const nav = navLookup.get(item.id);
          if (!nav) return null;
          const Icon = nav.icon;
          const isInbox = item.id === "inbox";
          return (
            <div
              key={item.id}
              className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors ${
                item.visible ? "text-text-primary" : "text-text-tertiary"
              }`}
            >
              <button
                onClick={() => moveItem(index, -1)}
                disabled={index === 0}
                className="p-0.5 rounded text-text-tertiary hover:text-text-primary disabled:opacity-25 disabled:cursor-not-allowed transition-colors"
                title="Move up"
                aria-label={`Move ${nav.label} up`}
              >
                <ChevronUp size={14} />
              </button>
              <button
                onClick={() => moveItem(index, 1)}
                disabled={index === items.length - 1}
                className="p-0.5 rounded text-text-tertiary hover:text-text-primary disabled:opacity-25 disabled:cursor-not-allowed transition-colors"
                title="Move down"
                aria-label={`Move ${nav.label} down`}
              >
                <ChevronDown size={14} />
              </button>
              <Icon size={16} className="shrink-0 ml-1" />
              <span className="flex-1 truncate">{nav.label}</span>
              <button
                onClick={() => toggleItem(index)}
                role="switch"
                aria-checked={item.visible}
                aria-label={`${nav.label} visibility`}
                disabled={isInbox}
                className="inline-flex shrink-0 items-center justify-center"
                title={isInbox ? "Inbox is always visible" : item.visible ? "Hide" : "Show"}
              >
                <span aria-hidden="true" className={`relative w-10 h-5 rounded-full transition-colors shrink-0 ${
                  isInbox
                    ? "bg-accent/40 cursor-not-allowed"
                    : item.visible
                      ? "bg-accent cursor-pointer"
                      : "bg-bg-tertiary cursor-pointer"
                }`}>
                  <span
                    className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                      item.visible ? "translate-x-5" : ""
                    }`}
                  />

                </span>
              </button>
            </div>
          );
        })}
      </div>
      {!isDefault && (
        <button
          onClick={resetToDefaults}
          className="flex items-center gap-1.5 text-xs text-accent hover:text-accent-hover mt-2 transition-colors"
        >
          <RotateCcw size={12} />
          Reset to defaults
        </button>
      )}
    </SettingsTray>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <h3 className="text-xs font-semibold uppercase tracking-wider text-text-tertiary mb-3">
        {title}
      </h3>
      <div className="space-y-3">{children}</div>
    </div>
  );
}

function SettingRow({
  label,
  children,
  stacked = false,
}: {
  label: string;
  children: React.ReactNode;
  stacked?: boolean;
}) {
  return (
    <div className={stacked ? "flex flex-col items-start gap-2" : "flex items-center justify-between"}>
      <label className="text-sm text-text-secondary">{label}</label>
      {children}
    </div>
  );
}

function MailboxComposingPreferences({ accountId }: { accountId: string }) {
  const [values, setValues] = useState<typeof COMPOSING_DEFAULTS | null>(null);
  const [saving, setSaving] = useState<Partial<Record<ComposingSetting, boolean>>>({});
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const keys = Object.keys(COMPOSING_DEFAULTS) as ComposingSetting[];
    void Promise.all(keys.map(async (key) => [key, await getMailboxComposingSetting(accountId, key)] as const))
      .then((entries) => {
        if (active) setValues(Object.fromEntries(entries) as typeof COMPOSING_DEFAULTS);
      })
      .catch(() => { if (active) setError("Couldn’t load composing preferences."); });
    return () => { active = false; };
  }, [accountId]);

  const save = async (key: ComposingSetting, value: string) => {
    setError("");
    setSaving((previous) => ({ ...previous, [key]: true }));
    try {
      await setMailboxComposingSetting(accountId, key, value);
      setValues((previous) => previous && { ...previous, [key]: value });
    } catch {
      setError("Couldn’t save the composing preference.");
    } finally {
      setSaving((previous) => ({ ...previous, [key]: false }));
    }
  };

  const select = (key: ComposingSetting, label: string, options: Record<string, string>) => (
    <SettingRow label={label}>
      <select
        aria-label={label}
        value={values?.[key] ?? COMPOSING_DEFAULTS[key]}
        disabled={!values || saving[key]}
        onChange={(event) => void save(key, event.target.value)}
        className="w-48 max-w-full bg-bg-tertiary text-text-primary text-sm px-3 py-1.5 rounded-md border border-border-primary focus:border-accent outline-none"
      >
        {Object.entries(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </SettingRow>
  );

  const toggle = (key: ComposingSetting, label: string, description: string) => (
    <ToggleRow
      key={key}
      label={label}
      description={description}
      checked={(values?.[key] ?? COMPOSING_DEFAULTS[key]) === "true"}
      disabled={!values || saving[key]}
      onToggle={() => void save(key, String(values?.[key] !== "true"))}
    />
  );

  return (
    <>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <Section title="Sending">
        {select("undo_send_delay_seconds", "Undo send delay", { 5: "5 seconds", 10: "10 seconds", 30: "30 seconds" })}
        {toggle("send_and_archive", "Send and archive", "Automatically archive threads after sending a reply")}
      </Section>
      <Section title="Send checks">
        {SEND_CHECKS.map(({ key, label, description }) => toggle(key, label, description))}
      </Section>
      <Section title="Behavior">
        {select("default_reply_mode", "Default reply action", { reply: "Reply", replyAll: "Reply All" })}
        {select("mark_as_read_behavior", "Mark as read", { instant: "Instantly", "2s": "After 2 seconds", manual: "Manually" })}
      </Section>
    </>
  );
}

function MailboxNotificationsTab({ accounts, activeAccountId }: { accounts: Account[]; activeAccountId: string | null }) {
  const mailAccounts = accounts.filter((account) => account.provider !== "caldav");
  const account = mailAccounts.find((account) => account.id === activeAccountId);
  if (!account) return <p className="text-sm text-text-tertiary">No mail accounts connected</p>;

  return <MailboxNotificationSettings key={account.id} account={account} />;
}

function MailboxNotificationSettings({ account }: { account: Account }) {
  const [preferences, setPreferences] = useState<{ enabled: boolean; smart: boolean; categories: Set<string> } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [permissionMessage, setPermissionMessage] = useState("");

  useEffect(() => {
    let active = true;
    Promise.all([areMailboxNotificationsEnabled(account.id), getMailboxNotificationFilters(account.id)])
      .then(([enabled, filters]) => {
        if (active) setPreferences({ enabled, ...filters });
      })
      .catch(() => { if (active) setError("Couldn’t load notification settings."); });
    return () => { active = false; };
  }, [account.id]);

  const save = async (
    key: MailboxNotificationSetting,
    value: string,
    next: NonNullable<typeof preferences>,
  ) => {
    setSaving(true);
    setError("");
    try {
      await setMailboxNotificationSetting(account.id, key, value);
      setPreferences(next);
      if (key === "notifications_enabled" && next.enabled) {
        void requestMailNotificationPermission().catch(() => false);
      }
    } catch {
      setError("Couldn’t save notification settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Section title="Notifications">
        <dl className="flex items-baseline justify-between gap-3 text-sm">
          <dt className="text-text-secondary">Account</dt>
          <dd className="min-w-0 text-right text-text-primary [overflow-wrap:anywhere]">{account.email}</dd>
        </dl>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {preferences && (
          <>
            <ToggleRow
              label="Enable notifications"
              checked={preferences.enabled}
              disabled={saving}
              onToggle={() => void save("notifications_enabled", String(!preferences.enabled), { ...preferences, enabled: !preferences.enabled })}
            />
            <ToggleRow
              label="Smart notifications"
              description="Only notify for selected categories and VIP senders"
              checked={preferences.smart}
              disabled={saving}
              onToggle={() => void save("smart_notifications", String(!preferences.smart), { ...preferences, smart: !preferences.smart })}
            />
            {account.isActive && account.provider === "gmail_api" && (
              <MobileGmailPushSettings accountId={account.id} />
            )}
            {preferences.enabled && (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" onClick={async () => {
                  const allowed = await requestMailNotificationPermission().catch(() => false);
                  setPermissionMessage(allowed ? "Notifications are allowed on this device." : "Allow SuiteMail notifications in your device settings.");
                }}>Check notification permission</Button>
                {permissionMessage && <p role="status" className="text-xs text-text-tertiary">{permissionMessage}</p>}
              </div>
            )}
          </>
        )}
      </Section>

      {preferences?.enabled && preferences.smart && (
        <Section title="Category Filters">
          <div>
            <span className="text-sm text-text-secondary">Notify for categories</span>
            <div className="flex flex-wrap gap-2 mt-2">
              {(["Primary", "Updates", "Promotions", "Social", "Newsletters"] as const).map((category) => (
                <button
                  key={category}
                  aria-pressed={preferences.categories.has(category)}
                  disabled={saving}
                  onClick={() => {
                    const categories = new Set(preferences.categories);
                    if (categories.has(category)) categories.delete(category);
                    else categories.add(category);
                    void save("notify_categories", [...categories].join(","), { ...preferences, categories });
                  }}
                  className={`px-2.5 py-1 text-xs rounded-full transition-colors border ${
                    preferences.categories.has(category)
                      ? "bg-accent/15 text-accent border-accent/30"
                      : "bg-bg-tertiary text-text-tertiary border-border-primary hover:text-text-primary"
                  }`}
                >
                  {category}
                </button>
              ))}
            </div>
          </div>
        </Section>
      )}
      {preferences?.enabled && (
        <Section title="Account notifications">
          <AccountNotificationSettings accountId={account.id} />
        </Section>
      )}
    </>
  );
}

function AiAvailabilityNote({ accountId }: { accountId: string }) {
  const [ready, setReady] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    isAiAvailable(accountId).then((value) => { if (active) setReady(value); }).catch(() => { if (active) setReady(false); });
    return () => { active = false; };
  }, [accountId]);
  if (ready !== false) return null;
  return (
    <p role="status" className="text-sm text-text-secondary">
      AI features are unavailable for this mailbox. Choose Local AI with Ollama or LM Studio running, or save an API key, in Settings → AI.
    </p>
  );
}

function MailboxAiSettings({ account }: { account: Account }) {
  const accountId = account.id;
  const android = Capacitor.getPlatform() === "android";
  const [settings, setSettings] = useState<MailboxAiSettingsState | null>(null);
  const [styleAnalyzing, setStyleAnalyzing] = useState(false);
  const [styleAnalyzeDone, setStyleAnalyzeDone] = useState(false);

  useEffect(() => {
    let active = true;
    loadMailboxAiSettings(accountId)
      .then((value) => {
        if (active) setSettings(value);
      })
      .catch((err) => {
        console.error("Failed to load mailbox AI settings:", err);
      });
    return () => {
      active = false;
    };
  }, [accountId]);

  const updateBoolean = async (
    key: "ai_enabled" | "ai_auto_categorize" | "ai_auto_summarize" | "ai_mediapipe_summaries" | "ai_auto_draft_enabled" | "ai_writing_style_enabled",
    field: "aiEnabled" | "aiAutoCategorize" | "aiAutoSummarize" | "aiMediaPipeSummaries" | "aiAutoDraftEnabled" | "aiWritingStyleEnabled",
  ) => {
    if (!settings) return;
    const newVal = !settings[field];
    setSettings({ ...settings, [field]: newVal });
    await setMailboxAiBoolean(accountId, key, newVal);
  };

  return (
    <>
      <Section title="Mailbox">
        <dl className="flex items-baseline justify-between gap-3 text-sm">
          <dt className="text-text-secondary">Account</dt>
          <dd className="min-w-0 text-right text-text-primary [overflow-wrap:anywhere]">{account.email}</dd>
        </dl>
      </Section>

      {settings && (
        <>
          <AiAvailabilityNote accountId={accountId} />
          <Section title="Features">
            <ToggleRow
              label="Enable AI features"
              description="Master toggle for all AI functionality in this mailbox"
              checked={settings.aiEnabled}
              onToggle={() => void updateBoolean("ai_enabled", "aiEnabled")}
            />
            <ToggleRow
              label="Auto-categorize inbox"
              description="Use AI to refine rule-based categorization"
              checked={settings.aiAutoCategorize}
              onToggle={() => void updateBoolean("ai_auto_categorize", "aiAutoCategorize")}
            />
            <ToggleRow
              label="Auto-summarize threads"
              description={android
                ? "Show summaries in the inbox and individual mail notifications"
                : "Generate short previews for inbox conversations"}
              checked={settings.aiAutoSummarize}
              onToggle={() => void updateBoolean("ai_auto_summarize", "aiAutoSummarize")}
            />
            {android && (
              <>
                <ToggleRow
                  label="Use on-device AI summaries"
                  description="Summarize mail offline with MediaPipe. Turn off to show a selected sentence from the email."
                  checked={settings.aiMediaPipeSummaries}
                  onToggle={() => void updateBoolean("ai_mediapipe_summaries", "aiMediaPipeSummaries")}
                />
                <button
                  type="button"
                  onClick={() => void platformOpenUrl("https://gemma.ai/resources/terms/")}
                  className="text-xs text-accent hover:underline"
                >
                  Gemma Terms of Use
                </button>
              </>
            )}
          </Section>

          <Section title="Auto-Draft Replies">
            <ToggleRow
              label="Auto-draft replies"
              description="Pre-populate the reply editor with an AI-generated draft"
              checked={settings.aiAutoDraftEnabled}
              onToggle={() => void updateBoolean("ai_auto_draft_enabled", "aiAutoDraftEnabled")}
            />
            <ToggleRow
              label="Learn writing style"
              description="Analyze your sent emails to match your tone and voice"
              checked={settings.aiWritingStyleEnabled}
              onToggle={() => void updateBoolean("ai_writing_style_enabled", "aiWritingStyleEnabled")}
            />
            {settings.aiWritingStyleEnabled && (
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm text-text-secondary">Writing style profile</span>
                  <p className="text-xs text-text-tertiary mt-0.5">
                    Reanalyze your writing style from recent sent emails
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="md"
                  onClick={async () => {
                    setStyleAnalyzing(true);
                    setStyleAnalyzeDone(false);
                    try {
                      const { refreshWritingStyle } = await import("@/services/ai/writingStyleService");
                      await refreshWritingStyle(accountId);
                      setStyleAnalyzeDone(true);
                      setTimeout(() => setStyleAnalyzeDone(false), 3000);
                    } catch (err) {
                      console.error("Style analysis failed:", err);
                    } finally {
                      setStyleAnalyzing(false);
                    }
                  }}
                  disabled={styleAnalyzing}
                  className="bg-bg-tertiary text-text-primary border border-border-primary"
                >
                  {styleAnalyzing ? "Analyzing..." : styleAnalyzeDone ? "Done!" : "Reanalyze"}
                </Button>
              </div>
            )}
          </Section>

          <Section title="Categories">
            <p className="text-xs text-text-tertiary mb-1">
              Incoming emails are automatically sorted using rule-based heuristics (Gmail labels, sender domain, headers). When AI is enabled, it refines results for better accuracy.
            </p>
            <p className="text-xs text-text-tertiary mb-3">
              Enable auto-archive to skip the inbox for specific categories.
            </p>
            {(["Updates", "Promotions", "Social", "Newsletters"] as const).map((cat) => (
              <ToggleRow
                key={cat}
                label={`Auto-archive ${cat}`}
                description={`Skip inbox for ${cat.toLowerCase()} emails`}
                checked={settings.autoArchiveCategories.has(cat)}
                onToggle={async () => {
                  const next = new Set(settings.autoArchiveCategories);
                  if (next.has(cat)) next.delete(cat);
                  else next.add(cat);
                  setSettings({ ...settings, autoArchiveCategories: next });
                  await setMailboxAutoArchiveCategories(accountId, next);
                }}
              />
            ))}
          </Section>
        </>
      )}

      <Section title="Bundling & Delivery Schedules">
        <p className="text-xs text-text-tertiary mb-3">
          Collapse categories into a single row in the inbox. Optionally set a delivery schedule to batch emails.
        </p>
        <BundleSettings accountId={accountId} />
      </Section>

      <Section title="Vector Database & Semantic Search">
        <p className="text-xs text-text-tertiary mb-3">
          SuperMail indexes email text into dense 384-dimensional vector embeddings, enabling natural language synonym search and agentic queries in Ask Inbox.
        </p>
        <VectorDatabaseSettings accountId={accountId} />
      </Section>
    </>
  );
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function BundleSettings({ accountId }: { accountId: string }) {
  const [rules, setRules] = useState<Record<string, { bundled: boolean; delivery: boolean; days: number[]; hour: number; minute: number }>>({});

  useEffect(() => {
    if (!accountId) return;
    let active = true;
    void getBundleRules(accountId).then((dbRules) => {
      if (!active) return;
      const map: typeof rules = {};
      for (const r of dbRules) {
        let schedule = { days: [6], hour: 9, minute: 0 };
        try {
          if (r.delivery_schedule) schedule = JSON.parse(r.delivery_schedule);
        } catch { /* use defaults */ }
        map[r.category] = {
          bundled: r.is_bundled === 1,
          delivery: r.delivery_enabled === 1,
          days: schedule.days,
          hour: schedule.hour,
          minute: schedule.minute,
        };
      }
      setRules(map);
    });
    return () => {
      active = false;
    };
  }, [accountId]);

  const saveRule = async (category: string, update: Partial<typeof rules[string]>) => {
    if (!accountId) return;
    const current = rules[category] ?? { bundled: false, delivery: false, days: [6], hour: 9, minute: 0 };
    const merged = { ...current, ...update };
    setRules((prev) => ({ ...prev, [category]: merged }));
    await setBundleRule(
      accountId,
      category,
      merged.bundled,
      merged.delivery,
      merged.delivery ? { days: merged.days, hour: merged.hour, minute: merged.minute } : null,
    );
  };

  return (
    <div className="space-y-4">
      {(["Newsletters", "Promotions", "Social", "Updates"] as const).map((cat) => {
        const rule = rules[cat];
        return (
          <div key={cat} className="py-3 px-4 bg-bg-secondary rounded-lg space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-text-primary">{cat}</span>
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input
                    type="checkbox"
                    checked={rule?.bundled ?? false}
                    onChange={() => saveRule(cat, { bundled: !(rule?.bundled ?? false) })}
                    className="accent-accent"
                  />
                  Bundle
                </label>
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input
                    type="checkbox"
                    checked={rule?.delivery ?? false}
                    onChange={() => saveRule(cat, { delivery: !(rule?.delivery ?? false) })}
                    className="accent-accent"
                  />
                  Schedule
                </label>
              </div>
            </div>
            {rule?.delivery && (
              <div className="space-y-2 pt-1">
                <div className="flex gap-1">
                  {DAY_NAMES.map((name, idx) => (
                    <button
                      key={name}
                      onClick={() => {
                        const days = rule.days.includes(idx)
                          ? rule.days.filter((d) => d !== idx)
                          : [...rule.days, idx].sort();
                        saveRule(cat, { days });
                      }}
                      className={`w-8 h-7 text-[0.625rem] rounded transition-colors ${
                        rule.days.includes(idx)
                          ? "bg-accent text-white"
                          : "bg-bg-tertiary text-text-tertiary border border-border-primary"
                      }`}
                    >
                      {name}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-text-tertiary">at</span>
                  <input
                    type="time"
                    value={`${String(rule.hour).padStart(2, "0")}:${String(rule.minute).padStart(2, "0")}`}
                    onChange={(e) => {
                      const [h, m] = e.target.value.split(":").map(Number);
                      saveRule(cat, { hour: h ?? 9, minute: m ?? 0 });
                    }}
                    className="bg-bg-tertiary text-text-primary text-xs px-2 py-1 rounded border border-border-primary"
                  />
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between">
      <div>
        <span className="text-sm text-text-secondary">{label}</span>
        {description && (
          <p className="text-xs text-text-tertiary mt-0.5">{description}</p>
        )}
      </div>
      <button
        onClick={onToggle}
        disabled={disabled}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className="inline-flex shrink-0 items-center justify-center ml-4"
      >
        <span aria-hidden="true" className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${
          checked ? "bg-accent" : "bg-bg-tertiary"
        }`}>
          <span
            className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full transition-transform shadow ${
              checked ? "translate-x-5" : ""
            }`}
          />

        </span>
      </button>
    </div>
  );
}

function VectorDatabaseSettings({ accountId }: { accountId: string }) {
  const [stats, setStats] = useState<{ totalMessages: number; embeddedCount: number } | null>(null);
  const [statusText, setStatusText] = useState<string>("idle");
  const [isProcessing, setIsProcessing] = useState(false);

  const loadStats = useCallback(async () => {
    try {
      const { getEmbeddingStats } = await import("@/services/db/embeddings");
      const res = await getEmbeddingStats(accountId);
      setStats(res);
    } catch (err) {
      console.error("Failed to load embedding stats:", err);
    }
  }, [accountId]);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  const handleIndexUnembedded = async () => {
    if (!accountId) return;
    setIsProcessing(true);
    setStatusText("Indexing...");
    try {
      const { indexAllForAccount } = await import("@/services/ai/embeddingIndexer");
      await indexAllForAccount(accountId, (indexed) => {
        setStatusText(`Indexed ${indexed} messages...`);
      });
      await loadStats();
      setStatusText("Complete!");
      setTimeout(() => setStatusText("idle"), 3000);
    } catch (err) {
      console.error("Indexing failed:", err);
      setStatusText("Failed");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleReindexAll = async () => {
    if (!accountId) return;
    setIsProcessing(true);
    setStatusText("Clearing index...");
    try {
      const { clearAllEmbeddings } = await import("@/services/db/embeddings");
      await clearAllEmbeddings(accountId);
      setStatusText("Re-indexing...");
      const { indexAllForAccount } = await import("@/services/ai/embeddingIndexer");
      await indexAllForAccount(accountId, (indexed) => {
        setStatusText(`Indexed ${indexed} messages...`);
      });
      await loadStats();
      setStatusText("Re-indexed all!");
      setTimeout(() => setStatusText("idle"), 3000);
    } catch (err) {
      console.error("Re-indexing failed:", err);
      setStatusText("Failed");
    } finally {
      setIsProcessing(false);
    }
  };

  const percent = stats && stats.totalMessages > 0
    ? Math.min(100, Math.round((stats.embeddedCount / stats.totalMessages) * 100))
    : 100;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-medium text-text-primary">
            Vector Embeddings ({stats ? `${stats.embeddedCount} / ${stats.totalMessages}` : "Loading..."})
          </div>
          <p className="text-xs text-text-tertiary mt-0.5">
            Local 384-dimensional dense vectors powering semantic synonym search and AI agent tools.
          </p>
        </div>
        <div className="text-xs font-medium text-text-secondary">
          {percent}% Indexed
        </div>
      </div>

      <div className="w-full bg-bg-tertiary rounded-full h-2 overflow-hidden border border-border-primary">
        <div
          className="bg-accent h-full transition-all duration-300"
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="flex items-center gap-3">
        <Button
          variant="secondary"
          size="sm"
          onClick={handleIndexUnembedded}
          disabled={isProcessing || !accountId || (stats !== null && stats.embeddedCount >= stats.totalMessages)}
          className="bg-bg-tertiary text-text-primary border border-border-primary"
        >
          {statusText.startsWith("Indexing") ? statusText : "Index Unembedded"}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={handleReindexAll}
          disabled={isProcessing || !accountId}
          className="bg-bg-tertiary text-text-primary border border-border-primary"
        >
          {statusText.startsWith("Re-indexing") ? statusText : "Re-index All"}
        </Button>
        {statusText !== "idle" && (
          <span className="text-xs text-text-tertiary">{statusText}</span>
        )}
      </div>
    </div>
  );
}

function mailboxProviderLabel(provider: string): string {
  switch (provider) {
    case "gmail_api":
    case "gmail":
      return "Gmail";
    case "imap":
      return "IMAP";
    case "msgraph":
      return "Microsoft 365";
    case "ews":
      return "Exchange";
    case "proton":
      return "Proton";
    case "sandbox":
      return "Sandbox";
    default:
      return provider;
  }
}

function ContactsSyncSection() {
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);

  const handleSync = async () => {
    setSyncing(true);
    setSyncStatus("Syncing contacts...");
    try {
      const { syncAllContacts } = await import("@/services/contacts/contactsSync");
      const { totalSynced } = await syncAllContacts();
      setSyncStatus(`Successfully synced ${totalSynced} contact${totalSynced === 1 ? "" : "s"}!`);
      setTimeout(() => setSyncStatus(null), 4000);
    } catch (err) {
      console.error("Contacts sync failed:", err);
      setSyncStatus("Sync failed. Check connection.");
      setTimeout(() => setSyncStatus(null), 4000);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="flex items-center justify-between py-2 px-3 bg-bg-secondary rounded-lg border border-border-primary text-xs">
      <div>
        <div className="font-medium text-text-primary">Two-Way Address Book Sync</div>
        <p className="text-text-tertiary text-[0.7rem] mt-0.5">
          Syncs contacts from all connected mailboxes with supported Google or CardDAV address books into your shared contact book.
        </p>
      </div>
      <div className="flex items-center gap-2">
        {syncStatus && (
          <span className="text-text-secondary text-[0.7rem]">{syncStatus}</span>
        )}
        <Button
          variant="secondary"
          size="sm"
          onClick={handleSync}
          disabled={syncing}
          className="bg-bg-tertiary text-text-primary border border-border-primary"
        >
          {syncing ? "Syncing..." : "Sync Contacts Now"}
        </Button>
      </div>
    </div>
  );
}
