CREATE TABLE registrations (
    key_hash TEXT PRIMARY KEY,
    mailbox_key TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'ios-sandbox')),
    device_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    last_history_id TEXT NOT NULL DEFAULT '0'
);

CREATE INDEX registrations_mailbox ON registrations (mailbox_key, expires_at);
CREATE INDEX registrations_expiration ON registrations (expires_at);
