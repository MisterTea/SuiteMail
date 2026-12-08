import { useState, type FormEvent } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { reconnectMailboxOAuth, reconnectMailboxPassword, type DbAccount } from "@/services/db/accounts";
import { withAccountSyncPaused } from "@/services/gmail/syncManager";
import { buildImapConfig, buildSmtpConfig } from "@/services/imap/imapConfigBuilder";
import { imapTestConnection, smtpTestConnection } from "@/services/imap/electronCommands";
import { startProviderOAuthFlow } from "@/services/oauth/oauthFlow";
import { getOAuthProvider } from "@/services/oauth/providers";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";

interface Props {
  account: DbAccount;
  onClose: () => void;
  onSuccess: () => void;
}

export function ReconnectImapAccount({ account, onClose, onSuccess }: Props) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const oauth = account.auth_method === "oauth2";

  async function verifyConnections(candidate: DbAccount, accessToken?: string) {
    await imapTestConnection(buildImapConfig(candidate, accessToken));
    const smtp = await smtpTestConnection(buildSmtpConfig(candidate, accessToken));
    if (!smtp.success) throw new Error(smtp.message || "SMTP verification failed.");
  }

  async function reconnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (oauth) {
        const provider = account.oauth_provider && getOAuthProvider(account.oauth_provider);
        if (!provider || !account.oauth_client_id) {
          throw new Error("This mailbox is missing its OAuth provider or application ID.");
        }
        const { tokens, userInfo } = await startProviderOAuthFlow(
          provider, account.oauth_client_id, account.oauth_client_secret ?? undefined,
          { loginHint: account.email, redirectUri: account.oauth_redirect_uri || undefined },
        );
        if (userInfo.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) {
          throw new Error("Sign in with the same mailbox to reconnect it.");
        }
        if (!tokens.refresh_token) throw new Error("The provider did not return a refresh token.");
        const refreshToken = tokens.refresh_token;
        const tokenExpiresAt = getCurrentUnixTimestamp() + tokens.expires_in;
        await verifyConnections(account, tokens.access_token);
        await withAccountSyncPaused(account.id, () => reconnectMailboxOAuth(account, {
          accessToken: tokens.access_token, refreshToken, tokenExpiresAt,
          oauthClientId: account.oauth_client_id, oauthClientSecret: account.oauth_client_secret,
          oauthTenant: account.oauth_tenant ?? null, oauthRedirectUri: account.oauth_redirect_uri ?? null,
        }));
      } else {
        await verifyConnections({ ...account, imap_password: password });
        await withAccountSyncPaused(account.id, () => reconnectMailboxPassword(account, password));
      }
      onSuccess();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  return (
    <Modal isOpen title="Reconnect IMAP/SMTP" onClose={busy ? () => {} : onClose}>
      <form className="space-y-4 p-4" onSubmit={reconnect}>
        <p className="text-sm text-text-secondary">{account.email}</p>
        {!oauth && (
          <TextField label="Password or app password" type="password" autoComplete="current-password"
            value={password} onChange={(event) => setPassword(event.target.value)} required />
        )}
        {error && <p role="alert" className="text-sm text-danger break-words">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" disabled={busy || (!oauth && !password)}>
            {busy ? "Reconnecting…" : oauth ? "Sign in" : "Reconnect"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
