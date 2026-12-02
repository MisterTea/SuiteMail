import Foundation
import MetricKit
import UIKit

private var previousUncaughtExceptionHandler: (@convention(c) (NSException) -> Void)?

private func suiteMailUncaughtExceptionHandler(_ exception: NSException) {
    IOSCrashReporter.shared.recordUncaughtException(exception)
    previousUncaughtExceptionHandler?(exception)
}

/// Captures iOS crashes (uncaught NSExceptions, MetricKit native/Swift/OOM crash diagnostics, and
/// fatal JS errors) with sanitized breadcrumbs, persists them locally, and uploads pending reports
/// to the SuiteMail telemetry Worker when diagnostics are opted in.
final class IOSCrashReporter: NSObject, MXMetricManagerSubscriber {
    static let shared = IOSCrashReporter()

    private static let endpoint = URL(string: "https://suitemail-telemetry.jgmath2000.workers.dev/v1/crash")!
    private static let telemetryEnabledKey = "startup_telemetry_enabled"
    private static let maxBreadcrumbs = 40
    private static let maxBreadcrumbLen = 160
    private static let maxPendingFiles = 5
    private static let maxJsErrorsPerSession = 5
    private static let maxSummaryLen = 500
    private static let maxStackLen = 8192
    private static let maxBreadcrumbsTextLen = 4096

    private let queue = DispatchQueue(label: "com.suitemail.app.crash-reporter")
    private let lock = NSLock()
    private var breadcrumbs: [String] = []
    private var previousSessionBreadcrumbs: String = ""
    private var jsErrorCount = 0
    private var installed = false
    private var uploading = false
    private var nextCrashIsDevTest = false

    static var isDebugBuild: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    private static let stampFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    var isEnabled: Bool {
        UserDefaults.standard.bool(forKey: Self.telemetryEnabledKey)
    }

    @discardableResult
    func setEnabled(_ enabled: Bool) -> Bool {
        UserDefaults.standard.set(enabled, forKey: Self.telemetryEnabledKey)
        if enabled {
            uploadPendingAsync()
        }
        return enabled
    }

    func install() {
        lock.lock()
        let alreadyInstalled = installed
        installed = true
        lock.unlock()
        guard !alreadyInstalled else { return }

        if let dir = crashDirectory() {
            let crumbsURL = dir.appendingPathComponent("breadcrumbs.txt")
            if let prev = try? String(contentsOf: crumbsURL, encoding: .utf8) {
                lock.lock()
                previousSessionBreadcrumbs = String(prev.prefix(Self.maxBreadcrumbsTextLen))
                lock.unlock()
            }
            try? "".write(to: crumbsURL, atomically: true, encoding: .utf8)
        }

        previousUncaughtExceptionHandler = NSGetUncaughtExceptionHandler()
        NSSetUncaughtExceptionHandler(suiteMailUncaughtExceptionHandler)
        MXMetricManager.shared.add(self)
        uploadPendingAsync()
    }

    func recordBreadcrumb(category: String, detail: String = "") {
        let cleanCategory = Self.truncate(Self.sanitize(category).replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces), maxLen: 48)
        let cleanDetail = Self.truncate(Self.sanitize(detail).replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces), maxLen: Self.maxBreadcrumbLen)
        let line = "\(Self.stampFormatter.string(from: Date())) \(cleanCategory)\(cleanDetail.isEmpty ? "" : ": \(cleanDetail)")"

        lock.lock()
        breadcrumbs.append(line)
        if breadcrumbs.count > Self.maxBreadcrumbs {
            breadcrumbs.removeFirst(breadcrumbs.count - Self.maxBreadcrumbs)
        }
        let snapshot = Self.truncate(breadcrumbs.joined(separator: "\n"), maxLen: Self.maxBreadcrumbsTextLen)
        lock.unlock()

        queue.async {
            if let dir = self.crashDirectory() {
                try? snapshot.write(to: dir.appendingPathComponent("breadcrumbs.txt"), atomically: true, encoding: .utf8)
            }
        }
    }

    func recordUncaughtException(_ exception: NSException) {
        let reason = exception.reason ?? ""
        let summary = "\(exception.name.rawValue)\(reason.isEmpty ? "" : ": \(reason)")"
        let stack = exception.callStackSymbols.joined(separator: "\n")
        lock.lock()
        let devTest = nextCrashIsDevTest
        nextCrashIsDevTest = false
        lock.unlock()
        saveReport(kind: "ios_exception", summary: summary, stack: stack, crumbs: currentBreadcrumbs(), devTest: devTest)
    }

    func triggerTestCrash() throws {
        guard Self.isDebugBuild else {
            throw MailError("Developer crash test is disabled in release builds.")
        }
        recordBreadcrumb(category: "developer", detail: "trigger_test_crash")
        lock.lock()
        nextCrashIsDevTest = true
        lock.unlock()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            NSException(
                name: NSExceptionName("SuiteMailDeveloperTestCrash"),
                reason: "Developer test crash (iOS)",
                userInfo: nil
            ).raise()
        }
    }

    func recordJsError(summary: String, stack: String) {
        lock.lock()
        jsErrorCount += 1
        let allowed = jsErrorCount <= Self.maxJsErrorsPerSession
        lock.unlock()
        guard allowed else { return }

        let crumbs = currentBreadcrumbs()
        queue.async {
            self.saveReport(kind: "js_error", summary: summary.isEmpty ? "Uncaught JS error" : summary, stack: stack, crumbs: crumbs)
            self.uploadPendingSync()
        }
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        queue.async {
            let crumbs = self.previousOrCurrentBreadcrumbs()
            for payload in payloads {
                guard let crashes = payload.crashDiagnostics else { continue }
                for crash in crashes {
                    var parts: [String] = []
                    if let sig = crash.signal { parts.append("signal=\(sig.intValue)") }
                    if let exc = crash.exceptionType { parts.append("exceptionType=\(exc.intValue)") }
                    if let code = crash.exceptionCode { parts.append("code=\(code.intValue)") }
                    if let term = crash.terminationReason, !term.isEmpty { parts.append(term) }
                    let summary = parts.isEmpty ? "MetricKit crash diagnostic" : parts.joined(separator: ", ")
                    let tree = String(data: crash.callStackTree.jsonRepresentation(), encoding: .utf8) ?? ""
                    self.saveReport(kind: "ios_metric_crash", summary: summary, stack: tree, crumbs: crumbs)
                }
            }
            self.uploadPendingSync()
        }
    }

    func uploadPendingAsync() {
        queue.async {
            self.uploadPendingSync()
        }
    }

    private func currentBreadcrumbs() -> String {
        lock.lock()
        defer { lock.unlock() }
        return Self.truncate(breadcrumbs.joined(separator: "\n"), maxLen: Self.maxBreadcrumbsTextLen)
    }

    private func previousOrCurrentBreadcrumbs() -> String {
        lock.lock()
        defer { lock.unlock() }
        if !previousSessionBreadcrumbs.isEmpty { return previousSessionBreadcrumbs }
        return Self.truncate(breadcrumbs.joined(separator: "\n"), maxLen: Self.maxBreadcrumbsTextLen)
    }

    private func crashDirectory() -> URL? {
        guard let base = try? FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        ) else { return nil }
        let dir = base.appendingPathComponent("crashes", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    private func saveReport(kind: String, summary: String, stack: String, crumbs: String, devTest: Bool = false) {
        guard let dir = crashDirectory() else { return }
        let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
        let osVer = "iOS \(ProcessInfo.processInfo.operatingSystemVersionString)"
        let payload: [String: String] = [
            "version": version,
            "platform": "ios",
            "kind": kind,
            "osVersion": Self.truncate(Self.sanitize(osVer), maxLen: 64),
            "summary": Self.truncate(Self.sanitize(summary).replacingOccurrences(of: "\r", with: " ").trimmingCharacters(in: .whitespaces), maxLen: Self.maxSummaryLen),
            "stack": Self.truncate(Self.sanitize(stack), maxLen: Self.maxStackLen),
            "breadcrumbs": Self.truncate(Self.sanitize(crumbs), maxLen: Self.maxBreadcrumbsTextLen),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else { return }
        let prefix = devTest ? "pending-dev-" : "pending-"
        let filename = "\(prefix)\(Int64(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8)).json"
        try? data.write(to: dir.appendingPathComponent(filename), options: .atomic)
        prunePending(in: dir)
    }

    private func prunePending(in dir: URL) {
        guard let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        let pending = files.filter { $0.lastPathComponent.hasPrefix("pending-") && $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        if pending.count > Self.maxPendingFiles {
            for url in pending.prefix(pending.count - Self.maxPendingFiles) {
                try? FileManager.default.removeItem(at: url)
            }
        }
    }

    private func uploadPendingSync() {
        let allowRegular = !Self.isDebugBuild && isEnabled
        guard !uploading, let dir = crashDirectory() else { return }
        uploading = true
        defer { uploading = false }

        guard let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        let pending = files.filter { $0.lastPathComponent.hasPrefix("pending-") && $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        for url in pending {
            let isDevFile = url.lastPathComponent.hasPrefix("pending-dev-")
            if !(isDevFile && Self.isDebugBuild) && !(allowRegular && isEnabled) { continue }
            guard let body = try? Data(contentsOf: url), !body.isEmpty else {
                try? FileManager.default.removeItem(at: url)
                continue
            }
            var request = URLRequest(url: Self.endpoint)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
            request.timeoutInterval = 5

            let sem = DispatchSemaphore(value: 0)
            var statusCode = -1
            URLSession.shared.dataTask(with: request) { _, response, _ in
                if let http = response as? HTTPURLResponse {
                    statusCode = http.statusCode
                }
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 6)

            if (200..<300).contains(statusCode) || statusCode == 400 || statusCode == 413 {
                try? FileManager.default.removeItem(at: url)
            } else {
                break
            }
        }
    }

    static func sanitize(_ input: String) -> String {
        guard !input.isEmpty else { return "" }
        let patterns: [(String, String)] = [
            ("Bearer\\s+[A-Za-z0-9._~+/=-]+", "Bearer [REDACTED]"),
            ("\"(password|access_token|refresh_token|client_secret|token|authorization)\"\\s*:\\s*\"[^\"]*\"", "\"$1\":\"[REDACTED]\""),
            ("(password|access_token|refresh_token|client_secret|token)=([^&\\s]+)", "$1=[REDACTED]"),
            ("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}", "[EMAIL]"),
        ]
        var out = input
        for (pattern, replacement) in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(out.startIndex..<out.endIndex, in: out)
                out = regex.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: replacement)
            }
        }
        return out
    }

    static func truncate(_ input: String, maxLen: Int) -> String {
        guard input.count > maxLen else { return input }
        return String(input.prefix(max(0, maxLen - 1))) + "…"
    }
}

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        IOSCrashReporter.shared.install()
        // Before anything else: a notification action can launch the app in the background with no web view.
        NotificationActions.registerCategories()
        NotificationActions.shared.installDelegate()
        BackgroundMail.shared.register()
        BackgroundMail.shared.schedule()
        GmailPush.shared.restoreRegistration()
        #if DEBUG
        NotificationActions.shared.debugSimulateIfRequested()
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        GmailPush.shared.registered(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        GmailPush.shared.registrationFailed()
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completion: @escaping (UIBackgroundFetchResult) -> Void) {
        guard userInfo["kind"] as? String == "gmail_changed" else { completion(.noData); return }
        BackgroundMail.shared.refreshFromPush(completion)
    }

    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
