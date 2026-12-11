import Capacitor
import Foundation
import FoundationModels
import OSLog
import QuickLook
import Security
import SuiteMailCore
import UIKit
import UserNotifications
import WebKit
#if DEBUG
import Network
#endif

final class SuiteMailViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        let plugin = SuiteMailPlugin()
        bridge?.registerPluginInstance(plugin)
        NotificationActions.shared.attach(bridge: bridge, plugin: plugin)
        #if DEBUG
        DebugStoryboardDriver.shared.startIfRequested(webView: webView)
        #endif
    }
}

struct MailError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum MailStorage {
    static func directory(_ name: String) throws -> URL {
        var url = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                             appropriateFor: nil, create: true).appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        return url
    }

    static func keychain(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.suitemail.app", kSecAttrAccount as String: account]
    }

    static func read(_ account: String) throws -> Data? {
        var query = keychain(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw MailError("Could not read SuiteMail Keychain item.") }
        return data
    }

    static func write(_ data: Data, for account: String) throws {
        let query = keychain(account)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecSuccess { return }
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard status == errSecItemNotFound, SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
            throw MailError("Could not save SuiteMail Keychain item.")
        }
    }

    static func remove(_ account: String) throws {
        let status = SecItemDelete(keychain(account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw MailError("Could not remove SuiteMail Keychain item.") }
    }
}

/// App log: os_log under subsystem com.suitemail.app (read with `log stream`, see docs/ios.md) plus a rotating
/// file at Library/Logs/suitemail.log (5 MB, current + 2 old). Callers must not pass tokens or message bodies.
enum AppLog {
    static let subsystem = "com.suitemail.app"
    private static let queue = DispatchQueue(label: "com.suitemail.app.log")
    private static let maxBytes: UInt64 = 5 * 1024 * 1024
    private static let keep = 3
    private static var loggers: [String: Logger] = [:]
    private static var handle: FileHandle?
    private static var size: UInt64 = 0
    private static let stamp: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    static var fileURL: URL? {
        try? FileManager.default.url(for: .libraryDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Logs", isDirectory: true).appendingPathComponent("suitemail.log")
    }

    static func write(level: String, category: String, message: String) {
        let category = String(category.prefix(32))
        let message = message.count > 4000 ? String(message.prefix(4000)) + "…" : message
        let date = Date()
        queue.async {
            let logger = loggers[category] ?? Logger(subsystem: subsystem, category: category)
            loggers[category] = logger
            switch level {
            case "error": logger.error("\(message, privacy: .public)")
            case "warn": logger.warning("\(message, privacy: .public)")
            case "debug": logger.debug("\(message, privacy: .public)")
            default: logger.notice("\(message, privacy: .public)")
            }
            append("\(stamp.string(from: date)) \(level.uppercased()) [\(category)] \(message)\n")
        }
    }

    private static func append(_ line: String) {
        guard let url = fileURL, let data = line.data(using: .utf8) else { return }
        if handle == nil {
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
            handle = try? FileHandle(forWritingTo: url)
            size = (try? handle?.seekToEnd()) ?? 0
        }
        if size + UInt64(data.count) > maxBytes {
            try? handle?.close()
            handle = nil
            let manager = FileManager.default
            for index in stride(from: keep - 1, through: 1, by: -1) {
                let older = url.appendingPathExtension("\(index)")
                let newer = index == 1 ? url : url.appendingPathExtension("\(index - 1)")
                try? manager.removeItem(at: older)
                try? manager.moveItem(at: newer, to: older)
            }
            manager.createFile(atPath: url.path, contents: nil)
            handle = try? FileHandle(forWritingTo: url)
            size = 0
        }
        try? handle?.write(contentsOf: data)
        size += UInt64(data.count)
    }
}

enum MailCore {
    // Accessed exclusively from this queue.
    static let database = DispatchQueue(label: "com.suitemail.app.database")
    static let keychain = DispatchQueue(label: "com.suitemail.app.keychain")
    private static var initialized = false

    static func call(_ command: String, _ args: [String: Any]) throws -> Any {
        if command.hasPrefix("db_"), !initialized {
            let path = try MailStorage.directory("Mail").appendingPathComponent("suitemail.db").path
            _ = try invoke("db_init", ["path": path])
            initialized = true
        }
        var forwarded = args
        if (command.hasPrefix("imap_") || command.hasPrefix("smtp_")),
           var config = forwarded["config"] as? [String: Any],
           ProtonBridge.isEmbeddedHost(config["host"] as? String) {
            try ProtonBridge.configure(&config, smtp: command.hasPrefix("smtp_"))
            forwarded["config"] = config
        }
        return try invoke(command, forwarded)
    }

    private static func invoke(_ command: String, _ args: [String: Any]) throws -> Any {
        let bytes = try JSONSerialization.data(withJSONObject: args)
        let json = String(decoding: bytes, as: UTF8.self)
        let result = command.withCString { command in json.withCString { suitemail_ios_call(command, $0) } }
        guard let result else { throw MailError("No response from the mail backend.") }
        defer { suitemail_ios_free(result) }
        let data = Data(String(cString: result).utf8)
        guard let envelope = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw MailError("Invalid response from the mail backend.")
        }
        if let error = envelope["error"] as? String { throw MailError(error) }
        return envelope["value"] ?? NSNull()
    }
}

@objc(SuiteMailPlugin)
final class SuiteMailPlugin: CAPPlugin, CAPBridgedPlugin, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    let identifier = "SuiteMailPlugin"
    let jsName = "SuiteMailIOS"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "invoke", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "openUrl", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "attachment", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "authorizeGoogle", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "authorizePushIdentity", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "pushToken", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "googleToken", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "googleRequest", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "backgroundMail", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "getPendingNotificationActions", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "acknowledgeNotificationAction", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "clearThreadNotifications", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "clearAccountNotifications", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "log", returnType: CAPPluginReturnPromise)!,
    ]

    /// JS console output (already redacted in src/platform/iosLog.ts), batched to keep bridge traffic low.
    @objc func log(_ call: CAPPluginCall) {
        for case let entry as [String: Any] in call.getArray("entries") ?? [] {
            AppLog.write(level: entry["level"] as? String ?? "info", category: entry["category"] as? String ?? "app",
                         message: entry["message"] as? String ?? "")
        }
        call.resolve()
    }

    @objc func invoke(_ call: CAPPluginCall) {
        guard let command = call.getString("command") else { call.reject("Missing command."); return }
        guard command != "db_init" else { call.reject("Database initialization is managed by SuiteMail."); return }
        let args = call.getObject("args") ?? [:]
        if command == "apple_model_status" || command == "apple_model_generate" {
            handleAppleModel(command, args: args, call: call)
            return
        }
        if command == "get_startup_telemetry" {
            call.resolve(["value": IOSCrashReporter.shared.isEnabled])
            return
        }
        if command == "set_startup_telemetry" {
            guard let enabled = args["enabled"] as? Bool else {
                call.reject("Expected a telemetry consent boolean.")
                return
            }
            call.resolve(["value": IOSCrashReporter.shared.setEnabled(enabled)])
            return
        }
        if command == "record_breadcrumb" {
            let category = args["category"] as? String ?? "event"
            let detail = args["detail"] as? String ?? ""
            IOSCrashReporter.shared.recordBreadcrumb(category: category, detail: detail)
            call.resolve(["value": true])
            return
        }
        if command == "report_js_error" {
            let summary = args["summary"] as? String ?? ""
            let stack = args["stack"] as? String ?? ""
            IOSCrashReporter.shared.recordJsError(summary: summary, stack: stack)
            call.resolve(["value": true])
            return
        }
        if command == "is_debug_build" {
            call.resolve(["value": IOSCrashReporter.isDebugBuild])
            return
        }
        if command == "trigger_test_crash" {
            do {
                try IOSCrashReporter.shared.triggerTestCrash()
                call.resolve(["value": true])
            } catch {
                call.reject(error.localizedDescription)
            }
            return
        }
        if command == "proton_available" {
            call.resolve(["value": ProtonBridge.isAvailable])
            return
        }
        if command == "proton_login" || command == "proton_remove" || command == "proton_status" || command == "proton_repair" {
            let subcommand = String(command.dropFirst("proton_".count))
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let value = try ProtonBridge.invoke(subcommand, args: args)
                    call.resolve(["value": value])
                } catch {
                    call.reject(error.localizedDescription)
                }
            }
            return
        }
        let queue = command.hasPrefix("db_") ? MailCore.database :
            command == "credential_key" ? MailCore.keychain : DispatchQueue.global(qos: .userInitiated)
        queue.async {
            do {
                if command == "credential_key" {
                    if let key = try MailStorage.read("credential-key") {
                        call.resolve(["value": key.base64EncodedString()])
                        return
                    }
                    var data = Data(count: 32)
                    let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
                    guard status == errSecSuccess else { throw MailError("Could not generate credential key.") }
                    try MailStorage.write(data, for: "credential-key")
                    call.resolve(["value": data.base64EncodedString()])
                    return
                }
                if let config = args["config"] as? [String: Any],
                   !ProtonBridge.isEmbeddedHost(config["host"] as? String),
                   command.hasPrefix("imap_") || command.hasPrefix("smtp_") {
                    guard let security = config["security"] as? String,
                          ["tls", "starttls"].contains(security),
                          config["accept_invalid_certs"] as? Bool != true else {
                        throw MailError("Use SSL/TLS or STARTTLS with a trusted server certificate.")
                    }
                }
                call.resolve(["value": try MailCore.call(command, args)])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    private func handleAppleModel(_ command: String, args: [String: Any], call: CAPPluginCall) {
        let readiness = AppleModelReadiness.current
        if command == "apple_model_status" {
            var status: [String: Any] = ["available": false, "readiness": readiness.rawValue, "message": readiness.message]
            #if compiler(>=6.4)
            if #available(iOS 27.0, *), readiness == .ready {
                status["available"] = true
                let name = SystemLanguageModel.default.variant.displayName
                if !name.isEmpty { status["model"] = name }
            }
            #endif
            call.resolve(["value": status])
            return
        }
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
            let model = SystemLanguageModel.default
            guard readiness == .ready else {
                call.reject(readiness.message)
                return
            }
            guard let instructions = args["systemPrompt"] as? String,
                  let prompt = args["prompt"] as? String, !prompt.isEmpty else {
                call.reject("A prompt and instructions are required.")
                return
            }

            let maxTokens = max(1, min(args["maxTokens"] as? Int ?? 1024, model.contextSize / 2))
            let responseFormat = args["responseFormat"] as? String
            Task {
                do {
                    let session = LanguageModelSession(model: model, instructions: instructions)
                    let options = GenerationOptions(samplingMode: .greedy, maximumResponseTokens: maxTokens)
                    let content: String
                    if responseFormat == "string-array" {
                        let response = try await session.respond(to: prompt, generating: [String].self, options: options)
                        let data = try JSONEncoder().encode(response.content)
                        content = String(decoding: data, as: UTF8.self)
                    } else {
                        let response = try await session.respond(to: prompt, options: options)
                        content = response.content
                    }
                    call.resolve(["value": content])
                } catch LanguageModelError.contextSizeExceeded {
                    call.reject("This request is too long for the on-device model. Try a shorter selection.")
                } catch LanguageModelError.guardrailViolation, LanguageModelError.refusal {
                    call.reject("Apple Intelligence could not generate a response for this content.")
                } catch {
                    let failure = error as NSError
                    AppLog.write(level: "warn", category: "apple-model",
                                 message: "Generation failed (\(failure.domain), \(failure.code)).")
                    call.reject("Apple Intelligence could not finish this request. Try again shortly.")
                }
            }
            return
        }
        #endif
        call.reject("This Apple Intelligence feature requires iOS 27.")
    }

    private static func isExternalLink(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return ["https", "http", "mailto", "tel"].contains(scheme)
    }

    override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        // Capacitor otherwise permits links to navigate within a message's iframe.
        guard navigationAction.navigationType == .linkActivated,
              !navigationAction.sourceFrame.isMainFrame,
              let url = navigationAction.request.url,
              Self.isExternalLink(url) else { return nil }
        DispatchQueue.main.async {
            UIApplication.shared.open(url)
        }
        return true
    }

    @objc func openUrl(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), Self.isExternalLink(url) else {
            call.reject("Unsupported link."); return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url) { success in
                if success { call.resolve() } else { call.reject("Could not open link.") }
            }
        }
    }

    private var previewURL: URL?

    @objc func attachment(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            do {
                guard let controller = self.bridge?.viewController, controller.presentedViewController == nil,
                      let raw = call.getString("data"), let data = Data(base64Encoded: raw),
                      let name = call.getString("filename") else { throw MailError("Could not open attachment.") }
                let sanitized = name.components(separatedBy: CharacterSet(charactersIn: "/\\:").union(.controlCharacters)).joined(separator: "_")
                let filename = sanitized.isEmpty || sanitized == "." || sanitized == ".." ? "Attachment" : sanitized
                let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                    attributes: [.protectionKey: FileProtectionType.complete])
                let file = directory.appendingPathComponent(filename)
                do { try data.write(to: file, options: [.atomic, .completeFileProtection]) }
                catch { try? FileManager.default.removeItem(at: directory); throw error }
                if call.getBool("preview") == true {
                    self.previewURL = file
                    let preview = QLPreviewController()
                    preview.dataSource = self
                    preview.delegate = self
                    controller.present(preview, animated: true) { call.resolve() }
                } else {
                    let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                    share.popoverPresentationController?.sourceView = controller.view
                    share.popoverPresentationController?.sourceRect = CGRect(x: controller.view.bounds.midX, y: controller.view.bounds.midY, width: 1, height: 1)
                    share.completionWithItemsHandler = { _, _, _, error in
                        try? FileManager.default.removeItem(at: directory)
                        if let error { call.reject(error.localizedDescription) } else { call.resolve() }
                    }
                    controller.present(share, animated: true)
                }
            } catch { call.reject(error.localizedDescription) }
        }
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { previewURL == nil ? 0 : 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { previewURL! as NSURL }
    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        if let url = previewURL { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        previewURL = nil
    }

    @objc func authorizeGoogle(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                guard let presenter = bridge?.viewController else { throw MailError("Cannot open Google sign-in.") }
                let profile = try await GoogleMail.shared.authorize(from: presenter, expected: call.getString("email"))
                call.resolve(profile)
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func authorizePushIdentity(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                guard let presenter = bridge?.viewController, let email = call.getString("email") else {
                    throw MailError("Cannot verify the Gmail address.")
                }
                call.resolve(try await GoogleMail.shared.authorizePushIdentity(from: presenter, email: email))
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func pushToken(_ call: CAPPluginCall) {
        Task { @MainActor in
            do { call.resolve(try await GmailPush.shared.register()) }
            catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func googleToken(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                guard let email = call.getString("email") else { throw MailError("Missing Gmail address.") }
                if call.getBool("remove") == true {
                    try GoogleMail.shared.remove(email)
                    call.resolve()
                } else {
                    let token = try await GoogleMail.shared.token(email, invalid: call.getString("invalidToken"))
                    call.resolve(["accessToken": token.value, "expiresAt": token.expiration.timeIntervalSince1970])
                }
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func googleRequest(_ call: CAPPluginCall) {
        Task {
            do {
                guard let raw = call.getString("url"), let url = URL(string: raw) else { throw MailError("Missing Gmail URL.") }
                let method = call.getString("method") ?? "GET"
                if method == "GET", let account = call.getString("account"),
                   let cached = BackgroundMail.shared.take(account, request: url) {
                    call.resolve(["status": 200, "headers": [:], "body": cached.base64EncodedString()])
                    return
                }
                let response = try await GoogleMail.request(url, method: method,
                    headers: call.getObject("headers") as? [String: String] ?? [:], body: call.getString("body"))
                var headers: [String: String] = [:]
                for (key, value) in response.http.allHeaderFields { headers[String(describing: key)] = String(describing: value) }
                call.resolve(["status": response.http.statusCode, "headers": headers, "body": response.data.base64EncodedString()])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func backgroundMail(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                if call.getString("action") == "discard", let account = call.getString("account") {
                    try BackgroundMail.shared.discard(account)
                    call.resolve()
                } else if call.getString("action") == "providerPage", let account = call.getString("account"),
                          let provider = call.getString("provider"), let cursor = call.getString("cursor") {
                    let page = BackgroundMail.shared.providerPage(account: account, provider: provider, cursor: cursor)
                    call.resolve(["page": page ?? NSNull()])
                } else if call.getString("action") == "sendScheduled" {
                    // BGAppRefreshTask never runs in the foreground, so the open app asks the same sender to run.
                    let result = await BackgroundMail.shared.sendDueScheduled()
                    call.resolve(["sent": result.sent, "failed": result.failed])
                } else { call.reject("Invalid background mail request.") }
            } catch { call.reject(error.localizedDescription) }
        }
    }

    // MARK: Notification actions (Archive / Mark as read / Reply), see NotificationActions.swift

    func deliverNotificationOpen(_ context: [String: String]) {
        notifyListeners("mailNotificationOpened", data: context, retainUntilConsumed: true)
    }

    /// Foreground taps: the same `mailNotificationAction` event Android emits, handled by the shared JS handler.
    func deliver(_ action: [String: Any]) {
        notifyListeners("mailNotificationAction", data: action, retainUntilConsumed: true)
    }

    @objc func getPendingNotificationActions(_ call: CAPPluginCall) {
        Task { @MainActor in call.resolve(["actions": NotificationActions.shared.claimForJS()]) }
    }

    @objc func acknowledgeNotificationAction(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let id = call.getString("id") else { call.reject("Missing action ID."); return }
            let outcome = MailActionOutcome(rawValue: call.getString("outcome") ?? "") ?? .failed
            await NotificationActions.shared.acknowledge(id: id, outcome: outcome)
            call.resolve()
        }
    }

    @objc func clearAccountNotifications(_ call: CAPPluginCall) {
        let accountId = (call.getString("accountId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !accountId.isEmpty else {
            call.resolve()
            return
        }
        let targetThreadId = "mailbox:\(accountId)"
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let ids = delivered
                .filter { $0.request.content.threadIdentifier == targetThreadId }
                .map { $0.request.identifier }
            if !ids.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: ids)
            }
            call.resolve()
        }
    }

    @objc func clearThreadNotifications(_ call: CAPPluginCall) {
        let accountId = call.getString("accountId") ?? ""
        let threadId = call.getString("threadId") ?? ""
        let messageIds = (call.getArray("messageIds") ?? []).compactMap { $0 as? String }
        Task { @MainActor in
            await NotificationActions.shared.clearDeliveredNotifications(
                accountId: accountId,
                threadId: threadId,
                messageIds: messageIds
            )
            call.resolve()
        }
    }
}

#if DEBUG
/// Localhost-only HTTP driver enabled strictly when launched with `-SuiteMailDebugDriverPort <port>`.
/// Used by automated simulator storyboard recording to inject test fixtures and drive the WKWebView.
final class DebugStoryboardDriver: @unchecked Sendable {
    static let shared = DebugStoryboardDriver()
    private var listener: NWListener?
    private weak var webView: WKWebView?
    private let queue = DispatchQueue(label: "com.suitemail.app.debug-driver")

    func startIfRequested(webView: WKWebView?) {
        self.webView = webView
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "-SuiteMailDebugDriverPort"),
              idx + 1 < args.count,
              let portNum = UInt16(args[idx + 1]),
              let port = NWEndpoint.Port(rawValue: portNum) else { return }
        listener?.cancel()
        // Prevent the native iOS notification permission sheet from covering automated storyboard recordings.
        if let webView {
            let suppressPrompt = """
            (() => {
              const bridge = window.webkit?.messageHandlers?.bridge;
              if (!bridge || bridge.__storyboardPatched) return;
              bridge.__storyboardPatched = true;
              const orig = bridge.postMessage.bind(bridge);
              bridge.postMessage = (msg) => {
                if (msg && msg.pluginId === 'LocalNotifications' && msg.methodName === 'requestPermissions') {
                  setTimeout(() => window.Capacitor?.fromNative?.({
                    callbackId: msg.callbackId, pluginId: msg.pluginId, methodName: msg.methodName,
                    success: true, data: { display: 'granted' }
                  }), 0);
                  return;
                }
                return orig(msg);
              };
            })();
            """
            webView.configuration.userContentController.addUserScript(
                WKUserScript(source: suppressPrompt, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            )
        }
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            let l = try NWListener(using: params, on: port)
            l.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
            l.start(queue: queue)
            listener = l
            AppLog.write(level: "info", category: "app", message: "DebugStoryboardDriver listening on 127.0.0.1:\(portNum)")
        } catch {
            AppLog.write(level: "error", category: "app", message: "DebugStoryboardDriver failed to bind: \(error.localizedDescription)")
        }
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        receiveHTTP(conn: conn, buffer: Data())
    }

    private func receiveHTTP(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self else { conn.cancel(); return }
            var buf = buffer
            if let data { buf.append(data) }
            if let sep = buf.range(of: Data("\r\n\r\n".utf8)) {
                let headerStr = String(data: buf[..<sep.lowerBound], encoding: .utf8) ?? ""
                let bodyStart = sep.upperBound
                var contentLength = 0
                for line in headerStr.split(separator: "\r\n") {
                    if line.lowercased().hasPrefix("content-length:") {
                        contentLength = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
                    }
                }
                if buf.count - bodyStart >= contentLength {
                    let bodyData = buf[bodyStart..<(bodyStart + contentLength)]
                    let requestLine = headerStr.split(separator: "\r\n").first.map(String.init) ?? ""
                    let parts = requestLine.split(separator: " ")
                    let path = parts.count >= 2 ? String(parts[1]) : "/"
                    self.dispatch(path: path, body: Data(bodyData), conn: conn)
                    return
                }
            }
            if isComplete || error != nil {
                conn.cancel()
                return
            }
            self.receiveHTTP(conn: conn, buffer: buf)
        }
    }

    private func sendJSON(_ conn: NWConnection, status: Int = 200, json: Data) {
        let header = "HTTP/1.1 \(status) OK\r\nContent-Type: application/json\r\nContent-Length: \(json.count)\r\nConnection: close\r\n\r\n"
        var payload = Data(header.utf8)
        payload.append(json)
        conn.send(content: payload, completion: .contentProcessed { _ in conn.cancel() })
    }

    private func sendObj(_ conn: NWConnection, status: Int = 200, obj: [String: Any]) {
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
        sendJSON(conn, status: status, json: data)
    }

    private func dispatch(path: String, body: Data, conn: NWConnection) {
        if path == "/health" {
            sendObj(conn, obj: ["ok": true])
            return
        }
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        Task { @MainActor [weak self] in
            guard let self, let webView = self.webView else {
                self?.sendObj(conn, status: 500, obj: ["ok": false, "error": "WebView unavailable"])
                return
            }
            switch path {
            case "/addInitScript":
                guard let script = json["script"] as? String else {
                    self.sendObj(conn, status: 400, obj: ["ok": false, "error": "Missing script"])
                    return
                }
                let userScript = WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true)
                webView.configuration.userContentController.addUserScript(userScript)
                self.sendObj(conn, obj: ["ok": true])
            case "/goto":
                guard let urlStr = json["url"] as? String, let url = URL(string: urlStr) else {
                    self.sendObj(conn, status: 400, obj: ["ok": false, "error": "Missing url"])
                    return
                }
                if let hash = url.fragment {
                    _ = try? await webView.evaluateJavaScript("window.location.hash = \(String(reflecting: "#" + hash));")
                    webView.reload()
                } else {
                    webView.load(URLRequest(url: url))
                }
                self.sendObj(conn, obj: ["ok": true])
            case "/eval":
                guard let code = json["code"] as? String else {
                    self.sendObj(conn, status: 400, obj: ["ok": false, "error": "Missing code"])
                    return
                }
                let args = json["args"] as? [String: Any] ?? [:]
                let wrapped = """
                try {
                  const __result = await (async () => {
                    \(code)
                  })();
                  return JSON.stringify({ ok: true, value: __result === undefined ? null : __result });
                } catch (__err) {
                  return JSON.stringify({ ok: false, error: (__err && (__err.stack || __err.message)) ? String(__err.stack || __err.message) : String(__err) });
                }
                """
                do {
                    let raw: Any? = try await webView.callAsyncJavaScript(wrapped, arguments: args, in: nil, contentWorld: .page)
                    if let str = raw as? String, let data = str.data(using: .utf8) {
                        self.sendJSON(conn, json: data)
                    } else {
                        self.sendObj(conn, obj: ["ok": true, "value": NSNull()])
                    }
                } catch {
                    self.sendObj(conn, obj: ["ok": false, "error": error.localizedDescription])
                }
            default:
                self.sendObj(conn, status: 404, obj: ["ok": false, "error": "Not found: \(path)"])
            }
        }
    }
}
#endif
