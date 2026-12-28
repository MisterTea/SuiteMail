import BackgroundTasks
import CryptoKit
import Foundation
import UIKit
import UserNotifications

@MainActor
final class BackgroundMail {
    static let shared = BackgroundMail()
    static let refreshInterval: TimeInterval = 15 * 60
    private static let cacheFreshnessInterval: TimeInterval = 45 * 60
    private static let notifiedIDsKey = "gmail-notified-message-ids"
    private static let maxNotifiedIDs = 200
    private static let maxIndividualNotifications = 7
    // Background refresh and silent push both have up to 30 seconds total.
    private static let refreshBudget: TimeInterval = 28
    private let identifier = "com.suitemail.app.gmail-refresh"
    private let backfillIdentifier = "com.suitemail.app.gmail-backfill"
    private static let backfillPageSize = 500
    /// 25 metadata threads per batch (matches foreground initialSync and fits one Gmail quota burst).
    private static let backfillChunkSize = 25
    /// Cap notification metadata lookups per background refresh, batched up to 50 per HTTP request.
    private static let maxNotificationMetadataPerRun = 80
    private static let notificationMetadataBatchSize = 50
    private static let defaultSyncDays = 365
    private static let backfillBatchURL = URL(string: "https://www.googleapis.com/batch/gmail/v1")!
    private var foreground = false
    private var worker: Task<Void, Never>?
    private var backfillWorker: Task<Void, Never>?
    private var nextBackfillRequest = Date.distantPast

    private final class TaskCompletion {
        private let task: BGTask
        private var completed = false

        init(_ task: BGTask) { self.task = task }

        func finish(_ success: Bool) {
            guard !completed else { return }
            completed = true
            task.expirationHandler = nil
            task.setTaskCompleted(success: success)
        }
    }

    private struct HistoryPage: Codable {
        let request: URL
        let saved: Date
        let data: Data
    }

    func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor in self.run(refresh) }
        }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: backfillIdentifier, using: nil) { task in
            guard let processing = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor in self.runBackfill(processing) }
        }
    }

    func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: Self.refreshInterval)
        try? BGTaskScheduler.shared.submit(request)
        scheduleBackfillIfNeeded()
    }

    func scheduleBackfillIfNeeded() {
        Task { @MainActor in
            let needsBackfill = (try? await self.accountsNeedingBackfill().isEmpty == false) ?? false
            if needsBackfill {
                self.submitBackfillRequest()
            } else {
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: self.backfillIdentifier)
            }
        }
    }

    private func submitBackfillRequest() {
        let request = BGProcessingTaskRequest(identifier: backfillIdentifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        try? BGTaskScheduler.shared.submit(request)
    }

    /// True while a scene is active. Notification actions use it to pick the JS or the native handler.
    var isForeground: Bool { foreground }

    func setForeground(_ active: Bool) {
        foreground = active
        if active {
            worker?.cancel()
            backfillWorker?.cancel()
            NotificationActions.shared.cancelBackgroundRuns()
        }
    }

    private func run(_ refresh: BGAppRefreshTask) {
        schedule()
        guard !foreground, worker == nil else { refresh.setTaskCompleted(success: true); return }
        let completion = TaskCompletion(refresh)
        let task = Task {
            let success: Bool
            do {
                try await refreshWork()
                success = !Task.isCancelled
            } catch { success = false }
            worker = nil
            completion.finish(success)
        }
        worker = task
        refresh.expirationHandler = {
            task.cancel()
            Task { @MainActor in completion.finish(false) }
        }
    }

    func refreshFromPush(_ completion: @escaping (UIBackgroundFetchResult) -> Void) {
        guard !foreground, worker == nil else { completion(.noData); return }
        worker = Task {
            let result: UIBackgroundFetchResult
            do {
                let deadline = Date().addingTimeInterval(Self.refreshBudget)
                let changed = try await fetch(deadline: deadline, pushOnly: true)
                if Date() < deadline { await AppleModelReadyAlert.checkInBackground() }
                result = changed ? .newData : .noData
            } catch is CancellationError {
                result = .noData
            } catch {
                result = .failed
            }
            worker = nil
            completion(result)
        }
    }

    private func runBackfill(_ processing: BGProcessingTask) {
        guard !foreground, backfillWorker == nil else { processing.setTaskCompleted(success: true); return }
        let completion = TaskCompletion(processing)
        let task = Task {
            var success = true
            var finishedAll = false
            do {
                finishedAll = try await backfillWork(deadline: Date().addingTimeInterval(5 * 60))
                success = !Task.isCancelled
            } catch is CancellationError {
                success = false
            } catch {
                success = false
            }
            backfillWorker = nil
            if !finishedAll && !foreground {
                submitBackfillRequest()
            }
            completion.finish(success)
        }
        backfillWorker = task
        processing.expirationHandler = {
            task.cancel()
            Task { @MainActor in
                if !self.foreground { self.submitBackfillRequest() }
                completion.finish(false)
            }
        }
    }

    /// Everything a background refresh does.
    private func refreshWork() async throws {
        let deadline = Date().addingTimeInterval(Self.refreshBudget)
        // Scheduled mail first: it is the time-sensitive part of the refresh window.
        _ = await sendDueScheduled()
        try Task.checkCancellation()
        if Date() < deadline { await AppleModelReadyAlert.checkInBackground() }
        try Task.checkCancellation()
        // Archive / mark-read / reply taps that could not reach Gmail earlier.
        await NotificationActions.shared.retryPending()
        try Task.checkCancellation()
        if Date() < deadline {
            if UserDefaults.standard.bool(forKey: "background-other-first") {
                await fetchOtherMail(deadline: deadline)
                if Date() < deadline { try await fetch(deadline: deadline) }
            } else {
                try await fetch(deadline: deadline)
                if Date() < deadline { await fetchOtherMail(deadline: deadline) }
            }
            UserDefaults.standard.set(!UserDefaults.standard.bool(forKey: "background-other-first"), forKey: "background-other-first")
        }
        try Task.checkCancellation()
        // Chip away at unfinished historical backfill during short refresh windows too.
        if Date() < deadline { _ = try? await backfillWork(deadline: deadline) }
    }

    #if DEBUG
    /// Debug builds only. The simulator can't launch BGAppRefreshTask without attaching a debugger, so
    /// `-SuiteMailDebugRefreshAfterBackground 5,40` runs the same refresh work 5 s and 40 s after the app
    /// enters the background, inside a background-task assertion, while no UI or JS is running.
    func debugRefreshAfterBackground() {
        guard let delays = UserDefaults.standard.string(forKey: "SuiteMailDebugRefreshAfterBackground") else { return }
        var assertion = UIBackgroundTaskIdentifier.invalid
        assertion = UIApplication.shared.beginBackgroundTask { UIApplication.shared.endBackgroundTask(assertion) }
        Task {
            var elapsed = 0.0
            for delay in delays.split(separator: ",").compactMap({ Double($0) }) {
                try? await Task.sleep(nanoseconds: UInt64(max(0, delay - elapsed) * 1_000_000_000))
                elapsed = delay
                guard !foreground else { break }
                AppLog.write(level: "info", category: "background", message: String(format: "SuiteMail debug background refresh at +%.0fs", delay))
                try? await refreshWork()
            }
            UIApplication.shared.endBackgroundTask(assertion)
        }
    }
    #endif

    private func pageFile(_ account: String) throws -> URL {
        guard UUID(uuidString: account) != nil else { throw MailError("Invalid mail account ID.") }
        return try MailStorage.directory("BackgroundMail").appendingPathComponent(account + ".json")
    }

    func take(_ account: String, request: URL) -> Data? {
        guard request.path.hasSuffix("/history"), let file = try? pageFile(account),
              let data = try? Data(contentsOf: file) else { return nil }
        try? FileManager.default.removeItem(at: file)
        guard let entry = try? JSONDecoder().decode(HistoryPage.self, from: data),
              entry.request == request, Date().timeIntervalSince(entry.saved) < Self.cacheFreshnessInterval else { return nil }
        return entry.data
    }

    func discard(_ account: String) throws {
        let file = try pageFile(account)
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        if let page = try? providerPageFile(account) { try? FileManager.default.removeItem(at: page) }
    }

    private func providerPageFile(_ account: String) throws -> URL {
        guard UUID(uuidString: account) != nil else { throw MailError("Invalid mail account ID.") }
        return try MailStorage.directory("BackgroundMail").appendingPathComponent("provider-\(account).json")
    }

    func providerPage(account: String, provider: String, cursor: String) -> Any? {
        guard let url = try? providerPageFile(account),
              let data = try? Data(contentsOf: url),
              let staged = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              staged["provider"] as? String == provider, staged["cursor"] as? String == cursor,
              let saved = staged["saved"] as? Double,
              Date().timeIntervalSince1970 - saved < (provider == "imap" ? 120 : Self.cacheFreshnessInterval) else { return nil }
        try? FileManager.default.removeItem(at: url)
        return staged["page"]
    }

    private static func providerCall(_ command: String, _ args: [String: Any]) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                do {
                    continuation.resume(returning: try MailCore.call("background_mail_check", ["command": command, "args": args]))
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    static func coreCall(_ command: String, _ args: [String: Any]) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                do {
                    continuation.resume(returning: try MailCore.call(command, args))
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    static func credential(_ value: String?) throws -> String {
        guard let value, !value.isEmpty else { return "" }
        let fields = value.split(separator: ":")
        guard fields.count == 2 else { return value }
        guard let nonce = Data(base64Encoded: String(fields[0])),
              let payload = Data(base64Encoded: String(fields[1])),
              let key = try MailStorage.read("credential-key") else { throw MailError("Mail credential unavailable.") }
        let box = try AES.GCM.SealedBox(combined: nonce + payload)
        return String(decoding: try AES.GCM.open(box, using: SymmetricKey(data: key)), as: UTF8.self)
    }

    static func providerToken(_ account: [String: Any], id: String) async throws -> String {
        let token = try credential(account["access_token"] as? String)
        let expires = (account["token_expires_at"] as? NSNumber)?.doubleValue ?? 0
        guard token.isEmpty || expires - Date().timeIntervalSince1970 <= 300 else { return token }
        guard let client = account["oauth_client_id"] as? String,
              let provider = account["oauth_provider"] as? String else { throw MailError("Mail account needs to be reconnected.") }
        let tokenURL: String
        var scope: String?
        var resource: String?
        switch provider {
        case "microsoft_graph":
            let tenant = account["oauth_tenant"] as? String ?? "organizations"
            guard tenant.range(of: "^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$", options: .regularExpression) != nil else {
                throw MailError("Microsoft account needs to be reconnected.")
            }
            tokenURL = "https://login.microsoftonline.com/\(tenant)/oauth2/v2.0/token"
            scope = "openid profile email offline_access User.Read Mail.ReadWrite Mail.Send"
        case "microsoft_ews":
            let tenant = account["oauth_tenant"] as? String ?? "organizations"
            guard tenant.range(of: "^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$", options: .regularExpression) != nil else {
                throw MailError("Microsoft account needs to be reconnected.")
            }
            tokenURL = "https://login.microsoftonline.com/\(tenant)/oauth2/token"
            resource = "https://outlook.office.com"
        case "microsoft":
            tokenURL = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
            scope = "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access openid profile email"
        case "google", "gmail":
            tokenURL = "https://oauth2.googleapis.com/token"
        case "yahoo":
            tokenURL = "https://api.login.yahoo.com/oauth2/get_token"
        default:
            throw MailError("Unsupported mail sign-in.")
        }
        let stored = account["refresh_token"] as? String
        let refresh = try credential(stored)
        guard !refresh.isEmpty else { throw MailError("Mail account needs to be reconnected.") }
        let appSecret = try credential(account["oauth_client_secret"] as? String)
        var args: [String: Any] = ["tokenUrl": tokenURL, "clientId": client, "refreshToken": refresh]
        if !appSecret.isEmpty && provider != "microsoft_ews" { args["clientSecret"] = appSecret }
        if let scope { args["scope"] = scope }
        if let resource { args["resource"] = resource }
        let response = try await providerCall("oauth_refresh_token", args) as? [String: Any]
        guard let access = response?["access_token"] as? String,
              let lifetime = response?["expires_in"] as? NSNumber,
              let key = try MailStorage.read("credential-key") else { throw MailError("Mail credential refresh failed.") }
        try Task.checkCancellation()
        if await MainActor.run(body: { BackgroundMail.shared.isForeground }) {
            AppLog.write(level: "warn", category: "bg_fg_guard", message: "BackgroundMail.providerToken skipped DB write in foreground")
            return access
        }
        func seal(_ value: String) throws -> String {
            let box = try AES.GCM.seal(Data(value.utf8), using: SymmetricKey(data: key))
            let nonce = box.nonce.withUnsafeBytes { Data($0) }
            return nonce.base64EncodedString() + ":" + (box.ciphertext + box.tag).base64EncodedString()
        }
        let rotated = try response?["refresh_token"].flatMap { $0 as? String }.map(seal) ?? stored
        _ = try await committed([(
            "UPDATE accounts SET access_token = $1, refresh_token = $2, token_expires_at = $3 WHERE id = $4 AND oauth_provider = $5 AND refresh_token = $6",
            [try seal(access), rotated ?? "", Int(Date().timeIntervalSince1970) + lifetime.intValue, id, provider, stored ?? ""]
        )])
        return access
    }

    private func fetchOtherMail(deadline: Date) async {
        guard !Task.isCancelled, !foreground,
              let accounts = try? await Self.select(
                "SELECT * FROM accounts WHERE is_active = 1 AND provider IN ('imap', 'msgraph') AND history_id IS NOT NULL ORDER BY id", []
              ), !accounts.isEmpty else { return }
        let offset = UserDefaults.standard.integer(forKey: "other-mail-refresh-offset") % accounts.count
        for index in 0..<accounts.count {
            guard !Task.isCancelled, !foreground, Date().addingTimeInterval(7) < deadline else { break }
            let position = (offset + index) % accounts.count
            let account = accounts[position]
            UserDefaults.standard.set((position + 1) % accounts.count, forKey: "other-mail-refresh-offset")
            guard let id = account["id"] as? String, let provider = account["provider"] as? String else { continue }
            do {
                let cursor: String
                let page: Any
                if provider == "msgraph" {
                    guard let saved = account["history_id"] as? String, !saved.isEmpty else { continue }
                    cursor = saved
                    let token = try await Self.providerToken(account, id: id)
                    guard !Task.isCancelled, !foreground, Date().addingTimeInterval(7) < deadline else { continue }
                    page = try await Self.providerCall("msgraph_sync_page", ["token": token, "link": cursor, "limit": 15])
                } else {
                    guard let host = account["imap_host"] as? String,
                          let email = account["email"] as? String else { continue }
                    let security = (account["imap_security"] as? String ?? "tls").lowercased()
                    guard ["ssl", "tls", "starttls"].contains(security),
                          (account["accept_invalid_certs"] as? NSNumber)?.intValue != 1 else { continue }
                    let oauth = account["auth_method"] as? String == "oauth2"
                    let password = oauth
                        ? try await Self.providerToken(account, id: id)
                        : try Self.credential(account["imap_password"] as? String)
                    guard !Task.isCancelled, !foreground, Date().addingTimeInterval(7) < deadline else { continue }
                    let config: [String: Any] = [
                        "host": host, "port": account["imap_port"] as? Int ?? 993,
                        "security": security == "ssl" ? "tls" : security,
                        "username": (account["imap_username"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? email,
                        "password": password, "auth_method": oauth ? "oauth2" : "password",
                    ]
                    guard let state = try await Self.select(
                        "SELECT folder_path, uidvalidity, last_uid FROM folder_sync_state WHERE account_id = $1 AND lower(folder_path) = 'inbox' LIMIT 1", [id]
                    ).first, let folder = state["folder_path"] as? String,
                          let uid = state["last_uid"] as? NSNumber,
                          let validity = state["uidvalidity"] as? NSNumber else { continue }
                    cursor = "\(folder):\(validity):\(uid)"
                    guard let result = try await Self.providerCall("imap_delta_check", [
                        "config": config, "folders": [["folder": folder, "last_uid": uid, "uidvalidity": validity]],
                    ]) as? [[String: Any]], let delta = result.first,
                          let uids = delta["new_uids"] as? [Int], !uids.isEmpty,
                          uids.count <= 15,
                          (delta["uidvalidity"] as? NSNumber) == validity,
                          Date().addingTimeInterval(7) < deadline else { continue }
                    page = try await Self.providerCall("imap_fetch_messages", ["config": config, "folder": folder, "uids": uids])
                }
                guard !Task.isCancelled, !foreground else { break }
                let data = try JSONSerialization.data(withJSONObject: [
                    "provider": provider, "cursor": cursor, "page": page, "saved": Date().timeIntervalSince1970,
                ])
                guard data.count <= 2_000_000 else { continue }
                try data.write(to: providerPageFile(id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                if let messages = (page as? [String: Any])?["messages"] as? [[String: Any]] {
                    await alertOtherMail(id: id, provider: provider, email: account["email"] as? String ?? "", messages: messages, deadline: deadline)
                }
            } catch {
                // A slow or disconnected account should not prevent other accounts from getting their turn.
                continue
            }
        }
    }

    @discardableResult
    private func fetch(deadline: Date, pushOnly: Bool = false) async throws -> Bool {
        let accounts: [[String: String]] = try await withCheckedThrowingContinuation { continuation in
            MailCore.database.async {
                do {
                    let rows = try MailCore.call("db_select", [
                        "query": """
                            SELECT id, email, history_id, COALESCE((SELECT value FROM settings WHERE key='gmail_push:' || accounts.id), '') AS push_registration
                            FROM accounts WHERE is_active = 1 AND provider = 'gmail_api' AND history_id IS NOT NULL ORDER BY id
                            """
                    ])
                    continuation.resume(returning: rows as? [[String: String]] ?? [])
                } catch { continuation.resume(throwing: error) }
            }
        }
        let eligible = pushOnly ? accounts.filter { GmailPush.state($0["push_registration"] ?? "") != nil } : accounts
        guard !eligible.isEmpty else { return false }
        var changed = false
        let offsetKey = pushOnly ? "gmail-push-offset" : "gmail-refresh-offset"
        let offset = UserDefaults.standard.integer(forKey: offsetKey) % eligible.count
        for index in 0..<(pushOnly ? eligible.count : min(eligible.count, 3)) {
            try Task.checkCancellation()
            guard Date().addingTimeInterval(5) < deadline else { break }
            let position = (offset + index) % eligible.count
            let account = eligible[position]
            defer { UserDefaults.standard.set((position + 1) % eligible.count, forKey: offsetKey) }
            guard let id = account["id"], let email = account["email"], let cursor = account["history_id"], !cursor.isEmpty,
                  let file = try? pageFile(id) else { continue }
            var url = URLComponents(string: GoogleMail.base + "/history")!
            url.queryItems = [URLQueryItem(name: "startHistoryId", value: cursor)] +
                ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"].map { URLQueryItem(name: "historyTypes", value: $0) }
            do {
                let token = try await GoogleMail.shared.token(email)
                if Date().addingTimeInterval(12) < deadline,
                   let raw = account["push_registration"], let saved = GmailPush.state(raw),
                   let updated = try? await GmailPush.shared.renew(saved, gmailToken: token.value) {
                    _ = try? await Self.committed([("UPDATE settings SET value=$1 WHERE key=$2 AND value=$3",
                        [updated, "gmail_push:\(id)", raw])])
                }
                let request = url.url!
                let response = try await GoogleMail.request(request, headers: ["Authorization": "Bearer " + token.value], timeout: 5)
                try Task.checkCancellation()
                guard response.http.statusCode == 200, response.data.count <= 1_000_000,
                      let history = (try JSONSerialization.jsonObject(with: response.data) as? [String: Any])?["history"] as? [Any],
                      !history.isEmpty else { continue }
                // The regular delta sync owns thread downloads, pending-operation checks and the authoritative cursor.
                let page = HistoryPage(request: request, saved: Date(), data: response.data)
                try JSONEncoder().encode(page).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                changed = true
                await notifyNewMessages(accountId: id, accountEmail: email, history: history, token: token.value, deadline: deadline)
            } catch {
                try Task.checkCancellation()
                // A single revoked or unavailable account must not starve the other accounts.
                continue
            }
        }
        return changed
    }

    private func alertOtherMail(id: String, provider: String, email: String, messages: [[String: Any]], deadline: Date) async {
        guard !messages.isEmpty, !foreground, !Task.isCancelled, Date() < deadline, await canPostNotifications() else { return }
        let inbox = try? await Self.select(
            "SELECT imap_folder_path FROM labels WHERE account_id = $1 AND id = 'INBOX'", [id]
        ).first?["imap_folder_path"] as? String
        let formatter = ISO8601DateFormatter()
        let cutoff = Date().addingTimeInterval(-86400)
        var arrivals: [String: [String: Any]] = [:]
        for message in messages {
            guard !foreground, !Task.isCancelled, Date() < deadline else { break }
            let messageId: String
            let sender: String
            if provider == "msgraph" {
                guard let inbox, message["parentFolderId"] as? String == inbox,
                      message["isRead"] as? Bool == false, message["isDraft"] as? Bool != true,
                      let remoteId = message["id"] as? String, let received = message["receivedDateTime"] as? String else { continue }
                formatter.formatOptions = [.withInternetDateTime]
                var receivedAt = formatter.date(from: received)
                if receivedAt == nil {
                    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                    receivedAt = formatter.date(from: received)
                }
                guard let receivedAt, receivedAt >= cutoff else { continue }
                messageId = remoteId
                sender = (message["from"] as? [String: Any])?["address"] as? String ?? ""
            } else {
                guard message["is_read"] as? Bool == false, message["is_draft"] as? Bool != true,
                      let folder = message["folder"] as? String, let uid = message["uid"] as? Int else { continue }
                messageId = "imap-\(id)-\(folder)-\(uid)"
                sender = message["from_address"] as? String ?? ""
            }
            guard sender.caseInsensitiveCompare(email) != .orderedSame,
                  await shouldNotifyForAccount(accountId: id, fromAddress: sender) else { continue }
            arrivals[messageId] = message
        }
        guard !arrivals.isEmpty, !foreground, !Task.isCancelled, Date() < deadline else { return }
        let claim = """
            INSERT OR IGNORE INTO background_mail_alerts (account_id, message_id)
            SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = $1 AND is_active = 1 AND provider = $3)
            AND NOT EXISTS (SELECT 1 FROM messages WHERE account_id = $1 AND id = $2)
            """
        let ordered = arrivals.keys.sorted()
        let statements: [(String, [Any])] = ordered.map { (claim, [id, $0, provider]) }
        let prune: (String, [Any]) = ("DELETE FROM background_mail_alerts WHERE account_id = $1 AND notified_at < unixepoch() - 604800", [id])
        guard let affected = try? await Self.committed([prune] + statements) else { return }
        let claimed = zip(ordered, affected.dropFirst()).compactMap { $0.1 > 0 ? $0.0 : nil }
        guard !claimed.isEmpty else { return }
        let batches = claimed.count > Self.maxIndividualNotifications ? [claimed] : claimed.map { [$0] }
        let summarize = claimed.count <= Self.maxIndividualNotifications
            ? await shouldSummarize(accountId: id, deadline: deadline) : false
        for batch in batches {
            let message = batch.count == 1 ? arrivals[batch[0]] : nil
            let subject = (message?["subject"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let identifier: String
            let content = UNMutableNotificationContent()
            if let message {
                identifier = "suitemail-provider-\(id)-\(batch[0])"
                let from = message["from"] as? [String: Any]
                let address = (provider == "msgraph" ? from?["address"] : message["from_address"]) as? String ?? ""
                let name = ((provider == "msgraph" ? from?["name"] : message["from_name"]) as? String ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let threadId = provider == "msgraph"
                    ? ((message["conversationId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? batch[0])
                    : batch[0]
                content.title = name.isEmpty ? (address.isEmpty ? "New mail" : address) : name
                content.subtitle = subject.isEmpty ? "(No subject)" : subject
                content.body = content.subtitle
                content.threadIdentifier = "mailbox:\(id)"
                let listUnsubscribe = ((message["list_unsubscribe"] as? String) ?? (message["listUnsubscribe"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let listUnsubscribePost = ((message["list_unsubscribe_post"] as? String) ?? (message["listUnsubscribePost"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let canUnsubscribe = NotificationActionRules.parseUnsubscribe(
                    listUnsubscribe: listUnsubscribe, listUnsubscribePost: listUnsubscribePost
                ).hasActionableTarget
                content.categoryIdentifier = canUnsubscribe
                    ? NotificationActionRules.unsubscribeCategoryIdentifier
                    : NotificationActionRules.categoryIdentifier
                var extra: [String: String] = [
                    "accountId": id,
                    "threadId": threadId,
                    "messageId": batch[0],
                    "subject": content.subtitle,
                ]
                if !address.isEmpty { extra["fromAddress"] = address }
                if !listUnsubscribe.isEmpty { extra["listUnsubscribe"] = listUnsubscribe }
                if !listUnsubscribePost.isEmpty { extra["listUnsubscribePost"] = listUnsubscribePost }
                var info: [String: Any] = ["cap_extra": extra]
                for (k, v) in extra { info[k] = v }
                content.userInfo = info
            } else {
                identifier = "suitemail-provider-\(id)"
                content.title = email
                content.body = "\(batch.count) new emails"
                content.threadIdentifier = "mailbox:\(id)"
                content.userInfo = ["accountId": id, "cap_extra": ["accountId": id]]
            }
            content.sound = .default
            do {
                try await postNotification(identifier: identifier, content: content,
                                           subject: subject, summarize: summarize, deadline: deadline) { _ in
                    message.flatMap { MailNotificationSummary.providerBody($0, provider: provider) }
                }
            } catch {
                _ = try? await Self.committed(batch.map {
                    ("DELETE FROM background_mail_alerts WHERE account_id = $1 AND message_id = $2", [id, $0])
                })
            }
        }
    }

    // MARK: - Background notifications

    private struct NotifiableMessage {
        let messageId: String
        let threadId: String
        let fromName: String
        let fromAddress: String
        let subject: String
        let snippet: String
        let listUnsubscribe: String
        let listUnsubscribePost: String
    }

    private static func parseSender(_ fromHeader: String) -> (name: String, address: String) {
        let trimmed = fromHeader.trimmingCharacters(in: .whitespacesAndNewlines)
        if let lt = trimmed.lastIndex(of: "<"), let gt = trimmed.lastIndex(of: ">"), lt < gt {
            let address = trimmed[trimmed.index(after: lt)..<gt].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            var name = trimmed[..<lt].trimmingCharacters(in: .whitespacesAndNewlines)
            if name.hasPrefix("\"") && name.hasSuffix("\"") && name.count >= 2 {
                name = String(name.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return (name.isEmpty ? (address.isEmpty ? "New mail" : address) : name, address)
        }
        return (trimmed.isEmpty ? "New mail" : trimmed, trimmed.lowercased())
    }

    private static func isWithinQuietHours(start: String, end: String, date: Date = Date()) -> Bool {
        guard !start.isEmpty, !end.isEmpty, start != end else { return false }
        let components = Calendar.current.dateComponents([.hour, .minute], from: date)
        let now = String(format: "%02d:%02d", components.hour ?? 0, components.minute ?? 0)
        return start < end ? (now >= start && now < end) : (now >= start || now < end)
    }

    private func loadNotifiedIDs() -> [String] {
        UserDefaults.standard.stringArray(forKey: Self.notifiedIDsKey) ?? []
    }

    private func saveNotifiedIDs(_ ids: [String]) {
        let trimmed = ids.count > Self.maxNotifiedIDs ? Array(ids.suffix(Self.maxNotifiedIDs)) : ids
        UserDefaults.standard.set(trimmed, forKey: Self.notifiedIDsKey)
    }

    private func canPostNotifications() async -> Bool {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
    }

    private func shouldNotifyForAccount(accountId: String, fromAddress: String) async -> Bool {
        do {
            let enabledRows = try await Self.select(
                "SELECT value FROM settings WHERE key IN ($1, $2) ORDER BY CASE WHEN key = $1 THEN 0 ELSE 1 END LIMIT 1",
                ["notifications_enabled:" + accountId, "notifications_enabled"]
            )
            if let value = enabledRows.first?["value"] as? String, value == "false" { return false }
            let prefRows = try await Self.select("SELECT value FROM settings WHERE key = $1", ["mail_notification_schedule:" + accountId])
            if let raw = prefRows.first?["value"] as? String,
               let data = raw.data(using: .utf8),
               let pref = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let enabled = pref["enabled"] as? Bool, !enabled { return false }
                if let quiet = pref["quiet"] as? Bool, quiet {
                    let start = pref["start"] as? String ?? "18:00"
                    let end = pref["end"] as? String ?? "09:00"
                    if Self.isWithinQuietHours(start: start, end: end) {
                        let vipBypass = pref["vipBypass"] as? Bool ?? true
                        guard vipBypass, !fromAddress.isEmpty else { return false }
                        let vips = try await Self.select(
                            "SELECT 1 FROM notification_vips WHERE account_id = $1 AND LOWER(email) = $2 LIMIT 1",
                            [accountId, fromAddress.lowercased()]
                        )
                        if vips.isEmpty { return false }
                    }
                }
            }
        } catch {
            // Fall through with defaults if settings table is temporarily busy.
        }
        return true
    }

    private func shouldSummarize(accountId: String, deadline: Date) async -> Bool {
        guard !Task.isCancelled, !foreground, Date() < MailNotificationSummary.generationDeadline(endingBy: deadline),
              MailNotificationSummary.modelAvailable,
              let settings = try? await Self.select("""
                SELECT COALESCE((SELECT value FROM settings WHERE key = $1),
                                (SELECT value FROM settings WHERE key = 'ai_enabled'), 'true') AS enabled,
                       COALESCE((SELECT value FROM settings WHERE key = $2),
                                (SELECT value FROM settings WHERE key = 'ai_auto_summarize'), 'true') AS summarize
                """, ["ai_enabled:\(accountId)", "ai_auto_summarize:\(accountId)"]).first else { return false }
        return settings["enabled"] as? String != "false" && settings["summarize"] as? String != "false"
    }

    private func postNotification(identifier: String, content: UNMutableNotificationContent, subject: String,
                                  summarize: Bool, deadline: Date,
                                  loadBody: @escaping @MainActor (Date) async -> String?) async throws {
        try Task.checkCancellation()
        let center = UNUserNotificationCenter.current()
        let postingDeadline = deadline.addingTimeInterval(-2)
        let remaining = postingDeadline.timeIntervalSinceNow
        guard summarize, !foreground, remaining > 0 else {
            try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
            return
        }

        // Leave a pending preview with the system in case the app is suspended during inference.
        // Replace it while it is still pending so the notification only alerts once.
        let fallback = UNTimeIntervalNotificationTrigger(timeInterval: remaining + 1, repeats: false)
        try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: fallback))
        let text = await MailNotificationSummary.result(before: postingDeadline) {
            await loadBody(postingDeadline)
        }
        var summary: String?
        if let text {
            let generationDeadline = MailNotificationSummary.generationDeadline(endingBy: deadline)
            summary = await MailNotificationSummary.result(before: generationDeadline) {
                try? await MailNotificationSummary.generate(subject: subject, text: text)
            }
        }
        if foreground {
            center.removePendingNotificationRequests(withIdentifiers: [identifier])
            throw CancellationError()
        }
        guard !Task.isCancelled, Date() < postingDeadline else { return }
        if let summary { content.body = summary }
        // If replacement fails, the pending preview can still be delivered.
        try? await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    private func gmailSummaryBody(for item: NotifiableMessage, token: String, deadline: Date) async -> String? {
        guard let encoded = item.messageId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              var components = URLComponents(string: GoogleMail.base + "/messages/" + encoded) else { return nil }
        let remaining = deadline.timeIntervalSinceNow
        guard remaining > 1 else { return nil }
        components.queryItems = [URLQueryItem(name: "format", value: "full"),
                                 URLQueryItem(name: "fields", value: "payload")]
        guard let url = components.url,
              let response = try? await GoogleMail.request(url, headers: ["Authorization": "Bearer " + token],
                                                           timeout: min(4, remaining), maxResponseBytes: 512_000),
              !Task.isCancelled, response.http.statusCode == 200,
              let message = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any],
              let payload = message["payload"] as? [String: Any] else { return nil }
        return MailNotificationSummary.gmailBody(payload)
    }

    private func notifyNewMessages(accountId: String, accountEmail: String, history: [Any], token: String, deadline: Date) async {
        guard await canPostNotifications() else { return }

        var notifiedList = loadNotifiedIDs()
        var notifiedSet = Set(notifiedList)
        var addedMessageIDs: [String] = []
        var seenInBatch = Set<String>()

        for entry in history {
            guard let item = entry as? [String: Any],
                  let added = item["messagesAdded"] as? [[String: Any]] else { continue }
            for wrapper in added {
                guard let msg = wrapper["message"] as? [String: Any],
                      let msgId = msg["id"] as? String, !msgId.isEmpty else { continue }
                if let labels = msg["labelIds"] as? [String] {
                    if !labels.contains("INBOX") || !labels.contains("UNREAD") { continue }
                    if labels.contains("SENT") || labels.contains("DRAFT") || labels.contains("TRASH") || labels.contains("SPAM") { continue }
                }
                if !notifiedSet.contains(msgId), seenInBatch.insert(msgId).inserted {
                    addedMessageIDs.append(msgId)
                }
            }
        }
        guard !addedMessageIDs.isEmpty else { return }

        // Newest messages first, capped per wake-up and fetched via Gmail's batch endpoint when >=2.
        let ordered = Array(addedMessageIDs.reversed().prefix(Self.maxNotificationMetadataPerRun))
        let metadataById = await fetchNotificationMetadata(messageIDs: ordered, token: token, deadline: deadline)
        var arrivals: [NotifiableMessage] = []
        for msgId in ordered {
            guard !Task.isCancelled, Date() < deadline else { break }
            guard let json = metadataById[msgId] else { continue }
            let labels = json["labelIds"] as? [String] ?? []
            guard labels.contains("INBOX"), labels.contains("UNREAD"),
                  !labels.contains("SENT"), !labels.contains("DRAFT"),
                  !labels.contains("TRASH"), !labels.contains("SPAM") else {
                if notifiedSet.insert(msgId).inserted { notifiedList.append(msgId) }
                continue
            }
            let threadId = json["threadId"] as? String ?? msgId
            let payload = json["payload"] as? [String: Any]
            let headers = payload?["headers"] as? [[String: Any]] ?? []
            let fromRaw = headers.first { ($0["name"] as? String)?.caseInsensitiveCompare("From") == .orderedSame }?["value"] as? String ?? ""
            let subjectRaw = headers.first { ($0["name"] as? String)?.caseInsensitiveCompare("Subject") == .orderedSame }?["value"] as? String ?? ""
            let listUnsubscribeRaw = headers.first { ($0["name"] as? String)?.caseInsensitiveCompare("List-Unsubscribe") == .orderedSame }?["value"] as? String ?? ""
            let listUnsubscribePostRaw = headers.first { ($0["name"] as? String)?.caseInsensitiveCompare("List-Unsubscribe-Post") == .orderedSame }?["value"] as? String ?? ""
            let sender = Self.parseSender(fromRaw)
            if sender.address.caseInsensitiveCompare(accountEmail) == .orderedSame {
                if notifiedSet.insert(msgId).inserted { notifiedList.append(msgId) }
                continue
            }
            guard await shouldNotifyForAccount(accountId: accountId, fromAddress: sender.address) else { continue }
            let subject = subjectRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            let snippet = MailNotificationSummary.decodeHtmlEntities(json["snippet"] as? String ?? "")
                .components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
            arrivals.append(NotifiableMessage(
                messageId: msgId,
                threadId: threadId,
                fromName: sender.name,
                fromAddress: sender.address,
                subject: subject.isEmpty ? "(No subject)" : subject,
                snippet: snippet,
                listUnsubscribe: listUnsubscribeRaw.trimmingCharacters(in: .whitespacesAndNewlines),
                listUnsubscribePost: listUnsubscribePostRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            ))
        }

        if arrivals.count > Self.maxIndividualNotifications {
            let content = UNMutableNotificationContent()
            content.title = accountEmail
            content.body = "\(arrivals.count) new emails"
            content.sound = .default
            content.threadIdentifier = "mailbox:\(accountId)"
            content.userInfo = ["accountId": accountId, "cap_extra": ["accountId": accountId]]
            let request = UNNotificationRequest(identifier: "suitemail-batch-\(accountId)", content: content, trigger: nil)
            do {
                try Task.checkCancellation()
                try await UNUserNotificationCenter.current().add(request)
                for item in arrivals where notifiedSet.insert(item.messageId).inserted {
                    notifiedList.append(item.messageId)
                }
            } catch {
                // Leave eligible messages unclaimed if the summary could not be posted.
            }
            saveNotifiedIDs(notifiedList)
            return
        }

        let summarize = !arrivals.isEmpty ? await shouldSummarize(accountId: accountId, deadline: deadline) : false
        for item in arrivals {
            guard !Task.isCancelled else { break }
            let identifier = "suitemail-\(accountId)-\(item.messageId)"
            let content = UNMutableNotificationContent()
            content.title = item.fromName
            content.subtitle = item.subject
            content.body = item.snippet.isEmpty ? item.subject : item.snippet
            content.sound = .default
            content.threadIdentifier = "mailbox:\(accountId)"
            let canUnsubscribe = NotificationActionRules.parseUnsubscribe(
                listUnsubscribe: item.listUnsubscribe, listUnsubscribePost: item.listUnsubscribePost
            ).hasActionableTarget
            content.categoryIdentifier = canUnsubscribe
                ? NotificationActionRules.unsubscribeCategoryIdentifier
                : NotificationActionRules.categoryIdentifier
            var extra: [String: String] = [
                "accountId": accountId,
                "threadId": item.threadId,
                "messageId": item.messageId,
                "fromAddress": item.fromAddress,
                "subject": item.subject,
            ]
            if !item.listUnsubscribe.isEmpty { extra["listUnsubscribe"] = item.listUnsubscribe }
            if !item.listUnsubscribePost.isEmpty { extra["listUnsubscribePost"] = item.listUnsubscribePost }
            var info: [String: Any] = ["cap_extra": extra]
            for (k, v) in extra { info[k] = v }
            content.userInfo = info
            do {
                try await postNotification(identifier: identifier, content: content,
                                           subject: item.subject, summarize: summarize, deadline: deadline) { limit in
                    await self.gmailSummaryBody(for: item, token: token, deadline: limit)
                }
                if notifiedSet.insert(item.messageId).inserted { notifiedList.append(item.messageId) }
            } catch {
                continue
            }
        }
        saveNotifiedIDs(notifiedList)
    }

    // MARK: - Scheduled send

    /// The only code that sends scheduled mail on iOS. It runs from the BGAppRefreshTask above (app in the
    /// background) and from the plugin while the app is open, against the app's own database connection.
    ///  - never early: rows are only claimed when ScheduledSendRules.dueSQL holds for the device clock;
    ///  - exactly once: one conditional UPDATE claims a row (pending → sending), the same statement the JS
    ///    uses, and overlapping calls here share one run;
    ///  - a claim left in 'sending' by a killed run is marked failed, never retried, because Gmail may
    ///    already have accepted it.
    struct ScheduledSendResult { var sent = 0; var failed = 0 }
    private var scheduledSends: Task<ScheduledSendResult, Never>?

    func sendDueScheduled() async -> ScheduledSendResult {
        if let running = scheduledSends { return await running.value }
        let task = Task { await self.performScheduledSends() }
        scheduledSends = task
        let result = await task.value
        scheduledSends = nil
        return result
    }

    private enum SendOutcome: Error { case notSent, failed }

    nonisolated private static func database(_ work: @escaping () throws -> Any) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            MailCore.database.async {
                do { continuation.resume(returning: try work()) } catch { continuation.resume(throwing: error) }
            }
        }
    }

    nonisolated private static func select(_ query: String, _ params: [Any]) async throws -> [[String: Any]] {
        try await database { try MailCore.call("db_select", ["query": query, "params": params]) } as? [[String: Any]] ?? []
    }

    nonisolated static func execute(_ query: String, _ params: [Any]) async throws -> Int {
        let result = try await database { try MailCore.call("db_execute", ["query": query, "params": params]) }
        return ((result as? [String: Any])?["rowsAffected"] as? NSNumber)?.intValue ?? 0
    }

    /// Runs the statements in their own committed transaction. The app's JS shares this SQLite connection and
    /// may have a transaction open (and later roll it back); BEGIN fails then, so a claim or a "sent" mark can
    /// never be undone by someone else's rollback. Only rolls back if THIS call began the transaction.
    nonisolated static func committed(_ statements: [(String, [Any])]) async throws -> [Int] {
        try await database {
            var began = false
            do {
                _ = try MailCore.call("db_execute", ["query": "BEGIN IMMEDIATE", "params": []])
                began = true
                var affected: [Int] = []
                for (query, params) in statements {
                    let result = try MailCore.call("db_execute", ["query": query, "params": params])
                    affected.append(((result as? [String: Any])?["rowsAffected"] as? NSNumber)?.intValue ?? 0)
                }
                _ = try MailCore.call("db_execute", ["query": "COMMIT", "params": []])
                return affected
            } catch {
                if began {
                    _ = try? MailCore.call("db_execute", ["query": "ROLLBACK", "params": []])
                } else {
                    AppLog.write(level: "warn", category: "db_race", message: "BackgroundMail.committed collided with active transaction; skipped without rollback: \(error.localizedDescription)")
                }
                throw error
            }
        } as? [Int] ?? []
    }

    private static func int(_ value: Any?) -> Int64? { (value as? NSNumber)?.int64Value }
    private static var now: Int64 { Int64(Date().timeIntervalSince1970) }

    private func performScheduledSends() async -> ScheduledSendResult {
        var result = ScheduledSendResult()
        do {
            let columns = try await Self.select("SELECT name FROM pragma_table_info('scheduled_emails') WHERE name IN ('raw_mime', 'claimed_at')", [])
            guard columns.count == 2 else { return result } // The app hasn't migrated this database yet.
            let now = Self.now
            _ = try await Self.committed([(
                "UPDATE scheduled_emails SET status = 'failed' WHERE status = 'sending' AND (claimed_at IS NULL OR claimed_at < $1)",
                [now - ScheduledSendRules.staleSendingSeconds]
            )])
            let due = try await Self.select("SELECT id FROM scheduled_emails WHERE status = 'pending' AND raw_mime IS NOT NULL AND "
                                            + ScheduledSendRules.dueSQL("$1") + " ORDER BY scheduled_at ASC", [now])
            for row in due {
                guard let id = row["id"] as? String, !Task.isCancelled else { continue }
                switch await sendOne(id) {
                case .some(true): result.sent += 1
                case .some(false): result.failed += 1
                case .none: break
                }
            }
        } catch {
            AppLog.write(level: "error", category: "background", message: String(format: "SuiteMail scheduled send run failed: %@", error.localizedDescription))
        }
        return result
    }

    private func setStatus(_ id: String, _ status: String) async {
        // If this can't be recorded the row stays 'sending' and is later marked failed: never sent twice.
        _ = try? await Self.committed([("UPDATE scheduled_emails SET status = $1 WHERE id = $2 AND status = 'sending'", [status, id])])
    }

    /// true = sent, false = failed, nil = not claimed or put back to pending.
    private func sendOne(_ id: String) async -> Bool? {
        do {
            let now = Self.now
            let claimed = try await Self.committed([("UPDATE scheduled_emails SET status = 'sending', claimed_at = $2 WHERE id = $1 AND status = 'pending' AND "
                                                     + ScheduledSendRules.dueSQL("$2"), [id, now])])
            guard claimed.first == 1 else { return nil } // Not due any more, cancelled, or claimed by someone else.
        } catch { return nil }
        do {
            guard let row = try await Self.select("SELECT s.raw_mime, s.thread_id, s.recurrence_rule, s.scheduled_at, s.created_at, a.email, a.provider "
                    + "FROM scheduled_emails s LEFT JOIN accounts a ON a.id = s.account_id WHERE s.id = $1", [id]).first,
                  let raw = row["raw_mime"] as? String, let scheduledAt = Self.int(row["scheduled_at"]) else { throw SendOutcome.failed }
            // Match the JS sender: a missing account, or one that isn't Gmail, can't send scheduled mail.
            guard let email = row["email"] as? String, row["provider"] as? String == "gmail_api" else { throw SendOutcome.failed }
            let createdAt = Self.int(row["created_at"])
            var body: [String: Any] = ["raw": try ScheduledSendRules.prepareForSend(raw, now: Date(),
                                                                                    unique: UUID().uuidString.replacingOccurrences(of: "-", with: ""))]
            if let thread = row["thread_id"] as? String { body["threadId"] = thread }
            let json = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
            var invalid: String?
            while true {
                let token = try await scheduledSendToken(email, invalid: invalid)
                // Re-check right before the request with a fresh clock reading.
                guard ScheduledSendRules.isDue(scheduledAt: scheduledAt, createdAt: createdAt, now: Self.now) else { throw SendOutcome.notSent }
                let status = try await postScheduled(json, token: token)
                if (200..<300).contains(status) { break }
                if status == 401, invalid == nil { invalid = token; continue } // Nothing was sent; renew once.
                // 401 again, 429 and 503 mean Gmail did not process it; any other error may have been half-processed.
                throw [401, 429, 503].contains(status) ? SendOutcome.notSent : SendOutcome.failed
            }
            let rule = row["recurrence_rule"] as? String
            let next = ScheduledSendRules.isRecurring(rule) ? ScheduledSendRules.nextOccurrence(scheduledAt, rule: rule!) : nil
            var statements: [(String, [Any])] = [("UPDATE scheduled_emails SET status = 'sent' WHERE id = $1 AND status = 'sending'", [id])]
            if let next {
                statements.append(("""
                    INSERT INTO scheduled_emails (id, account_id, to_addresses, cc_addresses, bcc_addresses, subject, body_html, reply_to_message_id,
                      thread_id, scheduled_at, signature_id, attachment_paths, recurrence_rule, from_address, raw_mime)
                    SELECT $1, account_id, to_addresses, cc_addresses, bcc_addresses, subject, body_html, reply_to_message_id, thread_id, $2,
                      signature_id, attachment_paths, recurrence_rule, from_address, raw_mime FROM scheduled_emails WHERE id = $3
                    """, [UUID().uuidString.lowercased(), next, id]))
            }
            // Gmail has the email now. Record it; if the database stays busy, the row stays 'sending' and is
            // later marked failed rather than sent again.
            for attempt in 0..<20 {
                do { _ = try await Self.committed(statements); break }
                catch { if attempt < 19 { try? await Task.sleep(nanoseconds: 250_000_000) } else { NSLog("SuiteMail could not record scheduled send %@", id) } }
            }
            return true
        } catch SendOutcome.notSent {
            await setStatus(id, "pending") // Gmail never saw it: safe to try again later.
            return nil
        } catch {
            AppLog.write(level: "error", category: "background", message: String(format: "SuiteMail scheduled email %@ failed: %@", id, error.localizedDescription))
            await setStatus(id, "failed")
            return false
        }
    }

    /// Reuses the stored Gmail authorization; a failure to get a token means nothing was sent.
    private func scheduledSendToken(_ email: String, invalid: String?) async throws -> String {
        #if DEBUG
        if let token = UserDefaults.standard.string(forKey: "SuiteMailDebugScheduledAccessToken") { return token }
        #endif
        do { return try await GoogleMail.shared.token(email, invalid: invalid).value }
        catch { throw SendOutcome.notSent }
    }

    /// Returns the HTTP status. Throws notSent when the request never left the device, failed when Gmail may have received it.
    nonisolated private func postScheduled(_ json: String, token: String) async throws -> Int {
        let headers = ["Authorization": "Bearer " + token, "Content-Type": "application/json; charset=UTF-8"]
        do {
            #if DEBUG
            if let debug = UserDefaults.standard.string(forKey: "SuiteMailDebugScheduledSendURL"), let url = URL(string: debug) {
                var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
                request.httpMethod = "POST"
                headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
                request.httpBody = Data(json.utf8)
                let (_, response) = try await URLSession.shared.data(for: request)
                return (response as? HTTPURLResponse)?.statusCode ?? 0
            }
            #endif
            return try await GoogleMail.request(URL(string: GoogleMail.base + "/messages/send")!, method: "POST",
                                                headers: headers, body: json, timeout: 30).http.statusCode
        } catch let error as URLError {
            let neverSent: [URLError.Code] = [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
                                              .internationalRoamingOff, .dataNotAllowed, .secureConnectionFailed, .appTransportSecurityRequiresSecureConnection]
            throw neverSent.contains(error.code) ? SendOutcome.notSent : SendOutcome.failed
        }
    }

    // MARK: - Background historical backfill

    private enum BackfillError: Error {
        case rateLimited
        case http(Int)
    }

    private struct BatchPart {
        let status: Int
        let body: String
    }

    private static func sql(_ value: String?) -> Any {
        value ?? NSNull()
    }

    private func accountsNeedingBackfill() async throws -> [[String: Any]] {
        try await Self.select(
            "SELECT id, email FROM accounts WHERE is_active = 1 AND provider = 'gmail_api' AND (history_id IS NULL OR history_id = '') ORDER BY id",
            []
        )
    }

    private func readSyncPeriodDays(_ accountId: String) async -> Int {
        if let rows = try? await Self.select(
            """
            SELECT COALESCE((SELECT value FROM settings WHERE key = $1),
                (SELECT value FROM settings WHERE key = 'sync_period_days')) AS value
            """,
            ["sync_period_days:" + accountId]
        ),
           let raw = rows.first?["value"] as? String,
           let parsed = Int(raw), parsed > 0 {
            return parsed
        }
        return Self.defaultSyncDays
    }

    private func accountStillNeedsBackfill(_ accountId: String) async throws -> Bool {
        let rows = try await Self.select(
            "SELECT history_id FROM accounts WHERE id = $1 AND is_active = 1 AND provider = 'gmail_api'",
            [accountId]
        )
        guard let row = rows.first else { return false }
        let cursor = row["history_id"] as? String ?? ""
        return cursor.isEmpty
    }

    private func pendingResourceIDs(accountId: String, threadIDs: [String]) async throws -> Set<String> {
        guard !threadIDs.isEmpty else { return [] }
        let placeholders = (0..<threadIDs.count).map { "$\($0 + 2)" }.joined(separator: ",")
        let params: [Any] = [accountId] + threadIDs
        let rows = try await Self.select(
            "SELECT DISTINCT resource_id FROM pending_operations WHERE account_id = $1 AND status = 'pending' AND resource_id IN (\(placeholders))",
            params
        )
        return Set(rows.compactMap { $0["resource_id"] as? String })
    }

    private func checkBackgroundActive() throws {
        try Task.checkCancellation()
        if foreground { throw CancellationError() }
    }

    private func paceBackfill(accountId: String, cost: Int) async throws {
        try checkBackgroundActive()
        let cooldown = Date(timeIntervalSince1970: UserDefaults.standard.double(forKey: "gmail-backfill-cooldown:" + accountId))
        let until = max(nextBackfillRequest, cooldown)
        let wait = until.timeIntervalSinceNow
        if wait > 15 { throw BackfillError.rateLimited }
        if wait > 0 {
            try await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            try checkBackgroundActive()
        }
        // 2,000 units/minute (33 units/sec) to avoid Gmail 429 bursts when other clients are active.
        nextBackfillRequest = Date().addingTimeInterval(Double(cost) * 0.03)
    }

    private static func isRateLimit(status: Int, body: String) -> Bool {
        status == 429 || (status == 403 && (body.contains("rateLimitExceeded")
            || body.contains("userRateLimitExceeded") || body.contains("RATE_LIMIT_EXCEEDED")))
    }

    private func recordBackfillCooldown(accountId: String, http: HTTPURLResponse) {
        var delay: TimeInterval = 60
        if let retry = http.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: .whitespacesAndNewlines),
           let seconds = TimeInterval(retry) {
            delay = max(delay, seconds)
        }
        UserDefaults.standard.set(Date().addingTimeInterval(delay).timeIntervalSince1970,
                                  forKey: "gmail-backfill-cooldown:" + accountId)
    }

    private func backfillGetJSON(accountId: String, email: String, url: URL, cost: Int,
                                 token: inout String, retried: Bool = false) async throws -> [String: Any] {
        try await paceBackfill(accountId: accountId, cost: cost)
        let response = try await GoogleMail.request(url, headers: ["Authorization": "Bearer " + token], timeout: 20)
        try checkBackgroundActive()
        let status = response.http.statusCode
        if status == 401 && !retried {
            token = try await GoogleMail.shared.token(email, invalid: token).value
            return try await backfillGetJSON(accountId: accountId, email: email, url: url, cost: cost, token: &token, retried: true)
        }
        let text = String(decoding: response.data, as: UTF8.self)
        if Self.isRateLimit(status: status, body: text) {
            recordBackfillCooldown(accountId: accountId, http: response.http)
            throw BackfillError.rateLimited
        }
        guard (200..<300).contains(status),
              let json = try JSONSerialization.jsonObject(with: response.data) as? [String: Any] else {
            throw BackfillError.http(status)
        }
        return json
    }

    private func fetchBackfillBatch(accountId: String, email: String, threadIDs: [String],
                                    token: inout String, retried: Bool = false) async throws -> [String: [String: Any]] {
        try await paceBackfill(accountId: accountId, cost: threadIDs.count * 10)
        let boundary = "suitemail_backfill_" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let body = Self.buildBackfillBatchBody(boundary: boundary, threadIDs: threadIDs)
        let response = try await GoogleMail.request(
            Self.backfillBatchURL,
            method: "POST",
            headers: [
                "Authorization": "Bearer " + token,
                "Content-Type": "multipart/mixed; boundary=" + boundary,
            ],
            body: body,
            timeout: 45
        )
        try checkBackgroundActive()
        let status = response.http.statusCode
        if status == 401 && !retried {
            token = try await GoogleMail.shared.token(email, invalid: token).value
            return try await fetchBackfillBatch(accountId: accountId, email: email, threadIDs: threadIDs, token: &token, retried: true)
        }
        let text = String(decoding: response.data, as: UTF8.self)
        if Self.isRateLimit(status: status, body: text) {
            recordBackfillCooldown(accountId: accountId, http: response.http)
            throw BackfillError.rateLimited
        }
        guard (200..<300).contains(status) else { throw BackfillError.http(status) }

        let contentType = response.http.value(forHTTPHeaderField: "Content-Type") ?? ""
        let parts = Self.parseBackfillBatchResponse(contentType: contentType, text: text)
        var threads: [String: [String: Any]] = [:]
        var sawUnauthorized = false
        for (index, id) in threadIDs.enumerated() {
            guard let part = parts[String(index)] else { throw BackfillError.http(502) }
            if part.status == 404 { continue }
            if part.status == 401 { sawUnauthorized = true; continue }
            if Self.isRateLimit(status: part.status, body: part.body) {
                UserDefaults.standard.set(Date().addingTimeInterval(60).timeIntervalSince1970,
                                          forKey: "gmail-backfill-cooldown:" + accountId)
                throw BackfillError.rateLimited
            }
            guard (200..<300).contains(part.status) else { throw BackfillError.http(part.status) }
            if !part.body.isEmpty,
               let data = part.body.data(using: .utf8),
               let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                threads[id] = json
            }
        }
        if sawUnauthorized && !retried {
            token = try await GoogleMail.shared.token(email, invalid: token).value
            return try await fetchBackfillBatch(accountId: accountId, email: email, threadIDs: threadIDs, token: &token, retried: true)
        }
        if sawUnauthorized { throw BackfillError.http(401) }
        return threads
    }

    private func fetchNotificationMetadata(messageIDs: [String], token: String, deadline: Date) async -> [String: [String: Any]] {
        var results: [String: [String: Any]] = [:]
        var index = 0
        while index < messageIDs.count {
            guard !Task.isCancelled, Date() < deadline else { break }
            let end = min(index + Self.notificationMetadataBatchSize, messageIDs.count)
            let chunk = Array(messageIDs[index..<end])
            index = end
            let remaining = max(0.1, deadline.timeIntervalSinceNow)
            if chunk.count == 1, let msgId = chunk.first {
                guard let encoded = msgId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
                      var components = URLComponents(string: GoogleMail.base + "/messages/" + encoded) else { continue }
                components.queryItems = [
                    URLQueryItem(name: "format", value: "metadata"),
                    URLQueryItem(name: "metadataHeaders", value: "From"),
                    URLQueryItem(name: "metadataHeaders", value: "Subject"),
                    URLQueryItem(name: "metadataHeaders", value: "List-Unsubscribe"),
                    URLQueryItem(name: "metadataHeaders", value: "List-Unsubscribe-Post"),
                ]
                guard let url = components.url,
                      let response = try? await GoogleMail.request(url, headers: ["Authorization": "Bearer " + token],
                                                                   timeout: min(5, remaining)),
                      response.http.statusCode == 200,
                      let json = try? JSONSerialization.jsonObject(with: response.data) as? [String: Any] else { continue }
                results[msgId] = json
                continue
            }
            let boundary = "suitemail_notify_" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
            let body = Self.buildNotificationMetadataBatchBody(boundary: boundary, messageIDs: chunk)
            guard let response = try? await GoogleMail.request(
                Self.backfillBatchURL,
                method: "POST",
                headers: [
                    "Authorization": "Bearer " + token,
                    "Content-Type": "multipart/mixed; boundary=" + boundary,
                ],
                body: body,
                timeout: min(10, remaining)
            ), (200..<300).contains(response.http.statusCode) else { continue }
            let contentType = response.http.value(forHTTPHeaderField: "Content-Type") ?? ""
            let text = String(decoding: response.data, as: UTF8.self)
            let parts = Self.parseBackfillBatchResponse(contentType: contentType, text: text)
            for (partIndex, msgId) in chunk.enumerated() {
                guard let part = parts[String(partIndex)],
                      (200..<300).contains(part.status),
                      !part.body.isEmpty,
                      let data = part.body.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                results[msgId] = json
            }
        }
        return results
    }

    private static func buildNotificationMetadataBatchBody(boundary: String, messageIDs: [String]) -> String {
        var result = ""
        for (index, id) in messageIDs.enumerated() {
            let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
            result += "--\(boundary)\r\nContent-Type: application/http\r\nContent-ID: <\(index)>\r\n\r\n"
            result += "GET /gmail/v1/users/me/messages/\(encoded)?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post\r\n\r\n"
        }
        result += "--\(boundary)--\r\n"
        return result
    }

    private static func buildBackfillBatchBody(boundary: String, threadIDs: [String]) -> String {
        var result = ""
        for (index, id) in threadIDs.enumerated() {
            let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
            result += "--\(boundary)\r\nContent-Type: application/http\r\nContent-ID: <\(index)>\r\n\r\n"
            result += "GET /gmail/v1/users/me/threads/\(encoded)?format=metadata\r\n\r\n"
        }
        result += "--\(boundary)--\r\n"
        return result
    }

    private static func parseBackfillBatchResponse(contentType: String, text: String) -> [String: BatchPart] {
        var boundary: String?
        if let range = contentType.range(of: "boundary=", options: .caseInsensitive) {
            let tail = contentType[range.upperBound...]
            if tail.hasPrefix("\"") {
                let inner = tail.dropFirst()
                if let end = inner.firstIndex(of: "\"") { boundary = String(inner[..<end]) }
            } else {
                let end = tail.firstIndex(where: { $0 == ";" || $0.isWhitespace }) ?? tail.endIndex
                boundary = String(tail[..<end])
            }
        }
        if boundary == nil, let start = text.range(of: "--") {
            let tail = text[start.upperBound...]
            if let end = tail.firstIndex(of: "\n") {
                boundary = String(tail[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        guard let boundary, !boundary.isEmpty else { return [:] }
        var result: [String: BatchPart] = [:]
        for raw in text.components(separatedBy: "--" + boundary) {
            let part = raw.trimmingCharacters(in: CharacterSet(charactersIn: "\r\n"))
            if part.isEmpty || part.hasPrefix("--") { continue }
            guard let headerSplit = splitHTTPPart(part) else { continue }
            guard let id = extractContentID(headerSplit.headers) else { continue }
            guard let httpSplit = splitHTTPPart(headerSplit.body) else { continue }
            let statusLine = httpSplit.headers.components(separatedBy: .newlines).first ?? ""
            let tokens = statusLine.split(separator: " ")
            guard tokens.count >= 2, let status = Int(tokens[1]) else { continue }
            result[id] = BatchPart(status: status, body: httpSplit.body.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return result
    }

    private static func splitHTTPPart(_ text: String) -> (headers: String, body: String)? {
        if let range = text.range(of: "\r\n\r\n") {
            return (String(text[..<range.lowerBound]), String(text[range.upperBound...]))
        }
        if let range = text.range(of: "\n\n") {
            return (String(text[..<range.lowerBound]), String(text[range.upperBound...]))
        }
        return nil
    }

    private static func extractContentID(_ headers: String) -> String? {
        for line in headers.components(separatedBy: .newlines) {
            guard let range = line.range(of: "Content-ID:", options: .caseInsensitive) else { continue }
            var value = String(line[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if value.hasPrefix("<") { value.removeFirst() }
            if value.hasSuffix(">") { value.removeLast() }
            if value.hasPrefix("response-") { value = String(value.dropFirst("response-".count)) }
            if !value.isEmpty { return value }
        }
        return nil
    }

    private static func backfillQuery(daysBack: Int) -> String {
        let after = Calendar.current.date(byAdding: .day, value: -daysBack, to: Date()) ?? Date()
        let comps = Calendar.current.dateComponents([.year, .month, .day], from: after)
        return "after:\(comps.year ?? 2025)/\(comps.month ?? 1)/\(comps.day ?? 1)"
    }

    private static func parseBackfillCheckpoint(_ raw: String?, daysBack: Int) -> [String: Any]? {
        guard let raw, !raw.isEmpty, let data = raw.data(using: .utf8),
              let saved = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        guard (saved["version"] as? Int) == 1,
              (saved["daysBack"] as? Int) == daysBack,
              let historyId = saved["historyId"] as? String, !historyId.isEmpty,
              let query = saved["query"] as? String, !query.isEmpty,
              saved["completed"] is Int,
              saved["storedIds"] is [String] else { return nil }
        return saved
    }

    private static func headerValue(_ message: [String: Any], _ name: String) -> String? {
        guard let payload = message["payload"] as? [String: Any],
              let headers = payload["headers"] as? [[String: Any]] else { return nil }
        for h in headers {
            if let key = h["name"] as? String, key.caseInsensitiveCompare(name) == .orderedSame {
                return h["value"] as? String
            }
        }
        return nil
    }

    /// Matches parseEmailAddress in src/services/gmail/messageParser.ts.
    private static func parseEmailAddress(_ raw: String?) -> (name: String?, address: String?) {
        guard let raw else { return (nil, nil) }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (nil, nil) }
        if let lt = trimmed.lastIndex(of: "<"), let gt = trimmed.lastIndex(of: ">"), lt < gt {
            let addr = trimmed[trimmed.index(after: lt)..<gt].trimmingCharacters(in: .whitespacesAndNewlines)
            var name = trimmed[..<lt].trimmingCharacters(in: .whitespacesAndNewlines)
            if name.hasPrefix("\"") && name.hasSuffix("\"") && name.count >= 2 {
                name = String(name.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            let address = addr.isEmpty ? nil : addr
            let displayName = (name.isEmpty || name == address) ? nil : name
            return (displayName, address)
        }
        return (nil, trimmed)
    }

    private static func buildThreadStorageStatements(accountId: String, thread: [String: Any]) -> [(String, [Any])] {
        guard let threadId = thread["id"] as? String, !threadId.isEmpty,
              let messages = thread["messages"] as? [[String: Any]], !messages.isEmpty else { return [] }

        var allLabels: [String] = []
        var labelSet = Set<String>()
        var allRead = true
        var anyStarred = false
        var anyAttachments = false
        var firstSubject: String?
        var lastSnippet = ""
        var lastDate: Int64 = 0
        var messageIDs: [String] = []
        var messageUpserts: [(String, [Any])] = []

        for (index, msg) in messages.enumerated() {
            guard let msgId = msg["id"] as? String, !msgId.isEmpty else { continue }
            messageIDs.append(msgId)
            let msgLabels = msg["labelIds"] as? [String] ?? []
            for lid in msgLabels where !lid.isEmpty && labelSet.insert(lid).inserted {
                allLabels.append(lid)
            }
            let isRead = !msgLabels.contains("UNREAD")
            let isStarred = msgLabels.contains("STARRED")
            if !isRead { allRead = false }
            if isStarred { anyStarred = true }

            let payload = msg["payload"] as? [String: Any]
            let hasAtt = (payload?["mimeType"] as? String) == "multipart/mixed"
            if hasAtt { anyAttachments = true }

            let from = parseEmailAddress(headerValue(msg, "From"))
            let subject = headerValue(msg, "Subject")
            let snippet = MailNotificationSummary.decodeHtmlEntities(msg["snippet"] as? String ?? "")
            let internalDate = Int64(msg["internalDate"] as? String ?? "0") ?? 0
            let rawSize = (msg["sizeEstimate"] as? NSNumber)?.intValue ?? 0

            if index == 0 { firstSubject = subject }
            if index == messages.count - 1 {
                lastSnippet = snippet
                lastDate = internalDate
            }

            let msgSQL = """
                INSERT INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, cc_addresses, bcc_addresses, reply_to, subject, snippet, date, is_read, is_starred, body_html, body_text, body_cached, raw_size, internal_date, list_unsubscribe, list_unsubscribe_post, auth_results, message_id_header, references_header, in_reply_to_header, imap_uid, imap_folder)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL,0,$15,$16,$17,$18,NULL,NULL,NULL,NULL,NULL,NULL)
                ON CONFLICT(account_id, id) DO UPDATE SET
                  from_address=$4, from_name=$5, to_addresses=$6, cc_addresses=$7, bcc_addresses=$8, reply_to=$9,
                  subject=$10, snippet=$11, date=$12, is_read=$13, is_starred=$14, raw_size=$15, internal_date=$16,
                  list_unsubscribe=$17, list_unsubscribe_post=$18
                """
            messageUpserts.append((msgSQL, [
                msgId,
                accountId,
                threadId,
                sql(from.address),
                sql(from.name),
                sql(headerValue(msg, "To")),
                sql(headerValue(msg, "Cc")),
                sql(headerValue(msg, "Bcc")),
                sql(headerValue(msg, "Reply-To")),
                sql(subject),
                snippet,
                internalDate,
                isRead ? 1 : 0,
                isStarred ? 1 : 0,
                rawSize,
                internalDate,
                sql(headerValue(msg, "List-Unsubscribe")),
                sql(headerValue(msg, "List-Unsubscribe-Post")),
            ]))
        }

        guard !messageIDs.isEmpty else { return [] }

        var statements: [(String, [Any])] = []
        let threadSQL = """
            INSERT INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_read, is_starred, is_important, has_attachments, is_filtered)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, 0))
            ON CONFLICT(account_id, id) DO UPDATE SET
              subject=$3, snippet=$4, last_message_at=$5, message_count=$6, is_read=$7, is_starred=$8, is_important=$9, has_attachments=$10,
              is_filtered=COALESCE($11, threads.is_filtered)
            """
        statements.append((threadSQL, [
            threadId,
            accountId,
            sql(firstSubject),
            lastSnippet,
            lastDate,
            messageIDs.count,
            allRead ? 1 : 0,
            anyStarred ? 1 : 0,
            labelSet.contains("IMPORTANT") ? 1 : 0,
            anyAttachments ? 1 : 0,
            NSNull(),
        ]))
        statements.append(("DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2", [accountId, threadId]))
        for lid in allLabels {
            statements.append(("INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, $3)",
                               [accountId, threadId, lid]))
        }
        statements.append(contentsOf: messageUpserts)

        let placeholders = (0..<messageIDs.count).map { "$\($0 + 3)" }.joined(separator: ",")
        let deleteParams: [Any] = [accountId, threadId] + messageIDs
        statements.append(("DELETE FROM messages WHERE account_id = $1 AND thread_id = $2 AND id NOT IN (\(placeholders))", deleteParams))
        return statements
    }

    private func encodeCheckpoint(_ checkpoint: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: checkpoint)
        return String(decoding: data, as: UTF8.self)
    }

    private func backfillAccount(id accountId: String, email: String, daysBack: Int, deadline: Date) async throws -> Bool {
        var token = try await GoogleMail.shared.token(email).value
        let key = "gmail_initial_sync:" + accountId
        let savedRows = try await Self.select("SELECT value FROM settings WHERE key = $1", [key])
        var checkpoint = Self.parseBackfillCheckpoint(savedRows.first?["value"] as? String, daysBack: daysBack) ?? [:]

        if checkpoint.isEmpty {
            let profileURL = URL(string: GoogleMail.base + "/profile?fields=historyId")!
            let profile = try await backfillGetJSON(accountId: accountId, email: email, url: profileURL, cost: 1, token: &token)
            guard let historyId = profile["historyId"] as? String, !historyId.isEmpty else { return false }
            checkpoint = [
                "version": 1,
                "daysBack": daysBack,
                "query": Self.backfillQuery(daysBack: daysBack),
                "historyId": historyId,
                "completed": 0,
                "total": 0,
                "storedIds": [String](),
            ]
            try checkBackgroundActive()
            guard try await accountStillNeedsBackfill(accountId) else { return true }
            _ = try await Self.committed([(
                "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
                [key, try encodeCheckpoint(checkpoint)]
            )])
        }

        while true {
            try checkBackgroundActive()
            if Date() >= deadline { return false }

            let query = checkpoint["query"] as? String ?? Self.backfillQuery(daysBack: daysBack)
            var components = URLComponents(string: GoogleMail.base + "/threads")!
            var items = [
                URLQueryItem(name: "maxResults", value: String(Self.backfillPageSize)),
                URLQueryItem(name: "q", value: query),
            ]
            if let pageToken = checkpoint["pageToken"] as? String, !pageToken.isEmpty {
                items.append(URLQueryItem(name: "pageToken", value: pageToken))
            }
            components.queryItems = items

            let listResponse = try await backfillGetJSON(accountId: accountId, email: email, url: components.url!, cost: 5, token: &token)
            let stubs = listResponse["threads"] as? [[String: Any]] ?? []
            var completed = checkpoint["completed"] as? Int ?? 0
            let estimate = listResponse["resultSizeEstimate"] as? Int ?? 0
            let prevTotal = checkpoint["total"] as? Int ?? 0
            checkpoint["total"] = max(prevTotal, max(completed + stubs.count, estimate))

            var storedIds = checkpoint["storedIds"] as? [String] ?? []
            let storedSet = Set(storedIds)
            let remaining = stubs.compactMap { $0["id"] as? String }.filter { !$0.isEmpty && !storedSet.contains($0) }

            var start = 0
            while start < remaining.count {
                try checkBackgroundActive()
                if Date() >= deadline { return false }
                let end = min(start + Self.backfillChunkSize, remaining.count)
                let chunk = Array(remaining[start..<end])
                start = end

                let fetched = try await fetchBackfillBatch(accountId: accountId, email: email, threadIDs: chunk, token: &token)
                try checkBackgroundActive()
                guard try await accountStillNeedsBackfill(accountId) else { return true }

                let pending = try await pendingResourceIDs(accountId: accountId, threadIDs: chunk)
                var txStatements: [(String, [Any])] = []
                for id in chunk {
                    if !pending.contains(id), let thread = fetched[id] {
                        txStatements.append(contentsOf: Self.buildThreadStorageStatements(accountId: accountId, thread: thread))
                    }
                    storedIds.append(id)
                    completed += 1
                }
                checkpoint["storedIds"] = storedIds
                checkpoint["completed"] = completed
                txStatements.append((
                    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
                    [key, try encodeCheckpoint(checkpoint)]
                ))
                _ = try await Self.committed(txStatements)
            }

            if let nextPageToken = listResponse["nextPageToken"] as? String, !nextPageToken.isEmpty {
                checkpoint["pageToken"] = nextPageToken
                checkpoint["storedIds"] = [String]()
                try checkBackgroundActive()
                guard try await accountStillNeedsBackfill(accountId) else { return true }
                _ = try await Self.committed([(
                    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT(key) DO UPDATE SET value = $2",
                    [key, try encodeCheckpoint(checkpoint)]
                )])
            } else {
                break
            }
        }

        try checkBackgroundActive()
        guard let historyId = checkpoint["historyId"] as? String, !historyId.isEmpty else { return false }
        _ = try await Self.committed([
            ("UPDATE accounts SET history_id = $1, last_sync_at = unixepoch(), updated_at = unixepoch() WHERE id = $2", [historyId, accountId]),
            ("INSERT INTO settings (key, value) VALUES ($1, '') ON CONFLICT(key) DO UPDATE SET value = ''", [key]),
        ])
        return true
    }

    /// Runs historical metadata backfill for any Gmail account that does not yet have a history cursor.
    /// Returns true when all active Gmail accounts are caught up.
    private func backfillWork(deadline: Date) async throws -> Bool {
        let accounts = try await accountsNeedingBackfill()
        guard !accounts.isEmpty else { return true }
        var allFinished = true
        for account in accounts {
            try checkBackgroundActive()
            if Date() >= deadline { return false }
            guard let id = account["id"] as? String, !id.isEmpty,
                  let email = account["email"] as? String, !email.isEmpty else { continue }
            do {
                let daysBack = await readSyncPeriodDays(id)
                let done = try await backfillAccount(id: id, email: email, daysBack: daysBack, deadline: deadline)
                if !done { allFinished = false }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // One rate-limited or revoked account must not starve other accounts.
                allFinished = false
            }
        }
        return allFinished
    }
}
