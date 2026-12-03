import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { refreshAccessToken, startOAuthFlow } from "./auth";
import * as platform from "@/platform";

vi.mock("@/platform", () => ({
  platformInvoke: vi.fn(),
  platformOpenUrl: vi.fn(),
}));

const baseScopes = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
];
const legacyCalendarList = "https://www.googleapis.com/auth/calendar.readonly";
const narrowCalendarList = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";

describe("startOAuthFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("VITE_GOOGLE_CALENDAR_LIST_SCOPE", "0");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("throws when client ID is undefined or empty string", async () => {
    await expect(startOAuthFlow("")).rejects.toThrow(
      "Client ID is not configured. Go to Settings → Google API to add it.",
    );
  });

  it("throws when client ID is whitespace only", async () => {
    await expect(startOAuthFlow("   ")).rejects.toThrow(
      "Client ID is not configured. Go to Settings → Google API to add it.",
    );
  });

  it.each([
    { review: "0", calendarList: legacyCalendarList },
    { review: "1", calendarList: narrowCalendarList },
  ])("requests the exact desktop OAuth scopes with review flag $review", async ({ review, calendarList }) => {
    vi.stubEnv("VITE_GOOGLE_CALENDAR_LIST_SCOPE", review);
    const expectedScopes = [...baseScopes, calendarList];
    let capturedState: string | undefined;

    vi.mocked(platform.platformInvoke).mockImplementation(async (cmd: string, args: unknown) => {
      if (cmd === "start_oauth_server") {
        const payload = args as { port: number; state: string };
        capturedState = payload.state;
        return { code: "mock-auth-code", state: payload.state };
      }
      return undefined;
    });

    vi.mocked(platform.platformOpenUrl).mockResolvedValue(undefined);

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "https://oauth2.googleapis.com/token") {
        const body = init?.body?.toString() ?? "";
        // Verify no client_secret is sent for desktop oauth
        expect(body).not.toContain("client_secret");
        expect(body).toContain("code=mock-auth-code");
        expect(body).toContain("client_id=desktop-client-id");
        expect(body).toContain("code_verifier=");
        expect(body).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A17248");
        return {
          ok: true,
          json: async () => ({
            access_token: "mock-access-token",
            refresh_token: "mock-refresh-token",
            expires_in: 3600,
            token_type: "Bearer",
            scope: expectedScopes.join(" "),
          }),
        };
      }

      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return {
          ok: true,
          json: async () => ({
            email: "user@example.com",
            name: "Test User",
            picture: "https://example.com/avatar.png",
          }),
        };
      }

      return { ok: false, text: async () => "Not Found" };
    });

    vi.stubGlobal("fetch", mockFetch);

    const result = await startOAuthFlow("desktop-client-id");

    expect(result.tokens.access_token).toBe("mock-access-token");
    expect(result.userInfo.email).toBe("user@example.com");

    // Verify browser opened Google OAuth with PKCE parameters
    expect(platform.platformOpenUrl).toHaveBeenCalledTimes(1);
    const openedUrl = vi.mocked(platform.platformOpenUrl).mock.calls[0][0] as string;
    expect(openedUrl).toContain("https://accounts.google.com/o/oauth2/v2/auth");
    expect(openedUrl).toContain("client_id=desktop-client-id");
    expect(openedUrl).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A17248");
    expect(openedUrl).toContain("code_challenge=");
    expect(openedUrl).toContain("code_challenge_method=S256");
    expect(openedUrl).toContain(`state=${capturedState}`);
    expect(new URL(openedUrl).searchParams.get("scope")?.split(" ").sort()).toEqual(expectedScopes.sort());
  });

  it.each([true, false])("passes the client secret and accepts a complete grant only (%s)", async (complete) => {
    vi.mocked(platform.platformInvoke).mockImplementation(async (cmd: string, args: unknown) => {
      if (cmd === "start_oauth_server") {
        const payload = args as { port: number; state: string };
        return { code: "mock-auth-code", state: payload.state };
      }
      return undefined;
    });

    vi.mocked(platform.platformOpenUrl).mockResolvedValue(undefined);

    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "https://oauth2.googleapis.com/token") {
        const body = init?.body?.toString() ?? "";
        expect(body).toContain("client_secret=custom-secret");
        return {
          ok: true,
          json: async () => ({
            access_token: "mock-token",
            expires_in: 3600,
            token_type: "Bearer",
            scope: (complete ? [...baseScopes, legacyCalendarList] : baseScopes).join(" "),
          }),
        };
      }
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return {
          ok: true,
          json: async () => ({
            email: "user@example.com",
            name: "Test User",
            picture: "",
          }),
        };
      }
      return { ok: false, text: async () => "Not Found" };
    });

    vi.stubGlobal("fetch", mockFetch);

    const result = startOAuthFlow("desktop-client-id", "custom-secret");
    if (complete) {
      await expect(result).resolves.toMatchObject({ tokens: { access_token: "mock-token" } });
    } else {
      await expect(result).rejects.toThrow("Allow the requested Gmail and Calendar access");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  });

  it("directs users to reconnect after Google invalidates a refresh grant", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    ));
    await expect(refreshAccessToken("revoked", "desktop-client-id")).rejects.toThrow("Reconnect this Google account in Settings.");
  });
});
