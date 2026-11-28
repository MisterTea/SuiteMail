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
    private weak var capBridge: CAPBridgeProtocol?
    private var router: NotificationRouter?
    private var deferred: [UNNotificationResponse] = []
    private let store = PendingActionStore.shared

    // MARK: Setup

    nonisolated static func registerCategories() {
        let archive = UNNotificationAction(identifier: MailNotificationAction.archive.rawValue, title: "Archive",
                                           options: [], icon: UNNotificationActionIcon(systemImageName: "archivebox"))
        let markRead = UNNotificationAction(identifier: MailNotificationAction.markRead.rawValue, title: "Mark as Read",
                                            options: [], icon: UNNotificationActionIcon(systemImageName: "envelope.open"))
        let reply = UNTextInputNotificationAction(identifier: MailNotificationAction.reply.rawValue, title: "Reply",
                                                  options: [], icon: UNNotificationActionIcon(systemImageName: "arrowshape.turn.up.left"),
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Write a reply…")
        let category = UNNotificationCategory(identifier: NotificationActionRules.categoryIdentifier,
                                              actions: [reply, archive, markRead], intentIdentifiers: [],
                                              options: [.hiddenPreviewsShowTitle])
        UNUserNotificationCenter.current().setNotificationCategories([category])
    }

    /// Called at launch, before the web view exists, so background action launches are never dropped.
    func installDelegate() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// Once Capacitor's bridge exists it owns the plugin side of taps; everything that isn't one of our actions
    /// is forwarded to its router.
    func attach(bridge: CAPBridgeProtocol?, plugin: SuiteMailPlugin) {
        self.plugin = plugin
        capBridge = bridge
        router = bridge?.notificationRouter
        UNUserNotificationCenter.current().delegate = self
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
            if notification.value.request.content.userInfo["suitemail_feedback"] != nil {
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
        let content = response.notification.request.content
        guard let action = MailNotificationAction(rawValue: response.actionIdentifier),
              content.categoryIdentifier == NotificationActionRules.categoryIdentifier else {
            if let router {
                router.userNotificationCenter(UNUserNotificationCenter.current(), didReceive: response, withCompletionHandler: done)
            } else {
                // Taps that cold-launch the app arrive before the bridge exists; replay them once it does.
                deferred.append(response)
                done()
            }
            return
        }
        process(action, userText: (response as? UNTextInputNotificationResponse)?.userText,
                notification: response.notification, done: done)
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
            fromAddress: context.fromAddress, subject: context.subject,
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
            let deadline = Task {
                try? await Task.sleep(nanoseconds: UInt64(NotificationActionRules.nativeDeadline * 1_000_000_000))
                box.worker?.cancel()
            }
            let outcome = await self.execute(item)
            deadline.cancel()
            let cleanup = await self.complete(item, outcome, viaJS: false)
            done()
            await cleanup?()
            if box.assertion != .invalid { UIApplication.shared.endBackgroundTask(box.assertion) }
        }
    }

    /// Background refresh: retry Gmail actions that were queued while offline.
    func retryPending() async {
        for item in store.claim(for: 60) {
            if Task.isCancelled { store.release(item.id); continue }
            let outcome = await execute(item)
            if outcome == .queued { store.release(item.id); continue }
            _ = await complete(item, outcome, viaJS: false)
        }
    }

    // MARK: JS bridge

    static func jsPayload(_ item: PendingNotificationAction) -> [String: Any] {
        var context: [String: Any] = ["accountId": item.accountId, "threadId": item.threadId]
        if let from = item.fromAddress { context["fromAddress"] = from }
        if let subject = item.subject { context["subject"] = subject }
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
        var info: [String: Any] = ["suitemail_feedback": outcome.rawValue, "cap_extra": extra]
        for (key, value) in extra { info[key] = value }
        content.userInfo = info
        if keepActions { content.categoryIdentifier = NotificationActionRules.categoryIdentifier }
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

    /// Runs the action against Gmail. `.queued` means nothing happened yet and it is safe to try again later;
    /// a reply that might have been sent is never reported as queued.
    func execute(_ item: PendingNotificationAction) async -> MailActionOutcome {
        let email: String
        do {
            let rows = try await Self.select("SELECT email, provider FROM accounts WHERE id = $1 AND is_active = 1 LIMIT 1", [item.accountId])
            guard let row = rows.first, let found = row["email"] as? String, let provider = row["provider"] as? String else { return .failed }
            // IMAP accounts are executed by the app's own offline queue the next time it opens.
            guard provider == "gmail_api" else { return .queued }
            email = found
        } catch { return .queued }

        do {
            if let labels = NotificationActionRules.labelsToRemove(item.action) {
                let result = try await gmail(email, threadPath(item.threadId) + "/modify", method: "POST", json: ["removeLabelIds": labels])
                return NotificationActionRules.outcome(forStatus: result.status, isSend: false)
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
            try Task.checkCancellation()
            do {
                let sent = try await gmail(email, "/messages/send", method: "POST",
                                           json: ["raw": NotificationActionRules.base64URL(mime), "threadId": item.threadId])
                let outcome = NotificationActionRules.outcome(forStatus: sent.status, isSend: true)
                if outcome == .success {
                    _ = try? await gmail(email, threadPath(item.threadId) + "/modify", method: "POST", json: ["removeLabelIds": ["UNREAD"]])
                }
                return outcome
            } catch {
                return NotificationActionRules.outcome(forError: error, isSend: true)
            }
        } catch {
            return NotificationActionRules.outcome(forError: error, isSend: false)
        }
    }

    // MARK: Debug

    #if DEBUG
    /// Debug builds only. `-SuiteMailDebugOpenNotification "<accountId>|<threadId>|<subject>|<from>"` delivers a tap on a
    /// mail notification to the web layer exactly like Capacitor's LocalNotifications plugin does for a real tap
    /// (`localNotificationActionPerformed`, retained until JS listens, so it covers a cold launch). Neither simctl nor a
    /// Mac can tap a banner from a script. Use a thread id the app hasn't synced to see the loading state.
    func debugOpenNotificationIfRequested() {
        guard let spec = UserDefaults.standard.string(forKey: "SuiteMailDebugOpenNotification") else { return }
        let parts = spec.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 2, !parts[0].isEmpty, !parts[1].isEmpty else {
            AppLog.write(level: "warn", category: "notifications", message: "SuiteMail debug: -SuiteMailDebugOpenNotification needs accountId|threadId[|subject[|from]]")
            return
        }
        var extra: JSObject = ["accountId": parts[0], "threadId": parts[1]]
        if parts.count > 2, !parts[2].isEmpty { extra["subject"] = parts[2] }
        if parts.count > 3, !parts[3].isEmpty { extra["fromAddress"] = parts[3] }
        let notification: JSObject = ["id": 1, "title": parts.count > 3 ? parts[3] : "", "body": parts.count > 2 ? parts[2] : "", "extra": extra]
        let data: JSObject = ["actionId": "tap", "notification": notification]
        guard let target = capBridge?.plugin(withName: "LocalNotifications") as? CAPPlugin else {
            AppLog.write(level: "warn", category: "notifications", message: "SuiteMail debug: LocalNotifications plugin not available")
            return
        }
        AppLog.write(level: "info", category: "notifications", message: String(format: "SuiteMail debug: simulating a tap on a notification for thread=%@ account=%@", parts[1], parts[0]))
        target.notifyListeners("localNotificationActionPerformed", data: data, retainUntilConsumed: true)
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
