import Capacitor
import Foundation
import UIKit
import UserNotifications

private struct Unchecked<T>: @unchecked Sendable { let value: T }

/// Persists Archive / Mark as read / Reply taps until they are known to have run, so a killed app, a missing
/// network or a suspended web view never loses one. Stored next to the other private mail data.
final class PendingActionStore {
    static let shared = PendingActionStore()
    private let lock = NSLock()

    private func file() throws -> URL {
        try MailStorage.directory("NotificationActions").appendingPathComponent("pending.json")
    }

    private func load() -> [PendingNotificationAction] {
        guard let url = try? file(), let data = try? Data(contentsOf: url),
              let items = try? JSONDecoder().decode([PendingNotificationAction].self, from: data) else { return [] }
        let cutoff = Date().addingTimeInterval(-NotificationActionRules.maxPendingAge)
        return items.filter { $0.created > cutoff }
    }

    private func save(_ items: [PendingNotificationAction]) {
        guard let url = try? file(), let data = try? JSONEncoder().encode(items) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func add(_ item: PendingNotificationAction) {
        lock.lock(); defer { lock.unlock() }
        var items = load().filter { $0.id != item.id }
        items.append(item)
        save(items)
    }

    func get(_ id: String) -> PendingNotificationAction? {
        lock.lock(); defer { lock.unlock() }
        return load().first { $0.id == id }
    }

    func remove(_ id: String) {
        lock.lock(); defer { lock.unlock() }
        save(load().filter { $0.id != id })
    }

    /// Gives one runner ownership of the matching actions for `seconds` and returns them.
    func claim(_ ids: [String]? = nil, for seconds: TimeInterval) -> [PendingNotificationAction] {
        lock.lock(); defer { lock.unlock() }
        let now = Date()
        var claimed: [PendingNotificationAction] = []
        let items = load().map { item -> PendingNotificationAction in
            var item = item
            let owned = item.inFlightUntil.map { $0 > now } ?? false
            if !owned, ids?.contains(item.id) ?? true {
                item.inFlightUntil = now.addingTimeInterval(seconds)
                claimed.append(item)
            }
            return item
        }
        save(items)
        return claimed
    }

    func release(_ id: String) {
        lock.lock(); defer { lock.unlock() }
        save(load().map { item in
            var item = item
            if item.id == id { item.inFlightUntil = nil }
            return item
        })
    }
}

/// Actions on mail notifications (Archive, Mark as read, inline Reply), matching Android.
///
/// iOS mail alerts are local notifications. The UNUserNotificationCenter delegate lives here, not in Capacitor,
/// because a background action can launch the app without any UI or web view:
///  - app in the foreground: the shared JS handler runs it (same code as Android) and shows an in-app toast;
///  - otherwise: this class runs it against the Gmail API inside a background-task assertion, then replaces the
///    notification with a quiet "Archived" / "Will archive when online" / "Couldn't archive" note;
///  - anything that cannot finish now (offline, IMAP account) stays in `PendingActionStore`. The next
///    background refresh retries Gmail accounts, and the next time the app opens its JS offline queue runs it.
@MainActor
final class NotificationActions: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationActions()
    private static let jsClaimSeconds: TimeInterval = 120
    private weak var plugin: SuiteMailPlugin?
    private var router: NotificationRouter?
    private var pendingOpen: [String: String]?
    private var deferred: [UNNotificationResponse] = []
    private var nativeWorkers: [String: Task<Void, Never>] = [:]
    private let store = PendingActionStore.shared

    /// Cancels in-flight background notification workers when the app enters the foreground so background
    /// and foreground processing never contend on SQLite or provider state.
    func cancelBackgroundRuns() {
        for (_, worker) in nativeWorkers {
            worker.cancel()
        }
        nativeWorkers.removeAll()
    }

    // MARK: Setup

    nonisolated static func registerCategories() {
        let archive = UNNotificationAction(identifier: MailNotificationAction.archive.rawValue, title: "Archive",
                                           options: [], icon: UNNotificationActionIcon(systemImageName: "archivebox"))
        let markRead = UNNotificationAction(identifier: MailNotificationAction.markRead.rawValue, title: "Mark as Read",
                                            options: [], icon: UNNotificationActionIcon(systemImageName: "envelope.open"))
        let reply = UNTextInputNotificationAction(identifier: MailNotificationAction.reply.rawValue, title: "Reply",
                                                  options: [], icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"),
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Write a reply…")
        let unsubscribe = UNNotificationAction(identifier: MailNotificationAction.unsubscribe.rawValue, title: "Unsubscribe",
                                               options: [], icon: UNNotificationActionIcon(systemImageName: "envelope.badge.minus"))
        let category = UNNotificationCategory(identifier: NotificationActionRules.categoryIdentifier,
                                              actions: [reply, archive, markRead], intentIdentifiers: [],
                                              options: [.hiddenPreviewsShowTitle])
        let unsubscribeCategory = UNNotificationCategory(identifier: NotificationActionRules.unsubscribeCategoryIdentifier,
                                                         actions: [unsubscribe, archive, markRead], intentIdentifiers: [],
                                                         options: [.hiddenPreviewsShowTitle])
        UNUserNotificationCenter.current().setNotificationCategories([category, unsubscribeCategory])
    }

    /// Called at launch, before the web view exists, so background action launches are never dropped.
    func installDelegate() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// Deliver any mail tap received before the bridge existed.
    func attach(bridge: CAPBridgeProtocol?, plugin: SuiteMailPlugin) {
        self.plugin = plugin
        router = bridge?.notificationRouter
        UNUserNotificationCenter.current().delegate = self
        if let context = pendingOpen {
            pendingOpen = nil
            openMail(context)
        }
        let replay = deferred
        deferred = []
        for response in replay {
            router?.userNotificationCenter(UNUserNotificationCenter.current(), didReceive: response, withCompletionHandler: {})
        }
        #if DEBUG
        debugOpenNotificationIfRequested()
        #endif
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let notification = Unchecked(value: notification)
        let done = Unchecked(value: completionHandler)
        Task { @MainActor in
            if notification.value.request.identifier == AppleModelReadyAlert.identifier ||
                notification.value.request.content.userInfo["suitemail_feedback"] != nil {
                done.value([.list])
            } else if notification.value.request.trigger is UNPushNotificationTrigger {
                // SuiteMail has no APNs. Only `simctl push` test payloads look like this, and Capacitor would
                // swallow them while it has no push handler.
                done.value([.banner, .list, .sound])
            } else if let router = self.router {
                router.userNotificationCenter(center, willPresent: notification.value, withCompletionHandler: done.value)
            } else {
                done.value([.banner, .list, .sound])
            }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let response = Unchecked(value: response)
        let done = Unchecked(value: completionHandler)
        Task { @MainActor in self.receive(response.value, done.value) }
    }

    private func receive(_ response: UNNotificationResponse, _ done: @escaping () -> Void) {
        if response.notification.request.identifier == AppleModelReadyAlert.identifier {
            done()
            return
        }
        let content = response.notification.request.content
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
           let context = NotificationActionRules.openContext(from: content.userInfo) {
            openMail(context)
            done()
            return
        }
        guard let action = MailNotificationAction(rawValue: response.actionIdentifier),
              NotificationActionRules.isMailCategory(content.categoryIdentifier) else {
            if let router {
                router.userNotificationCenter(UNUserNotificationCenter.current(), didReceive: response, withCompletionHandler: done)
            } else {
                deferred.append(response)
                done()
            }
            return
        }
        process(action, userText: (response as? UNTextInputNotificationResponse)?.userText,
                notification: response.notification, done: done)
    }

    private func openMail(_ context: [String: String]) {
        if let plugin {
            plugin.deliverNotificationOpen(context)
        } else {
            pendingOpen = context
        }
    }

    // MARK: Handling

    func process(_ action: MailNotificationAction, userText: String?, notification: UNNotification, done: @escaping () -> Void) {
        let request = notification.request
        let content = request.content
        guard let context = NotificationActionRules.context(from: content.userInfo) else {
            AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail notification action %@ ignored: notification has no mail context", action.rawValue))
            done()
            return
        }
        let text = userText?.trimmingCharacters(in: .whitespacesAndNewlines)
        let item = PendingNotificationAction(
            id: UUID().uuidString, action: action, accountId: context.accountId, threadId: context.threadId,
            messageId: context.messageId, fromAddress: context.fromAddress, subject: context.subject,
            listUnsubscribe: context.listUnsubscribe, listUnsubscribePost: context.listUnsubscribePost,
            replyText: text?.isEmpty == false ? text : nil, notificationId: request.identifier,
            title: content.title, subtitle: content.subtitle.isEmpty ? nil : content.subtitle,
            body: content.body, created: Date(), inFlightUntil: nil)
        if action == .reply && item.replyText == nil {
            AppLog.write(level: "info", category: "notifications", message: "SuiteMail notification action reply ignored: empty text")
            Task { _ = await complete(item, .failed, viaJS: false) }
            done()
            return
        }
        let foreground = BackgroundMail.shared.isForeground
        AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail notification action %@ thread=%@ account=%@ foreground=%d", action.rawValue, context.threadId, context.accountId, foreground ? 1 : 0))
        store.add(item)
        if foreground, let plugin {
            _ = store.claim([item.id], for: Self.jsClaimSeconds)
            AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail notification action %@ handed to the app's JS handler", action.rawValue))
            plugin.deliver(Self.jsPayload(item))
            done()
        } else {
            runNatively(item, done: done)
        }
    }

    private func runNatively(_ item: PendingNotificationAction, done: @escaping () -> Void) {
        _ = store.claim([item.id], for: 60)
        final class Box { var assertion = UIBackgroundTaskIdentifier.invalid; var worker: Task<Void, Never>? }
        let box = Box()
        box.assertion = UIApplication.shared.beginBackgroundTask(withName: "mail-notification-action") {
            box.worker?.cancel()
        }
        box.worker = Task { @MainActor in
            defer { self.nativeWorkers.removeValue(forKey: item.id) }
            let deadline = Task {
                try? await Task.sleep(nanoseconds: UInt64(NotificationActionRules.nativeDeadline * 1_000_000_000))
                box.worker?.cancel()
            }
            if BackgroundMail.shared.isForeground || Task.isCancelled {
                deadline.cancel()
                self.handOffToForegroundOrRelease(item)
                done()
                if box.assertion != .invalid { UIApplication.shared.endBackgroundTask(box.assertion) }
                return
            }
            let outcome = await self.execute(item)
            deadline.cancel()
            if outcome == .queued && BackgroundMail.shared.isForeground {
                // App moved to the foreground while this background action was yielding; hand off directly to JS.
                self.handOffToForegroundOrRelease(item)
                done()
                if box.assertion != .invalid { UIApplication.shared.endBackgroundTask(box.assertion) }
                return
            }
            let cleanup = await self.complete(item, outcome, viaJS: false)
            done()
            await cleanup?()
            if box.assertion != .invalid { UIApplication.shared.endBackgroundTask(box.assertion) }
        }
        if let worker = box.worker {
            nativeWorkers[item.id] = worker
        }
    }

    private func handOffToForegroundOrRelease(_ item: PendingNotificationAction) {
        store.release(item.id)
        if BackgroundMail.shared.isForeground, let plugin {
            _ = store.claim([item.id], for: Self.jsClaimSeconds)
            AppLog.write(level: "info", category: "bg_fg_handoff", message: "NotificationActions handed action \(item.action.rawValue) (\(item.id)) to foreground JS")
            plugin.deliver(Self.jsPayload(item))
        }
    }

    /// Background refresh: retry queued actions across all providers while in the background.
    func retryPending() async {
        guard !BackgroundMail.shared.isForeground else { return }
        for item in store.claim(for: 60) {
            if Task.isCancelled || BackgroundMail.shared.isForeground {
                handOffToForegroundOrRelease(item)
                continue
            }
            let outcome = await execute(item)
            if outcome == .queued {
                handOffToForegroundOrRelease(item)
                continue
            }
            _ = await complete(item, outcome, viaJS: false)
        }
    }

    // MARK: JS bridge

    static func jsPayload(_ item: PendingNotificationAction) -> [String: Any] {
        var context: [String: Any] = ["accountId": item.accountId, "threadId": item.threadId]
        if let messageId = item.messageId { context["messageId"] = messageId }
        if let from = item.fromAddress { context["fromAddress"] = from }
        if let subject = item.subject { context["subject"] = subject }
        if let listUnsubscribe = item.listUnsubscribe { context["listUnsubscribe"] = listUnsubscribe }
        if let listUnsubscribePost = item.listUnsubscribePost { context["listUnsubscribePost"] = listUnsubscribePost }
        var payload: [String: Any] = ["id": item.id, "action": item.action.rawValue, "context": context]
        if let text = item.replyText { payload["replyText"] = text }
        return payload
    }

    /// The JS handler asks at startup and whenever the app returns to the foreground.
    func claimForJS() -> [[String: Any]] {
        store.claim(for: Self.jsClaimSeconds).map(Self.jsPayload)
    }

    func acknowledge(id: String, outcome: MailActionOutcome) async {
        guard let item = store.get(id) else { return }
        _ = await complete(item, outcome, viaJS: true)
    }

    func clearDeliveredNotifications(accountId: String, threadId: String, messageIds: [String]) async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
        let messageIdSet = Set(
            messageIds
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
        let ids = delivered.compactMap { notification -> String? in
            NotificationActionRules.matchesThreadNotification(
                userInfo: notification.request.content.userInfo,
                accountId: accountId,
                threadId: threadId,
                messageIds: messageIdSet
            ) ? notification.request.identifier : nil
        }
        if !ids.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    // MARK: Outcome and feedback

    /// Records the result. iOS has no toasts, so feedback is a quiet replacement of the notification itself.
    /// Returns the cleanup that removes a transient confirmation after a few seconds.
    private func complete(_ item: PendingNotificationAction, _ outcome: MailActionOutcome, viaJS: Bool) async -> (() async -> Void)? {
        AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail notification action %@ outcome=%@ via=%@", item.action.rawValue, outcome.rawValue, viaJS ? "js" : "native"))
        let center = UNUserNotificationCenter.current()
        // A native run that could not start yet (offline, IMAP) stays pending for the retry and the app's own queue.
        if outcome == .queued && !viaJS { store.release(item.id) } else { store.remove(item.id) }
        if viaJS {
            // The app is open and showed its own toast.
            if outcome == .failed { await postFeedback(item, outcome, keepActions: true) }
            else { center.removeDeliveredNotifications(withIdentifiers: [item.notificationId]) }
            return nil
        }
        if outcome == .failed {
            // Keep the notification, with its actions, so the user can try again or open the message.
            await postFeedback(item, outcome, keepActions: true)
            return nil
        }
        await postFeedback(item, outcome, keepActions: false)
        let id = item.notificationId
        return {
            try? await Task.sleep(nanoseconds: UInt64(NotificationActionRules.feedbackLifetime * 1_000_000_000))
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
        }
    }

    private func postFeedback(_ item: PendingNotificationAction, _ outcome: MailActionOutcome, keepActions: Bool) async {
        let content = UNMutableNotificationContent()
        content.title = NotificationActionRules.feedbackTitle(item.action, outcome)
        content.body = [item.title, item.subtitle].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " — ")
        content.interruptionLevel = .passive
        content.threadIdentifier = "mailbox:\(item.accountId)"
        var extra: [String: String] = ["accountId": item.accountId, "threadId": item.threadId]
        if let from = item.fromAddress { extra["fromAddress"] = from }
        if let subject = item.subject { extra["subject"] = subject }
        if let listUnsubscribe = item.listUnsubscribe { extra["listUnsubscribe"] = listUnsubscribe }
        if let listUnsubscribePost = item.listUnsubscribePost { extra["listUnsubscribePost"] = listUnsubscribePost }
        var info: [String: Any] = ["suitemail_feedback": outcome.rawValue, "cap_extra": extra]
        for (key, value) in extra { info[key] = value }
        content.userInfo = info
        if keepActions {
            let canUnsubscribe = NotificationActionRules.parseUnsubscribe(
                listUnsubscribe: item.listUnsubscribe, listUnsubscribePost: item.listUnsubscribePost
            ).hasActionableTarget
            content.categoryIdentifier = canUnsubscribe
                ? NotificationActionRules.unsubscribeCategoryIdentifier
                : NotificationActionRules.categoryIdentifier
        }
        let request = UNNotificationRequest(identifier: item.notificationId, content: content, trigger: nil)
        do {
            try await UNUserNotificationCenter.current().add(request)
            AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail notification action feedback posted: %@", content.title))
        } catch {
            // Usually notification permission was never granted; the action itself still ran.
            AppLog.write(level: "error", category: "notifications", message: String(format: "SuiteMail notification action feedback not posted: %@", error.localizedDescription))
        }
    }

    // MARK: Gmail execution

    nonisolated private static func select(_ query: String, _ params: [Any]) async throws -> [[String: Any]] {
        try await withCheckedThrowingContinuation { continuation in
            MailCore.database.async {
                do {
                    continuation.resume(returning: try MailCore.call("db_select", ["query": query, "params": params]) as? [[String: Any]] ?? [])
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    private func gmail(_ email: String, _ path: String, method: String, query: [URLQueryItem] = [],
                       json: [String: Any]? = nil) async throws -> (data: Data, status: Int) {
        var components = URLComponents(string: GoogleMail.base + path)!
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw MailError("Invalid Gmail URL.") }
        let body = try json.map { String(decoding: try JSONSerialization.data(withJSONObject: $0), as: UTF8.self) }
        var token = try await GoogleMail.shared.token(email)
        func send() async throws -> (data: Data, http: HTTPURLResponse) {
            try await GoogleMail.request(url, method: method, headers: ["Authorization": "Bearer " + token.value, "Content-Type": "application/json"], body: body)
        }
        var response = try await send()
        if response.http.statusCode == 401 {
            token = try await GoogleMail.shared.token(email, invalid: token.value)
            response = try await send()
        }
        return (response.data, response.http.statusCode)
    }

    private func threadPath(_ id: String) -> String {
        "/threads/" + (id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)
    }

    /// Runs the action natively across Gmail, IMAP, MS Graph, and EWS. `.queued` means nothing happened yet
    /// and it is safe to try again later; a reply that might have been sent is never reported as queued.
    func execute(_ item: PendingNotificationAction) async -> MailActionOutcome {
        let account: [String: Any]
        let email: String
        let provider: String
        do {
            let rows = try await Self.select(
                """
                SELECT id, email, provider, imap_host, imap_port, imap_security, imap_username, imap_password,
                       smtp_host, smtp_port, smtp_security, auth_method, oauth_provider, oauth_client_id,
                       oauth_client_secret, oauth_tenant, access_token, refresh_token, token_expires_at,
                       accept_invalid_certs
                FROM accounts WHERE id = $1 AND is_active = 1 LIMIT 1
                """,
                [item.accountId]
            )
            guard let row = rows.first, let foundEmail = row["email"] as? String, let foundProvider = row["provider"] as? String else {
                return .failed
            }
            account = row
            email = foundEmail
            provider = foundProvider
        } catch { return .queued }

        if item.action == .unsubscribe {
            return await executeUnsubscribe(item, account: account, provider: provider, email: email)
        }

        switch provider {
        case "gmail_api":
            return await executeGmail(item, email: email)
        case "imap":
            return await executeImap(item, account: account, email: email)
        case "msgraph", "ews":
            return await executeMicrosoft(item, account: account, provider: provider, email: email)
        default:
            return .queued
        }
    }

    private func executeUnsubscribe(_ item: PendingNotificationAction, account: [String: Any], provider: String, email: String) async -> MailActionOutcome {
        var listUnsubscribe = item.listUnsubscribe ?? ""
        var listUnsubscribePost = item.listUnsubscribePost
        var fromAddress = item.fromAddress ?? ""
        var fromName: String? = nil

        if listUnsubscribe.isEmpty || fromAddress.isEmpty {
            if let rows = try? await Self.select(
                """
                SELECT list_unsubscribe, list_unsubscribe_post, from_address, from_name FROM messages
                WHERE account_id = $1 AND thread_id = $2 AND list_unsubscribe IS NOT NULL
                ORDER BY date DESC LIMIT 1
                """,
                [item.accountId, item.threadId]
            ), let row = rows.first {
                if listUnsubscribe.isEmpty { listUnsubscribe = row["list_unsubscribe"] as? String ?? "" }
                if listUnsubscribePost == nil { listUnsubscribePost = row["list_unsubscribe_post"] as? String }
                if fromAddress.isEmpty { fromAddress = row["from_address"] as? String ?? "" }
                fromName = row["from_name"] as? String
            }
        }

        let target = NotificationActionRules.parseUnsubscribe(listUnsubscribe: listUnsubscribe, listUnsubscribePost: listUnsubscribePost)
        guard target.hasActionableTarget else { return .failed }

        var transientFailure = false
        if target.canRunOneClickPost, let rawUrl = target.httpUrl, let url = URL(string: rawUrl) {
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = 10
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            request.httpBody = Data("List-Unsubscribe=One-Click".utf8)
            do {
                let (_, response) = try await URLSession.shared.data(for: request)
                if let http = response as? HTTPURLResponse {
                    if (200..<300).contains(http.statusCode) {
                        await recordUnsubscribeSuccess(item: item, fromAddress: fromAddress, fromName: fromName, method: "http_post", url: rawUrl)
                        await bestEffortArchiveAfterUnsubscribe(item, account: account, provider: provider, email: email)
                        return .success
                    }
                    if http.statusCode == 429 || http.statusCode == 408 || (500..<600).contains(http.statusCode) {
                        transientFailure = true
                    }
                }
            } catch {
                transientFailure = true
            }
        }

        if let mailtoRaw = target.mailtoAddress, let mailto = NotificationActionRules.parseMailtoUnsubscribe(mailtoRaw) {
            if provider == "gmail_api" {
                do {
                    let domain = email.split(separator: "@").last.map(String.init) ?? "suitemail.local"
                    let sendTarget = NotificationActionRules.ReplyTarget(recipient: mailto.to, subject: mailto.subject, inReplyTo: nil, references: nil)
                    let mime = NotificationActionRules.replyMIME(
                        from: email, target: sendTarget, text: "unsubscribe", signatureHTML: nil, messageIdDomain: domain
                    )
                    let sent = try await gmail(email, "/messages/send", method: "POST", json: ["raw": NotificationActionRules.base64URL(mime)])
                    if (200..<300).contains(sent.status) {
                        await recordUnsubscribeSuccess(item: item, fromAddress: fromAddress, fromName: fromName, method: "mailto", url: mailtoRaw)
                        await bestEffortArchiveAfterUnsubscribe(item, account: account, provider: provider, email: email)
                        return .success
                    }
                    return .failed
                } catch {
                    return NotificationActionRules.outcome(forError: error, isSend: true)
                }
            }
            return .queued
        }

        if target.httpUrl != nil {
            return .queued
        }
        return transientFailure ? .queued : .failed
    }

    private func recordUnsubscribeSuccess(item: PendingNotificationAction, fromAddress: String, fromName: String?, method: String, url: String) async {
        let normalized = fromAddress.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return }
        let now = Int64(Date().timeIntervalSince1970)
        let params: [Any] = [
            UUID().uuidString,
            item.accountId,
            item.threadId,
            normalized,
            fromName ?? NSNull(),
            method,
            url,
            "unsubscribed",
            now,
        ]
        let query = """
            INSERT INTO unsubscribe_actions (id, account_id, thread_id, from_address, from_name, method, unsubscribe_url, status, unsubscribed_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT(account_id, from_address) DO UPDATE SET
              status = $8, unsubscribed_at = $9, method = $6, thread_id = $3
            """
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            MailCore.database.async {
                _ = try? MailCore.call("db_execute", ["query": query, "params": params])
                continuation.resume()
            }
        }
    }

    private func bestEffortArchiveAfterUnsubscribe(_ item: PendingNotificationAction, account: [String: Any], provider: String, email: String) async {
        var archiveItem = item
        archiveItem.action = .archive
        switch provider {
        case "gmail_api":
            _ = await executeGmail(archiveItem, email: email)
        case "imap":
            _ = await executeImap(archiveItem, account: account, email: email)
        case "msgraph", "ews":
            _ = await executeMicrosoft(archiveItem, account: account, provider: provider, email: email)
        default:
            break
        }
    }

    private func executeGmail(_ item: PendingNotificationAction, email: String) async -> MailActionOutcome {
        do {
            if let labels = NotificationActionRules.labelsToRemove(item.action) {
                let result = try await gmail(email, threadPath(item.threadId) + "/modify", method: "POST", json: ["removeLabelIds": labels])
                let outcome = NotificationActionRules.outcome(forStatus: result.status, isSend: false)
                if outcome == .success {
                    await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: item.action)
                }
                return outcome
            }
            guard let text = item.replyText, !text.isEmpty else { return .failed }
            let thread = try await gmail(email, threadPath(item.threadId), method: "GET", query: [
                URLQueryItem(name: "format", value: "metadata"),
            ] + ["Message-ID", "References", "Subject", "From", "Reply-To"].map { URLQueryItem(name: "metadataHeaders", value: $0) })
            guard thread.status == 200 else { return NotificationActionRules.outcome(forStatus: thread.status, isSend: false) }
            guard let json = try JSONSerialization.jsonObject(with: thread.data) as? [String: Any],
                  let target = NotificationActionRules.replyTarget(thread: json, accountEmail: email,
                                                                   fallbackFrom: item.fromAddress, fallbackSubject: item.subject) else { return .failed }
            let signature = try? await Self.select("SELECT body_html FROM signatures WHERE account_id = $1 AND is_default = 1 LIMIT 1", [item.accountId])
            let mime = NotificationActionRules.replyMIME(
                from: email, target: target, text: text,
                signatureHTML: signature?.first?["body_html"] as? String,
                messageIdDomain: email.split(separator: "@").last.map(String.init) ?? "suitemail.local")
            if Task.isCancelled || BackgroundMail.shared.isForeground { return .queued }
            do {
                let sent = try await gmail(email, "/messages/send", method: "POST",
                                           json: ["raw": NotificationActionRules.base64URL(mime), "threadId": item.threadId])
                let outcome = NotificationActionRules.outcome(forStatus: sent.status, isSend: true)
                if outcome == .success {
                    _ = try? await gmail(email, threadPath(item.threadId) + "/modify", method: "POST", json: ["removeLabelIds": ["UNREAD"]])
                    await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: .markRead)
                }
                return outcome
            } catch {
                return NotificationActionRules.outcome(forError: error, isSend: true)
            }
        } catch {
            return NotificationActionRules.outcome(forError: error, isSend: false)
        }
    }

    private func buildImapOrSmtpConfig(_ account: [String: Any], email: String, smtp: Bool) async throws -> [String: Any]? {
        guard let host = account[smtp ? "smtp_host" : "imap_host"] as? String, !host.isEmpty else { return nil }
        let rawSecurity = (account[smtp ? "smtp_security" : "imap_security"] as? String ?? "tls").lowercased()
        let security = rawSecurity == "ssl" ? "tls" : (["tls", "starttls", "none"].contains(rawSecurity) ? rawSecurity : "tls")
        let oauth = (account["auth_method"] as? String) == "oauth2"
        let password = oauth
            ? try await BackgroundMail.providerToken(account, id: account["id"] as? String ?? "")
            : try BackgroundMail.credential(account["imap_password"] as? String)
        let username = (account["imap_username"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? email
        let defaultPort = smtp ? 465 : 993
        let port = (account[smtp ? "smtp_port" : "imap_port"] as? NSNumber)?.intValue ?? defaultPort
        return [
            "host": host,
            "port": port,
            "security": security,
            "username": username,
            "password": password,
            "auth_method": oauth ? "oauth2" : "password",
            "accept_invalid_certs": ((account["accept_invalid_certs"] as? NSNumber)?.intValue ?? 0) != 0,
        ]
    }

    private func executeImap(_ item: PendingNotificationAction, account: [String: Any], email: String) async -> MailActionOutcome {
        do {
            switch item.action {
            case .markRead:
                guard let config = try await buildImapOrSmtpConfig(account, email: email, smtp: false) else { return .failed }
                let byFolder = await resolveImapMessageRefs(accountId: item.accountId, threadId: item.threadId, messageId: item.messageId)
                guard !byFolder.isEmpty else { return .queued }
                for (folder, uids) in byFolder {
                    _ = try await BackgroundMail.coreCall("imap_set_flags", [
                        "config": config, "folder": folder, "uids": uids, "flags": ["Seen"], "add": true,
                    ])
                }
                await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: .markRead)
                return .success

            case .archive:
                guard let config = try await buildImapOrSmtpConfig(account, email: email, smtp: false) else { return .failed }
                let labels = await resolveArchivedLabels(accountId: item.accountId, threadId: item.threadId)
                try await pushImapSidecarLabels(config: config, email: email, threadId: item.threadId, labels: labels)
                await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: .archive, addArchiveLabel: true)
                return .success

            case .reply:
                guard let text = item.replyText, !text.isEmpty,
                      let smtpConfig = try await buildImapOrSmtpConfig(account, email: email, smtp: true),
                      let target = await resolveLocalReplyTarget(item) else { return .failed }
                let raw = await buildReplyBase64URL(accountId: item.accountId, email: email, target: target, text: text)
                if Task.isCancelled || BackgroundMail.shared.isForeground { return .queued }
                _ = try await BackgroundMail.coreCall("smtp_send_email", ["config": smtpConfig, "raw_email": raw])
                if let imapConfig = try? await buildImapOrSmtpConfig(account, email: email, smtp: false) {
                    let byFolder = await resolveImapMessageRefs(accountId: item.accountId, threadId: item.threadId, messageId: item.messageId)
                    for (folder, uids) in byFolder {
                        _ = try? await BackgroundMail.coreCall("imap_set_flags", [
                            "config": imapConfig, "folder": folder, "uids": uids, "flags": ["Seen"], "add": true,
                        ])
                    }
                }
                await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: .markRead)
                return .success

            case .unsubscribe:
                return .queued
            }
        } catch {
            return classifyCoreError(error, isSend: item.action == .reply)
        }
    }

    private func executeMicrosoft(_ item: PendingNotificationAction, account: [String: Any], provider: String, email: String) async -> MailActionOutcome {
        let isEws = provider == "ews"
        do {
            let token = try await BackgroundMail.providerToken(account, id: item.accountId)
            switch item.action {
            case .markRead, .archive:
                var ids = await resolveDbMessageIds(accountId: item.accountId, threadId: item.threadId)
                if let mid = item.messageId, !mid.isEmpty, !ids.contains(mid) { ids.append(mid) }
                guard !ids.isEmpty else { return .queued }
                let cmd: String
                if item.action == .markRead {
                    cmd = isEws ? "ews_update_flags" : "msgraph_update_flags"
                } else {
                    cmd = isEws ? "ews_move_message" : "msgraph_move_message"
                }
                for mid in ids {
                    var args: [String: Any] = ["token": token, "messageId": mid]
                    if isEws { args["anchor"] = email }
                    if item.action == .markRead { args["isRead"] = true } else { args["destination"] = "archive" }
                    _ = try await BackgroundMail.coreCall(cmd, args)
                }
                await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: item.action)
                return .success

            case .reply:
                guard let text = item.replyText, !text.isEmpty,
                      let target = await resolveLocalReplyTarget(item) else { return .failed }
                let raw = await buildReplyBase64URL(accountId: item.accountId, email: email, target: target, text: text)
                if Task.isCancelled || BackgroundMail.shared.isForeground { return .queued }
                var sendArgs: [String: Any] = ["token": token, "rawBase64Url": raw]
                if isEws { sendArgs["anchor"] = email }
                _ = try await BackgroundMail.coreCall(isEws ? "ews_send_mime" : "msgraph_send_mime", sendArgs)
                var ids = await resolveDbMessageIds(accountId: item.accountId, threadId: item.threadId)
                if let mid = item.messageId, !mid.isEmpty, !ids.contains(mid) { ids.append(mid) }
                let flagCmd = isEws ? "ews_update_flags" : "msgraph_update_flags"
                for mid in ids {
                    var flagArgs: [String: Any] = ["token": token, "messageId": mid, "isRead": true]
                    if isEws { flagArgs["anchor"] = email }
                    _ = try? await BackgroundMail.coreCall(flagCmd, flagArgs)
                }
                await applyLocalDbSuccess(accountId: item.accountId, threadId: item.threadId, action: .markRead)
                return .success

            case .unsubscribe:
                return .queued
            }
        } catch {
            return classifyCoreError(error, isSend: item.action == .reply)
        }
    }

    private func resolveDbMessageIds(accountId: String, threadId: String) async -> [String] {
        guard let rows = try? await Self.select(
            "SELECT id FROM messages WHERE account_id = $1 AND thread_id = $2", [accountId, threadId]
        ) else { return [] }
        return rows.compactMap { ($0["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } }
    }

    private func resolveImapMessageRefs(accountId: String, threadId: String, messageId: String?) async -> [String: [Int]] {
        var candidates = await resolveDbMessageIds(accountId: accountId, threadId: threadId)
        if let messageId, !messageId.isEmpty { candidates.append(messageId) }
        candidates.append(threadId)
        var grouped: [String: [Int]] = [:]
        var seen = Set<String>()
        for candidate in candidates {
            guard let ref = NotificationActionRules.parseImapMessageRef(candidate, accountId: accountId) else { continue }
            let key = "\(ref.folder):\(ref.uid)"
            guard seen.insert(key).inserted else { continue }
            grouped[ref.folder, default: []].append(ref.uid)
        }
        return grouped
    }

    private func resolveArchivedLabels(accountId: String, threadId: String) async -> [String] {
        var labels: [String] = []
        if let rows = try? await Self.select(
            "SELECT label_id FROM thread_labels WHERE account_id = $1 AND thread_id = $2", [accountId, threadId]
        ) {
            for row in rows {
                if let label = row["label_id"] as? String, !label.isEmpty, label != "INBOX", !labels.contains(label) {
                    labels.append(label)
                }
            }
        }
        if !labels.contains("archive") { labels.append("archive") }
        return labels
    }

    private func pushImapSidecarLabels(config: [String: Any], email: String, threadId: String, labels: [String]) async throws {
        let folders = try await BackgroundMail.coreCall("imap_list_folders", ["config": config]) as? [[String: Any]] ?? []
        var sidecarFolder: String?
        var hasProtonFolders = false
        var hasProtonLabels = false
        var delimiter = "/"
        for (idx, folder) in folders.enumerated() {
            let rawPath = folder["raw_path"] as? String ?? ""
            let path = folder["path"] as? String ?? ""
            let name = folder["name"] as? String ?? ""
            if idx == 0, let d = folder["delimiter"] as? String, !d.isEmpty { delimiter = d }
            if rawPath == "Folders" { hasProtonFolders = true }
            if rawPath == "Labels" { hasProtonLabels = true }
            if NotificationActionRules.isSidecarFolder(path) || NotificationActionRules.isSidecarFolder(name) {
                sidecarFolder = rawPath.isEmpty ? path : rawPath
                break
            }
        }
        let target = sidecarFolder ?? ((hasProtonFolders && hasProtonLabels) ? "Folders\(delimiter).metadata" : ".metadata")
        if sidecarFolder == nil {
            _ = try? await BackgroundMail.coreCall("imap_create_folder", ["config": config, "folder": target])
        }
        let sidecarMime = NotificationActionRules.buildSidecarEmail(from: email, conversationId: threadId, personalLabels: labels)
        _ = try await BackgroundMail.coreCall("imap_append_message", [
            "config": config,
            "folder": target,
            "flags": "(\\Seen)",
            "raw_message": NotificationActionRules.base64URL(sidecarMime),
        ])
    }

    private func resolveLocalReplyTarget(_ item: PendingNotificationAction) async -> NotificationActionRules.ReplyTarget? {
        let rows = try? await Self.select(
            "SELECT reply_to, from_address, subject, message_id_header, references_header FROM messages WHERE account_id = $1 AND thread_id = $2 ORDER BY date DESC LIMIT 1",
            [item.accountId, item.threadId]
        )
        return NotificationActionRules.replyTarget(
            lastMessage: rows?.first, fallbackFrom: item.fromAddress, fallbackSubject: item.subject
        )
    }

    private func buildReplyBase64URL(accountId: String, email: String, target: NotificationActionRules.ReplyTarget, text: String) async -> String {
        let signature = try? await Self.select("SELECT body_html FROM signatures WHERE account_id = $1 AND is_default = 1 LIMIT 1", [accountId])
        let mime = NotificationActionRules.replyMIME(
            from: email, target: target, text: text,
            signatureHTML: signature?.first?["body_html"] as? String,
            messageIdDomain: email.split(separator: "@").last.map(String.init) ?? "suitemail.local"
        )
        return NotificationActionRules.base64URL(mime)
    }

    private func applyLocalDbSuccess(accountId: String, threadId: String, action: MailNotificationAction, addArchiveLabel: Bool = false) async {
        guard !BackgroundMail.shared.isForeground else {
            AppLog.write(level: "warn", category: "bg_fg_guard", message: "NotificationActions skipped local DB write for \(action.rawValue) in foreground")
            return
        }
        do {
            switch action {
            case .markRead:
                _ = try await BackgroundMail.committed([
                    ("UPDATE threads SET is_read = 1 WHERE account_id = $1 AND id = $2", [accountId, threadId]),
                    ("UPDATE messages SET is_read = 1 WHERE account_id = $1 AND thread_id = $2", [accountId, threadId]),
                ])
            case .archive:
                var statements: [(String, [Any])] = [
                    ("DELETE FROM thread_labels WHERE account_id = $1 AND thread_id = $2 AND label_id = 'INBOX'", [accountId, threadId]),
                ]
                if addArchiveLabel {
                    statements.append((
                        "INSERT OR IGNORE INTO thread_labels (account_id, thread_id, label_id) VALUES ($1, $2, 'archive')",
                        [accountId, threadId]
                    ))
                }
                _ = try await BackgroundMail.committed(statements)
            case .reply, .unsubscribe:
                break
            }
        } catch {
            AppLog.write(level: "warn", category: "notifications", message: "Local DB update after background \(action.rawValue) failed: \(error.localizedDescription)")
        }
    }

    private func classifyCoreError(_ error: Error, isSend: Bool) -> MailActionOutcome {
        if isSend { return .failed }
        let msg = error.localizedDescription.lowercased()
        if msg.contains("reconnected") || msg.contains("401") || msg.contains("403")
            || msg.contains("unauthorized") || msg.contains("auth") || msg.contains("login")
            || msg.contains("unavailable on ios") {
            return .failed
        }
        return .queued
    }

    // MARK: Debug

    #if DEBUG
    /// Debug builds only. `-SuiteMailDebugOpenNotification "<accountId>|<threadId>|<subject>|<from>"` delivers a tap on a
    /// mail notification through the same retained event as a real tap. Neither simctl nor a
    /// Mac can tap a banner from a script. Use a thread id the app hasn't synced to see the loading state.
    func debugOpenNotificationIfRequested() {
        guard let spec = UserDefaults.standard.string(forKey: "SuiteMailDebugOpenNotification") else { return }
        let parts = spec.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 2, !parts[0].isEmpty, !parts[1].isEmpty else {
            AppLog.write(level: "warn", category: "notifications", message: "SuiteMail debug: -SuiteMailDebugOpenNotification needs accountId|threadId[|subject[|from]]")
            return
        }
        var extra = ["accountId": parts[0], "threadId": parts[1]]
        if parts.count > 2, !parts[2].isEmpty { extra["subject"] = parts[2] }
        if parts.count > 3, !parts[3].isEmpty { extra["fromAddress"] = parts[3] }
        AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail debug: simulating a tap on a notification for thread=%@ account=%@", parts[1], parts[0]))
        openMail(extra)
    }

    /// Debug builds only. simctl cannot tap notification buttons, so
    /// `-SuiteMailDebugNotificationAction archive,mark_read,reply` waits for a delivered NEW_MAIL notification and
    /// feeds it through the same `process` path a real tap uses (`-SuiteMailDebugNotificationReply "text"` is the
    /// reply text). It works in the foreground (JS handler) and in the background (native handler).
    func debugSimulateIfRequested() {
        guard let list = UserDefaults.standard.string(forKey: "SuiteMailDebugNotificationAction") else { return }
        let actions = list.split(separator: ",").compactMap { MailNotificationAction(rawValue: String($0)) }
        let reply = UserDefaults.standard.string(forKey: "SuiteMailDebugNotificationReply") ?? "Sounds good, thanks!"
        let minimumBackgroundSeconds = UserDefaults.standard.integer(forKey: "SuiteMailDebugNotificationAfterBackground")
        Task { @MainActor in
            final class Assertion { var id = UIBackgroundTaskIdentifier.invalid }
            let assertion = Assertion()
            assertion.id = UIApplication.shared.beginBackgroundTask { UIApplication.shared.endBackgroundTask(assertion.id) }
            var backgroundSince: Date?
            for _ in 0..<120 {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                if BackgroundMail.shared.isForeground { backgroundSince = nil } else if backgroundSince == nil { backgroundSince = Date() }
                if minimumBackgroundSeconds > 0, Date().timeIntervalSince(backgroundSince ?? Date()) < Double(minimumBackgroundSeconds) { continue }
                let delivered = await UNUserNotificationCenter.current().deliveredNotifications()
                guard let notification = delivered.first(where: {
                    $0.request.content.categoryIdentifier == NotificationActionRules.categoryIdentifier
                        && $0.request.content.userInfo["suitemail_feedback"] == nil
                }) else { continue }
                AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail debug: simulating notification actions %@ on %@", list, notification.request.identifier))
                for action in actions {
                    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                        self.process(action, userText: action == .reply ? reply : nil, notification: notification) {
                            continuation.resume()
                        }
                    }
                }
                break
            }
            UIApplication.shared.endBackgroundTask(assertion.id)
        }
    }
    #endif
}
