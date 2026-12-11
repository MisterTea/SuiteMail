import Foundation
import Security
#if canImport(ProtonBridgeCore)
import ProtonBridgeCore
#endif

enum ProtonBridge {
    static let embeddedHosts: Set<String> = [
        "supermail-proton-bridge",
        "supermail-proton-android",
    ]
    private static let keyAccount = "proton-bridge-vault-key"
    private static let queue = DispatchQueue(label: "com.suitemail.app.proton-bridge")
    private static var started = false

    static var isAvailable: Bool {
        #if canImport(ProtonBridgeCore)
        return true
        #else
        return false
        #endif
    }

    static func isEmbeddedHost(_ host: String?) -> Bool {
        guard let host else { return false }
        return embeddedHosts.contains(host)
    }

    static func invoke(_ command: String, args: [String: Any]) throws -> Any {
        return try queue.sync {
            try ensureStartedLocked()
            var request = args
            request["command"] = command
            return try runLocked(request)
        }
    }

    static func configure(_ config: inout [String: Any], smtp: Bool) throws {
        guard let username = config["username"] as? String, !username.isEmpty else {
            throw MailError("Missing Proton Mail account username.")
        }
        let connection = try queue.sync { () -> [String: Any] in
            try ensureStartedLocked()
            let value = try runLocked([
                "command": "connection",
                "email": username,
            ])
            guard let dict = value as? [String: Any] else {
                throw MailError("Invalid Proton Bridge connection response.")
            }
            return dict
        }
        guard let password = connection["password"] as? String,
              let port = connection[smtp ? "smtpPort" : "imapPort"] as? Int,
              let certificate = connection["certificate"] as? String else {
            throw MailError("Incomplete Proton Bridge connection details.")
        }
        config["host"] = "127.0.0.1"
        config["port"] = port
        config["security"] = "tls"
        config["auth_method"] = "password"
        config["password"] = password
        config["accept_invalid_certs"] = false
        config["trusted_certificate_der"] = certificate
    }

    private static func ensureStartedLocked() throws {
        guard isAvailable else {
            throw MailError("This iOS build does not include the embedded Proton Mail Bridge.")
        }
        if started { return }
        let directory = try MailStorage.directory("ProtonBridge")
        let key = try loadOrCreateVaultKey()
        _ = try runLocked([
            "command": "start",
            "directory": directory.path,
            "key": key.base64EncodedString(),
        ])
        started = true
    }

    private static func loadOrCreateVaultKey() throws -> Data {
        if let existing = try MailStorage.read(keyAccount) {
            guard existing.count == 32 else {
                throw MailError("The iOS Proton Bridge vault key is invalid.")
            }
            return existing
        }
        var data = Data(count: 32)
        let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        guard status == errSecSuccess else {
            throw MailError("Could not generate Proton Bridge vault key.")
        }
        try MailStorage.write(data, for: keyAccount)
        return data
    }

    private static func runLocked(_ request: [String: Any]) throws -> Any {
        #if canImport(ProtonBridgeCore)
        let inputData = try JSONSerialization.data(withJSONObject: request)
        let resultPtr: UnsafeMutablePointer<CChar>? = inputData.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.bindMemory(to: CChar.self).baseAddress else { return nil }
            return suitemail_proton_ios_call(base, CInt(inputData.count))
        }
        guard let resultPtr else {
            throw MailError("Proton Bridge did not return a response.")
        }
        defer { suitemail_proton_ios_free(resultPtr) }
        let data = Data(String(cString: resultPtr).utf8)
        guard let envelope = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw MailError("Invalid response from Proton Bridge.")
        }
        if let error = envelope["error"] as? String {
            throw MailError(error)
        }
        return envelope["value"] ?? NSNull()
        #else
        throw MailError("This iOS build does not include the embedded Proton Mail Bridge.")
        #endif
    }
}
