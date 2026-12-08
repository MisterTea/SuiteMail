import {
  getAllAccounts,
  getAccount,
  getAccountByEmail,
  insertImapAccount,
  insertAccount,
  saveGmailAccount,
  deleteAccount,
  updateAccountTokens,
  updateAccountSyncState,
  reconnectMailboxOAuth,
  saveMailboxTokenRefresh,
} from "./accounts";
import { createMockGmailAccount, createMockImapAccount } from "@/test/mocks";

const mockExecute = vi.fn();
const mockSelect = vi.fn();

vi.mock("./connection", () => ({
  getDb: vi.fn(() => ({
    execute: (...args: unknown[]) => mockExecute(...args),
    select: (...args: unknown[]) => mockSelect(...args),
  })),
  selectFirstBy: vi.fn(),
}));

vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn((val: string) => Promise.resolve(`enc:${val}`)),
  decryptValue: vi.fn((val: string) => Promise.resolve(val.replace("enc:", ""))),
  isEncrypted: vi.fn((val: string) => val.startsWith("enc:")),
}));

import { selectFirstBy } from "./connection";

const mockSelectFirstBy = vi.mocked(selectFirstBy);

describe("accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getAccount", () => {
    it("returns null for non-existent account", async () => {
      mockSelectFirstBy.mockResolvedValue(null);

      const result = await getAccount("nonexistent");

      expect(result).toBeNull();
    });

    it("returns a Gmail account with decrypted tokens", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockGmailAccount());

      const result = await getAccount("acc-gmail");

      expect(result).not.toBeNull();
      expect(result!.id).toBe("acc-gmail");
      expect(result!.provider).toBe("gmail_api");
      expect(result!.access_token).toBe("access-token");
      expect(result!.refresh_token).toBe("refresh-token");
    });

    it("returns an IMAP account with decrypted imap_password", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockImapAccount());

      const result = await getAccount("acc-imap");

      expect(result).not.toBeNull();
      expect(result!.provider).toBe("imap");
      expect(result!.imap_host).toBe("imap.example.com");
      expect(result!.imap_port).toBe(993);
      expect(result!.imap_security).toBe("tls");
      expect(result!.smtp_host).toBe("smtp.example.com");
      expect(result!.smtp_port).toBe(465);
      expect(result!.smtp_security).toBe("tls");
      expect(result!.auth_method).toBe("password");
      expect(result!.imap_password).toBe("secret-password");
    });

    it("handles IMAP account with null imap_password gracefully", async () => {
      mockSelectFirstBy.mockResolvedValue(
        createMockImapAccount({ imap_password: null }),
      );

      const result = await getAccount("acc-imap");

      expect(result!.imap_password).toBeNull();
    });
  });

  it("rejects reconnect when the original mailbox no longer matches", async () => {
    const account = createMockGmailAccount({ provider: "msgraph", auth_method: "oauth2" });
    mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });
    await expect(reconnectMailboxOAuth(account, {
      accessToken: "access", refreshToken: "refresh", tokenExpiresAt: 1234,
      oauthClientId: "client", oauthClientSecret: null, oauthTenant: "organizations", oauthRedirectUri: "",
    })).rejects.toThrow("The mailbox changed during reconnect.");
    expect(mockExecute).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("WHERE id = $8 AND lower(email) = lower($9) AND provider = $10 AND auth_method = $11"),
      ["enc:access", "enc:refresh", 1234, "client", null, "organizations", "", account.id, account.email, "msgraph", "oauth2"],
    );
  });

  it("prevents a background refresh from overwriting newly reconnected credentials", async () => {
    const account = createMockGmailAccount({
      provider: "msgraph", oauth_provider: "microsoft_graph", access_token: "old-access", refresh_token: "old-refresh",
    });
    mockSelectFirstBy.mockResolvedValueOnce({ access_token: "enc:old-access", refresh_token: "enc:old-refresh" });
    mockExecute.mockResolvedValueOnce({ rowsAffected: 0 });
    await expect(saveMailboxTokenRefresh(account, "refresh-result", "rotated-refresh", 1234))
      .rejects.toThrow("Mailbox credentials changed during token refresh.");
    expect(mockExecute).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("access_token IS $7 AND refresh_token IS $8"),
      ["enc:refresh-result", "enc:rotated-refresh", 1234, account.id, "msgraph", "microsoft_graph", "enc:old-access", "enc:old-refresh"],
    );
  });

  describe("getAccountByEmail", () => {
    it("returns account matching email", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockImapAccount());

      const result = await getAccountByEmail("user@example.com");

      expect(mockSelectFirstBy).toHaveBeenCalledWith(
        "SELECT * FROM accounts WHERE lower(email) = lower($1)",
        ["user@example.com"],
      );
      expect(result).not.toBeNull();
      expect(result!.email).toBe("user@example.com");
    });

    it("returns null when email not found", async () => {
      mockSelectFirstBy.mockResolvedValue(null);

      const result = await getAccountByEmail("unknown@example.com");

      expect(result).toBeNull();
    });
  });

  describe("getAllAccounts", () => {
    it("returns all accounts with decrypted tokens", async () => {
      mockSelect.mockResolvedValue([createMockGmailAccount(), createMockImapAccount()]);

      const result = await getAllAccounts();

      expect(result).toHaveLength(2);
      expect(result[0]!.provider).toBe("gmail_api");
      expect(result[0]!.access_token).toBe("access-token");
      expect(result[1]!.provider).toBe("imap");
      expect(result[1]!.imap_password).toBe("secret-password");
    });

    it("returns empty array when no accounts exist", async () => {
      mockSelect.mockResolvedValue([]);

      const result = await getAllAccounts();

      expect(result).toEqual([]);
    });

    it("decrypts imap_password for IMAP accounts in the list", async () => {
      mockSelect.mockResolvedValue([createMockImapAccount()]);

      const result = await getAllAccounts();

      expect(result[0]!.imap_password).toBe("secret-password");
    });
  });

  describe("insertImapAccount", () => {
    it("inserts IMAP account with encrypted password", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "new-imap",
        email: "user@fastmail.com",
        displayName: "Fastmail User",
        avatarUrl: null,
        imapHost: "imap.fastmail.com",
        imapPort: 993,
        imapSecurity: "ssl",
        smtpHost: "smtp.fastmail.com",
        smtpPort: 465,
        smtpSecurity: "ssl",
        authMethod: "password",
        password: "my-app-password",
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("INSERT INTO accounts");
      expect(sql).toContain("'imap'");
      expect(params).toEqual([
        "new-imap",
        "user@fastmail.com",
        "Fastmail User",
        null,
        "imap.fastmail.com",
        993,
        "ssl",
        "smtp.fastmail.com",
        465,
        "ssl",
        "password",
        "enc:my-app-password", // encrypted
        null, // imap_username
        0, // accept_invalid_certs
      ]);
    });

    it("inserts IMAP account with custom username", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "new-imap-2",
        email: "user@example.com",
        displayName: null,
        avatarUrl: null,
        imapHost: "imap.example.com",
        imapPort: 993,
        imapSecurity: "ssl",
        smtpHost: "smtp.example.com",
        smtpPort: 465,
        smtpSecurity: "ssl",
        authMethod: "password",
        password: "pass",
        imapUsername: "custom-login-id",
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("imap_username");
      expect(params).toContain("custom-login-id");
    });

    it("sets access_token and refresh_token to NULL for IMAP accounts", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertImapAccount({
        id: "imap-1",
        email: "test@test.com",
        displayName: null,
        avatarUrl: null,
        imapHost: "imap.test.com",
        imapPort: 993,
        imapSecurity: "tls",
        smtpHost: "smtp.test.com",
        smtpPort: 587,
        smtpSecurity: "starttls",
        authMethod: "password",
        password: "pass",
      });

      const [sql] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("NULL, NULL");
      expect(sql).toContain("'imap'");
    });
  });

  describe("saveGmailAccount", () => {
    const gmailInput = {
      id: "gmail-new",
      email: "user@gmail.com",
      displayName: "Test User",
      avatarUrl: "https://example.com/avatar.jpg",
      accessToken: "access-token-123",
      refreshToken: "refresh-token-456",
      tokenExpiresAt: 9999999999,
    };

    it("inserts when the email is not already stored", async () => {
      mockSelectFirstBy.mockResolvedValue(null);
      mockExecute.mockResolvedValue(undefined);

      const id = await saveGmailAccount(gmailInput);

      expect(id).toBe("gmail-new");
      const [sql] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("INSERT INTO accounts");
    });

    it("refreshes the existing row when the email is already stored", async () => {
      mockSelectFirstBy.mockResolvedValue(createMockGmailAccount({ id: "gmail-existing", email: "user@gmail.com" }));
      mockExecute.mockResolvedValue(undefined);

      const id = await saveGmailAccount(gmailInput);

      expect(id).toBe("gmail-existing");
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("UPDATE accounts");
      expect(sql).not.toContain("INSERT INTO accounts");
      expect(sql).toContain("provider = 'gmail_api'");
      expect(params).toContain("gmail-existing");
      expect(params).toContain("enc:access-token-123");
      expect(params).toContain("enc:refresh-token-456");
    });

    it("refreshes the existing row when insert hits the email unique constraint", async () => {
      mockSelectFirstBy
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(createMockGmailAccount({ id: "gmail-existing", email: "user@gmail.com" }));
      mockExecute
        .mockRejectedValueOnce(new Error("UNIQUE constraint failed: accounts.email"))
        .mockResolvedValueOnce(undefined);

      const id = await saveGmailAccount(gmailInput);

      expect(id).toBe("gmail-existing");
      const [updateSql] = mockExecute.mock.calls[1] as [string, unknown[]];
      expect(updateSql).toContain("UPDATE accounts");
    });
  });

  describe("insertAccount (Gmail/OAuth)", () => {
    it("inserts OAuth account with encrypted tokens", async () => {
      mockExecute.mockResolvedValue(undefined);

      await insertAccount({
        id: "gmail-1",
        email: "user@gmail.com",
        displayName: "Test User",
        avatarUrl: "https://example.com/avatar.jpg",
        accessToken: "access-token-123",
        refreshToken: "refresh-token-456",
        tokenExpiresAt: 9999999999,
      });

      expect(mockExecute).toHaveBeenCalledTimes(1);
      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("INSERT INTO accounts");
      expect(params).toContain("enc:access-token-123");
      expect(params).toContain("enc:refresh-token-456");
    });
  });

  describe("deleteAccount", () => {
    it("deletes account by id", async () => {
      mockExecute.mockResolvedValue(undefined);

      await deleteAccount("acc-1");

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("DELETE FROM accounts");
      expect(params).toEqual(["acc-1"]);
    });
  });

  describe("updateAccountTokens", () => {
    it("updates access_token with encryption", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateAccountTokens("acc-1", "new-token", 1234567890);

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("UPDATE accounts SET access_token");
      expect(params).toContain("enc:new-token");
      expect(params).toContain(1234567890);
    });
  });

  describe("updateAccountSyncState", () => {
    it("updates history_id and last_sync_at", async () => {
      mockExecute.mockResolvedValue(undefined);

      await updateAccountSyncState("acc-1", "history-999");

      const [sql, params] = mockExecute.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain("UPDATE accounts SET history_id");
      expect(params).toEqual(["history-999", "acc-1"]);
    });
  });
});
