CREATE TABLE daily_startups_next (
    day TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('ready', 'failed')),
    version TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('win32', 'darwin', 'linux', 'android', 'ios')),
    count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (day, result, version, platform)
) WITHOUT ROWID;

INSERT INTO daily_startups_next (day, result, version, platform, count)
SELECT day, result, version, platform, count FROM daily_startups;

DROP TABLE daily_startups;
ALTER TABLE daily_startups_next RENAME TO daily_startups;

CREATE TABLE crash_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    version TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('win32', 'darwin', 'linux', 'android', 'ios')),
    kind TEXT NOT NULL CHECK (kind IN (
        'java_uncaught',
        'exit_info',
        'webview_render_gone',
        'js_error',
        'main_uncaught',
        'main_unhandled_rejection',
        'render_process_gone',
        'child_process_gone',
        'ios_exception',
        'ios_metric_crash'
    )),
    os_version TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    stack TEXT NOT NULL DEFAULT '',
    breadcrumbs TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_crash_reports_created_at ON crash_reports (created_at DESC);
