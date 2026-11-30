import Foundation
import UIKit

@MainActor
final class GmailPush {
    static let shared = GmailPush()
    private static let tokenKey = "SuiteMailAPNsDeviceToken"
    private static let relay = URL(string: "https://suitemail-push-relay.jgmath2000.workers.dev/v1/registrations")!
    private static let topic = "projects/suiteleaf/topics/suitemail-mailbox-changes"
    private var waiting: [UUID: CheckedContinuation<String, Error>] = [:]
    private let relaySession = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)

    func restoreRegistration() {
        if UserDefaults.standard.string(forKey: Self.tokenKey) != nil { UIApplication.shared.registerForRemoteNotifications() }
    }

    func register() async throws -> [String: String] {
        let token: String = try await withCheckedThrowingContinuation { continuation in
            let id = UUID()
            waiting[id] = continuation
            UIApplication.shared.registerForRemoteNotifications()
            Task {
                try? await Task.sleep(nanoseconds: 12_000_000_000)
                waiting.removeValue(forKey: id)?.resume(throwing: MailError("Apple did not return a push token. Try again on a signed device."))
            }
        }
        let environment = Bundle.main.object(forInfoDictionaryKey: "SuiteMailAPNsEnvironment") as? String
        return ["token": token, "platform": environment == "development" ? "ios-sandbox" : "ios"]
    }

    func registered(_ data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        UserDefaults.standard.set(token, forKey: Self.tokenKey)
        let continuations = waiting
        waiting.removeAll()
        for continuation in continuations.values { continuation.resume(returning: token) }
    }

    func registrationFailed() {
        let continuations = waiting
        waiting.removeAll()
        for continuation in continuations.values {
            continuation.resume(throwing: MailError("This build could not register for Apple push notifications."))
        }
    }

    static func state(_ raw: String) -> [String: Any]? {
        guard let json = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
              json["enabled"] as? Bool == true else { return nil }
        return json
    }

    func renew(_ saved: [String: Any], gmailToken: String) async throws -> String? {
        guard let key = saved["key"] as? String, let registeredToken = saved["token"] as? String,
              let expiration = saved["expiration"] as? Double else { return nil }
        let token = UserDefaults.standard.string(forKey: Self.tokenKey) ?? registeredToken
        let due = expiration <= Date().addingTimeInterval(86_400).timeIntervalSince1970 * 1000
        guard due || token != registeredToken else { return nil }
        try Task.checkCancellation()
        var request = URLRequest(url: Self.relay, timeoutInterval: 4)
        request.httpMethod = "PUT"
        request.setValue("Registration " + key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": token])
        let (_, response) = try await relaySession.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else { return nil }
        var updated = saved
        updated["token"] = token
        if due {
            try Task.checkCancellation()
            let payload: [String: Any] = ["topicName": Self.topic, "labelIds": ["INBOX"], "labelFilterBehavior": "include"]
            let body = try JSONSerialization.data(withJSONObject: payload)
            let result = try await GoogleMail.request(URL(string: GoogleMail.base + "/watch")!, method: "POST",
                headers: ["Authorization": "Bearer " + gmailToken, "Content-Type": "application/json"],
                body: String(decoding: body, as: UTF8.self), timeout: 4)
            guard result.http.statusCode == 200,
                  let json = try JSONSerialization.jsonObject(with: result.data) as? [String: Any],
                  let expires = json["expiration"] as? String, let milliseconds = Double(expires) else { return nil }
            updated["expiration"] = milliseconds
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: updated), as: UTF8.self)
    }
}
