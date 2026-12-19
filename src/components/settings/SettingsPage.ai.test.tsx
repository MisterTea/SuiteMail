import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  tab: "ai" as string,
  platform: "web",
  settings: {} as Record<string, string>,
  navigateToSettings: vi.fn(),
  getBundleRules: vi.fn(async () => []),
  setBundleRule: vi.fn(async () => {}),
  getEmbeddingStats: vi.fn(async () => ({ totalMessages: 10, embeddedCount: 4 })),
  refreshWritingStyle: vi.fn(async () => null),
  testOllamaConnection: vi.fn(async () => true),
  createOllamaProvider: vi.fn(),
  addAppListener: vi.fn(async (_event: string, _listener: (state: { isActive: boolean }) => void) => ({ remove: vi.fn(async () => {}) })),
}));

vi.mock("@capacitor/app", () => ({ App: { addListener: mocks.addAppListener } }));

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ tab: mocks.tab }),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/hooks/useNativePhone", () => ({
  useNativePhone: () => false,
}));

vi.mock("@/platform", () => ({
  isElectron: () => false,
  platformInvoke: vi.fn(),
}));

vi.mock("@/router/navigate", () => ({
  navigateToLabel: vi.fn(),
  navigateToSettings: (...args: unknown[]) => mocks.navigateToSettings(...args),
}));

vi.mock("@/services/db/settings", () => ({
  getSetting: vi.fn(async (key: string) => mocks.settings[key] ?? null),
  setSetting: vi.fn(async (key: string, value: string) => {
    mocks.settings[key] = value;
  }),
  getSecureSetting: vi.fn(async (key: string) => mocks.settings[key] ?? null),
  setSecureSetting: vi.fn(async (key: string, value: string) => {
    mocks.settings[key] = value;
  }),
}));

vi.mock("@/services/ai/providerManager", () => ({
  getActiveProviderName: vi.fn(async () => (mocks.settings["ai_provider"] as string) ?? "ollama"),
  isAiAvailable: vi.fn(async () => false),
  clearProviderClients: vi.fn(),
}));

vi.mock("@/services/ai/androidHostAi", () => ({
  isAndroidAiRuntime: () => false,
  isAndroidEmulator: vi.fn(async () => false),
  resolveOllamaServerUrl: vi.fn(async (url: string | null) => url ?? "http://localhost:11434"),
}));

vi.mock("@/services/ai/providers/ollamaProvider", () => ({
  createOllamaProvider: mocks.createOllamaProvider,
}));

vi.mock("@/services/db/bundleRules", () => ({
  getBundleRules: mocks.getBundleRules,
  setBundleRule: mocks.setBundleRule,
}));

vi.mock("@/services/db/embeddings", () => ({
  getEmbeddingStats: mocks.getEmbeddingStats,
  clearAllEmbeddings: vi.fn(async () => {}),
}));

vi.mock("@/services/ai/writingStyleService", () => ({
  refreshWritingStyle: mocks.refreshWritingStyle,
}));

vi.mock("@/services/attachments/cacheManager", () => ({
  getCacheSize: vi.fn(async () => 0),
  clearAllCache: vi.fn(async () => {}),
}));

vi.mock("@/services/crypto/pgpService", () => ({
  getPgpIdentity: vi.fn(async () => null),
}));

import { platformInvoke } from "@/platform";
import { SettingsPage } from "./SettingsPage";
import { useAccountStore } from "@/stores/accountStore";
import { getSettingsGroup } from "@/constants/settingsGroups";

describe("SettingsPage AI sections", () => {
  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => {
    mocks.settings = {};
    mocks.platform = "web";
    vi.clearAllMocks();
    mocks.createOllamaProvider.mockReturnValue({ testConnection: mocks.testOllamaConnection });
    useAccountStore.setState({
      accounts: [
        { id: "acc-1", email: "work@example.com", displayName: "Work", avatarUrl: null, isActive: true, provider: "gmail_api" },
        { id: "acc-2", email: "personal@example.com", displayName: "Personal", avatarUrl: null, isActive: true, provider: "imap" },
      ],
      activeAccountId: "acc-1",
    });
  });

  it("maps general AI and mailbox AI tabs to their respective groups", () => {
    expect(getSettingsGroup("ai")).toBe("general");
    expect(getSettingsGroup("mailbox-ai")).toBe("mailbox");
  });

  it("shows only AI provider settings in General settings > AI", async () => {
    mocks.tab = "ai";
    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "General settings" })).toBeInTheDocument();
    const navButtons = screen.getByRole("navigation", { name: "Settings categories" }).querySelectorAll("button");
    expect([...navButtons].map((b) => b.textContent)).toEqual(["General", "Compose", "Accounts", "Shortcuts", "AI", "About", "Developer"]);

    await waitFor(() => {
      expect(screen.getByText("Provider")).toBeInTheDocument();
    });
    expect(screen.getByText("AI Provider")).toBeInTheDocument();
    expect(screen.getByText("Local Server")).toBeInTheDocument();
    expect(screen.queryByText("API Key")).not.toBeInTheDocument();

    expect(screen.queryByText("Enable AI features")).not.toBeInTheDocument();
    expect(screen.queryByText("Auto-Draft Replies")).not.toBeInTheDocument();
    expect(screen.queryByText("Bundling & Delivery Schedules")).not.toBeInTheDocument();
    expect(screen.queryByText("Vector Database & Semantic Search")).not.toBeInTheDocument();
  });

  it("tests the local server and model shown in the form before saving", async () => {
    mocks.tab = "ai";
    mocks.settings.ollama_server_url = "http://localhost:11434";
    mocks.settings.ollama_model = "llama3.2";
    render(<SettingsPage />);

    const model = await screen.findByDisplayValue("llama3.2");
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://127.0.0.1:11434" } });
    fireEvent.change(model, { target: { value: " qwen4:35b-a3b " } });
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect(await screen.findByText("Connected!")).toBeInTheDocument();
    expect(mocks.createOllamaProvider).toHaveBeenCalledWith("http://127.0.0.1:11434", "qwen4:35b-a3b");
    expect(mocks.testOllamaConnection).toHaveBeenCalledOnce();
    expect(mocks.settings.ollama_server_url).toBe("http://localhost:11434");
    expect(mocks.settings.ollama_model).toBe("llama3.2");
  });

  it.each(["iOS", "macOS"])("tests Apple's on-device model with a sample email on %s", async (platform) => {
    if (platform === "iOS") {
      mocks.platform = "ios";
    } else {
      vi.stubGlobal("supermail", { supportsAppleIntelligence: true });
      mocks.settings["ai_provider"] = "apple";
    }
    mocks.tab = "ai";
    vi.mocked(platformInvoke).mockImplementation(async (command) => {
      if (command === "apple_model_status") return { available: true, model: "AFM 3 Core" } as never;
      if (command === "apple_model_generate") return "Morgan moved the review to Friday." as never;
      throw new Error(`Unexpected platform command: ${command}`);
    });
    render(<SettingsPage />);

    expect(await screen.findByText(/Model: AFM 3 Core/)).toBeInTheDocument();
    if (platform === "macOS") {
      expect(screen.getByRole("combobox")).toHaveValue("apple");
    }
    fireEvent.click(screen.getByRole("button", { name: "Test Apple Intelligence" }));
    expect(await screen.findByText("Sample summary: Morgan moved the review to Friday.")).toBeInTheDocument();
    expect(platformInvoke).toHaveBeenCalledWith("apple_model_generate", expect.objectContaining({
      prompt: expect.stringContaining("Orion launch review"),
    }));
  });

  it("refreshes Apple Intelligence readiness when iOS returns to the foreground", async () => {
    mocks.platform = "ios";
    mocks.tab = "ai";
    vi.mocked(platformInvoke).mockImplementation(async (command) => {
      if (command === "apple_model_status") {
        return { available: false, readiness: "preparing", message: "Apple Intelligence is getting ready." } as never;
      }
      throw new Error(`Unexpected platform command: ${command}`);
    });
    render(<SettingsPage />);
    expect(await screen.findByText("Apple Intelligence is getting ready.")).toBeInTheDocument();

    const listener = mocks.addAppListener.mock.calls[0][1];
    vi.mocked(platformInvoke).mockResolvedValueOnce({ available: false, readiness: "ready" } as never);
    act(() => listener({ isActive: false }));
    expect(screen.getByText("Apple Intelligence is getting ready.")).toBeInTheDocument();
    act(() => listener({ isActive: true }));
    expect(await screen.findByText("Apple Intelligence is ready.")).toBeInTheDocument();
  });

  it("shows the Android MediaPipe model and tracks a manually requested download", async () => {
    mocks.platform = "android";
    mocks.tab = "ai";
    let modelStatus = "missing";
    vi.mocked(platformInvoke).mockImplementation(async (command) => {
      if (command === "mediapipe_model_download") modelStatus = "waiting_for_wifi";
      return modelStatus as never;
    });
    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "MediaPipe" })).toBeInTheDocument();
    await screen.findByText("Model not downloaded.");
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Download MediaPipe model" })); });
      expect(platformInvoke).toHaveBeenCalledWith("mediapipe_model_download");
      expect(screen.getByText("Waiting for unmetered Wi-Fi.")).toBeInTheDocument();

      modelStatus = "downloading";
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(screen.getByText("Downloading the MediaPipe model…")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Download MediaPipe model" })).toBeDisabled();

      modelStatus = "ready";
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(screen.getByText("Model installed and ready to use.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Download MediaPipe model" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["ios", "android", "web"])("enables mailbox AI by default on %s and honors a mailbox override", async (platform) => {
    mocks.platform = platform;
    mocks.tab = "mailbox-ai";
    mocks.settings["ai_enabled:acc-2"] = "false";
    render(<SettingsPage />);

    const toggle = await screen.findByRole("switch", { name: "Enable AI features" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Enable AI features" })).toHaveAttribute("aria-checked", "false");
    });
  });

  it("shows mailbox-specific AI settings in Mailbox settings > AI and scopes them per account", async () => {
    mocks.tab = "mailbox-ai";
    render(<SettingsPage />);

    expect(screen.getByRole("heading", { name: "Mailbox settings" })).toBeInTheDocument();
    expect(screen.getByRole("definition")).toHaveTextContent("work@example.com");
    expect(screen.queryByRole("combobox", { name: "Mailbox account" })).not.toBeInTheDocument();
    const navButtons = screen.getByRole("navigation", { name: "Settings categories" }).querySelectorAll("button");
    expect([...navButtons].map((b) => b.textContent)).toEqual(["General", "Notifications", "Composing", "Labels", "Mail Rules", "People", "AI"]);

    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Enable AI features" })).toBeInTheDocument();
    });

    expect(screen.queryByText("AI Provider")).not.toBeInTheDocument();
    expect(screen.getByText("Auto-Draft Replies")).toBeInTheDocument();
    expect(screen.getByText("Categories")).toBeInTheDocument();
    expect(screen.getByText("Bundling & Delivery Schedules")).toBeInTheDocument();
    expect(screen.getByText("Vector Database & Semantic Search")).toBeInTheDocument();

    // Disable AI features for work@example.com (acc-1)
    const aiToggle = screen.getByRole("switch", { name: "Enable AI features" });
    expect(aiToggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(aiToggle);
    await waitFor(() => {
      expect(aiToggle).toHaveAttribute("aria-checked", "false");
    });
    expect(mocks.settings["ai_enabled:acc-1"]).toBe("false");

    // Switch mailbox to personal@example.com (acc-2): AI features should still be enabled
    act(() => useAccountStore.setState({ activeAccountId: "acc-2" }));
    expect(screen.getByRole("definition")).toHaveTextContent("personal@example.com");
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Enable AI features" })).toHaveAttribute("aria-checked", "true");
    });
    expect(mocks.getEmbeddingStats).toHaveBeenCalledWith("acc-2");
    expect(mocks.getBundleRules).toHaveBeenCalledWith("acc-2");
  });
});
