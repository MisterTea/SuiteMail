import Foundation

/// Pure rules for the Archive / Mark as read / Reply notification actions (no UIKit, no I/O).
/// Mirrors `handleMailNotificationAction` in src/services/notifications/notificationManager.ts and the Android
/// strings in android/app/src/main/res/values/strings.xml. Tested by scripts/ios-notification-rules-tests.swift.
enum MailNotificationAction: String, Codable {
    case archive
    case markRead = "mark_read"
    case reply
    case unsubscribe
}

enum MailActionOutcome: String {
    case success, queued, failed
}

struct PendingNotificationAction: Codable, Equatable {
    var id: String
    var action: MailNotificationAction
    var accountId: String
    var threadId: String
    var messageId: String? = nil
    var fromAddress: String?
    var subject: String?
    var listUnsubscribe: String? = nil
    var listUnsubscribePost: String? = nil
    var replyText: String?
    /// Identifier of the notification the action was tapped on.
    var notificationId: String
    var title: String?
    var subtitle: String?
    var body: String?
    var created: Date
    /// While set and in the future, another runner (native or JS) owns this action.
    var inFlightUntil: Date?
}

enum NotificationActionRules {
    static let categoryIdentifier = "NEW_MAIL"
    static let unsubscribeCategoryIdentifier = "NEW_MAIL_UNSUBSCRIBE"
    /// Pending actions older than this are dropped without running.
    static let maxPendingAge: TimeInterval = 7 * 24 * 60 * 60
    static let nativeDeadline: TimeInterval = 25
    static let feedbackLifetime: TimeInterval = 5

    static func isMailCategory(_ category: String) -> Bool {
        category == categoryIdentifier || category == unsubscribeCategoryIdentifier
    }

    struct UnsubscribeTarget: Equatable {
        var httpUrl: String?
        var mailtoAddress: String?
        var hasOneClick: Bool

        var hasActionableTarget: Bool {
            (httpUrl.map(NotificationActionRules.isSafeUnsubscribeUrl) ?? false) || mailtoAddress != nil
        }

        var canRunOneClickPost: Bool {
            hasOneClick && (httpUrl.map(NotificationActionRules.isSafeUnsubscribeUrl) ?? false)
        }
    }

    static func parseUnsubscribe(listUnsubscribe: String?, listUnsubscribePost: String?) -> UnsubscribeTarget {
        guard let raw = listUnsubscribe?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return UnsubscribeTarget(httpUrl: nil, mailtoAddress: nil, hasOneClick: false)
        }
        let httpUrl = firstCapture(in: raw, pattern: #"<(https?://[^>]+)>"#)
        let mailtoAddress = firstCapture(in: raw, pattern: #"<mailto:([^>]+)>"#)
        let hasOneClick = listUnsubscribePost?.lowercased().contains("list-unsubscribe=one-click") ?? false
        return UnsubscribeTarget(httpUrl: httpUrl, mailtoAddress: mailtoAddress, hasOneClick: hasOneClick)
    }

    private static func firstCapture(in text: String, pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text) else { return nil }
        let value = String(text[range]).trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }

    static func isSafeUnsubscribeUrl(_ rawUrl: String) -> Bool {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              url.scheme?.lowercased() == "https",
              var host = url.host?.lowercased(), !host.isEmpty else { return false }
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if host == "localhost" || host.hasSuffix(".localhost") || host == "0.0.0.0" || host == "::" || host == "::1" {
            return false
        }
        let ipv4Parts = host.split(separator: ".")
        if ipv4Parts.count == 4, ipv4Parts.allSatisfy({ Int($0) != nil }) {
            let a = Int(ipv4Parts[0]) ?? -1
            let b = Int(ipv4Parts[1]) ?? -1
            if a == 0 || a == 10 || a == 127
                || (a == 169 && b == 254)
                || (a == 172 && b >= 16 && b <= 31)
                || (a == 192 && b == 168)
                || (a == 100 && b >= 64 && b <= 127) {
                return false
            }
        }
        if host.contains(":") {
            if host.hasPrefix("fc") || host.hasPrefix("fd")
                || host.hasPrefix("fe8") || host.hasPrefix("fe9")
                || host.hasPrefix("fea") || host.hasPrefix("feb")
                || host.hasPrefix("::ffff:") {
                return false
            }
        }
        return true
    }

    static func parseMailtoUnsubscribe(_ mailtoAddress: String) -> (to: String, subject: String)? {
        let trimmed = mailtoAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let to = headerValue(String(parts[0]))
        guard !to.isEmpty, !to.contains(","), to.contains("@") else { return nil }
        var subject = "unsubscribe"
        if parts.count > 1 {
            let query = String(parts[1])
            for param in query.split(separator: "&") {
                let kv = param.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                if kv.count == 2, kv[0].caseInsensitiveCompare("subject") == .orderedSame {
                    let rawSubject = String(kv[1]).replacingOccurrences(of: "+", with: " ")
                    let decoded = rawSubject.removingPercentEncoding ?? rawSubject
                    let clean = headerValue(decoded)
                    if !clean.isEmpty { subject = clean }
                    break
                }
            }
        }
        return (to, subject)
    }

    /// Same three-state wording as Android.
    static func feedbackTitle(_ action: MailNotificationAction, _ outcome: MailActionOutcome) -> String {
        switch (action, outcome) {
        case (.archive, .success): return "Archived"
        case (.archive, .queued): return "Will archive when online"
        case (.archive, .failed): return "Couldn't archive"
        case (.markRead, .success): return "Marked as read"
        case (.markRead, .queued): return "Will mark as read when online"
        case (.markRead, .failed): return "Couldn't mark as read"
        case (.reply, .success): return "Reply sent"
        case (.reply, .queued): return "Will send reply when online"
        case (.reply, .failed): return "Couldn't send reply"
        case (.unsubscribe, .success): return "Unsubscribed"
        case (.unsubscribe, .queued): return "Will unsubscribe when online"
        case (.unsubscribe, .failed): return "Couldn't unsubscribe"
        }
    }

    /// Outcome for an HTTP status from Gmail. A send that may have reached Gmail is never "queued": retrying
    /// it later could deliver the reply twice.
    static func outcome(forStatus status: Int, isSend: Bool) -> MailActionOutcome {
        if (200..<300).contains(status) { return .success }
        if status == 429 || status == 408 || (500..<600).contains(status) { return isSend ? .failed : .queued }
        return .failed
    }

    /// Errors that prove the request never left the device, so retrying later cannot duplicate it.
    static func isDefinitelyOffline(_ error: Error) -> Bool {
        guard let url = error as? URLError else { return false }
        switch url.code {
        case .notConnectedToInternet, .dataNotAllowed, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
             .internationalRoamingOff:
            return true
        default:
            return false
        }
    }

    static func outcome(forError error: Error, isSend: Bool) -> MailActionOutcome {
        if isDefinitelyOffline(error) { return .queued }
        if isSend { return .failed }
        if let url = error as? URLError {
            switch url.code {
            case .timedOut, .networkConnectionLost, .cancelled: return .queued
            default: return .failed
            }
        }
        // GoogleMail.token reports transient failures with this message.
        if (error as? LocalizedError)?.errorDescription?.hasPrefix("Network error") == true { return .queued }
        return .failed
    }

    static func labelsToRemove(_ action: MailNotificationAction) -> [String]? {
        switch action {
        case .archive: return ["INBOX"]
        case .markRead: return ["UNREAD"]
        case .reply, .unsubscribe: return nil
        }
    }

    // MARK: Reply building

    /// Bare address from `Name <addr@example.com>` or `addr@example.com`.
    static func address(from header: String) -> String {
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        if let lt = trimmed.lastIndex(of: "<"), let gt = trimmed.lastIndex(of: ">"), lt < gt {
            return trimmed[trimmed.index(after: lt)..<gt].trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return trimmed
    }

    /// Header values must never contain line breaks (header injection).
    static func headerValue(_ value: String) -> String {
        value.components(separatedBy: .newlines).filter { !$0.isEmpty }.joined(separator: " ").trimmingCharacters(in: .whitespaces)
    }

    static func replySubject(_ subject: String) -> String {
        let clean = headerValue(subject)
        if clean.lowercased().hasPrefix("re:") { return clean }
        return "Re: " + clean
    }

    static func encodedSubject(_ subject: String) -> String {
        subject.allSatisfy({ $0.isASCII }) ? subject : "=?UTF-8?B?" + Data(subject.utf8).base64EncodedString() + "?="
    }

    static func escapeHTML(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }

    static func replyHTML(text: String, signatureHTML: String?) -> String {
        let lines = escapeHTML(text).replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\n", with: "<br>")
        var html = "<p>\(lines)</p>"
        if let signatureHTML, !signatureHTML.isEmpty {
            html += "<div style=\"margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px\">\(signatureHTML)</div>"
        }
        return html
    }

    private static func wrapped(_ data: Data) -> String {
        data.base64EncodedString(options: [.lineLength76Characters, .endLineWithCarriageReturn, .endLineWithLineFeed])
    }

    struct ReplyTarget: Equatable {
        var recipient: String
        var subject: String
        var inReplyTo: String?
        var references: String?
    }

    /// Picks the message to answer from a Gmail `threads.get?format=metadata` payload: the newest message that
    /// was not sent by the account itself, else the newest message.
    static func replyTarget(thread: [String: Any], accountEmail: String, fallbackFrom: String?, fallbackSubject: String?) -> ReplyTarget? {
        let messages = thread["messages"] as? [[String: Any]] ?? []
        func header(_ message: [String: Any], _ name: String) -> String? {
            let headers = (message["payload"] as? [String: Any])?["headers"] as? [[String: Any]] ?? []
            return headers.first { ($0["name"] as? String)?.caseInsensitiveCompare(name) == .orderedSame }?["value"] as? String
        }
        func isMine(_ message: [String: Any]) -> Bool {
            if (message["labelIds"] as? [String] ?? []).contains("SENT") { return true }
            return address(from: header(message, "From") ?? "").caseInsensitiveCompare(accountEmail) == .orderedSame
        }
        let target = messages.last(where: { !isMine($0) }) ?? messages.last
        var recipient = target.flatMap { header($0, "Reply-To") ?? header($0, "From") }.map(address(from:)) ?? ""
        if recipient.isEmpty { recipient = fallbackFrom.map(address(from:)) ?? "" }
        recipient = headerValue(recipient)
        guard !recipient.isEmpty, !recipient.contains(","), recipient.contains("@") else { return nil }
        let rawSubject = target.flatMap { header($0, "Subject") } ?? fallbackSubject ?? ""
        let messageId = target.flatMap { header($0, "Message-ID") ?? header($0, "Message-Id") }.map(headerValue)
        let previous = target.flatMap { header($0, "References") }.map(headerValue)
        let references = [previous, messageId].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
        return ReplyTarget(recipient: recipient, subject: replySubject(rawSubject),
                           inReplyTo: messageId, references: references.isEmpty ? nil : references)
    }

    static func replyMIME(from: String, target: ReplyTarget, text: String, signatureHTML: String?,
                          messageIdDomain: String, now: Date = Date(), uuid: UUID = UUID()) -> String {
        let boundary = "----=_Alt_" + uuid.uuidString.replacingOccurrences(of: "-", with: "")
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        var lines = [
            "From: \(headerValue(from))",
            "To: \(target.recipient)",
            "Date: \(formatter.string(from: now))",
            "Message-ID: <\(uuid.uuidString.lowercased())@\(headerValue(messageIdDomain))>",
            "Subject: \(encodedSubject(target.subject))",
            "MIME-Version: 1.0",
        ]
        if let inReplyTo = target.inReplyTo { lines.append("In-Reply-To: \(inReplyTo)") }
        if let references = target.references { lines.append("References: \(references)") }
        lines.append("Content-Type: multipart/alternative; boundary=\"\(boundary)\"")
        lines.append("")
        var plain = text
        if let signatureHTML, !signatureHTML.isEmpty {
            let stripped = signatureHTML.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
            plain += "\n\n" + stripped.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        }
        lines += ["--\(boundary)", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
                  wrapped(Data(plain.utf8)), "",
                  "--\(boundary)", "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
                  wrapped(Data(replyHTML(text: text, signatureHTML: signatureHTML).utf8)), "",
                  "--\(boundary)--", ""]
        return lines.joined(separator: "\r\n")
    }

    /// Gmail's `raw` field: base64url without padding.
    static func base64URL(_ string: String) -> String {
        Data(string.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    struct ImapMessageRef: Equatable {
        var folder: String
        var uid: Int
    }

    /// Parses local DB IMAP message IDs (`imap-<accountId>-<folder>-<uid>`) and background
    /// notification IDs (`imap:<folder>:<uid>`).
    static func parseImapMessageRef(_ id: String?, accountId: String) -> ImapMessageRef? {
        guard let id, !id.isEmpty else { return nil }
        if id.hasPrefix("imap:") {
            let remainder = id.dropFirst(5)
            guard let colon = remainder.lastIndex(of: ":") else { return nil }
            let folder = String(remainder[..<colon])
            guard !folder.isEmpty, let uid = Int(remainder[remainder.index(after: colon)...]), uid > 0 else { return nil }
            return ImapMessageRef(folder: folder, uid: uid)
        }
        let prefix = "imap-\(accountId)-"
        if !accountId.isEmpty, id.hasPrefix(prefix) {
            let remainder = id.dropFirst(prefix.count)
            guard let dash = remainder.lastIndex(of: "-") else { return nil }
            let folder = String(remainder[..<dash])
            guard !folder.isEmpty, let uid = Int(remainder[remainder.index(after: dash)...]), uid > 0 else { return nil }
            return ImapMessageRef(folder: folder, uid: uid)
        }
        return nil
    }

    /// Picks reply target from a local SQLite `messages` row (if synced) or notification context fallback.
    static func replyTarget(lastMessage: [String: Any]?, fallbackFrom: String?, fallbackSubject: String?) -> ReplyTarget? {
        let replyTo = (lastMessage?["reply_to"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let from = (lastMessage?["from_address"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        var recipient = (replyTo ?? from).map(address(from:)) ?? ""
        if recipient.isEmpty { recipient = fallbackFrom.map(address(from:)) ?? "" }
        recipient = headerValue(recipient)
        guard !recipient.isEmpty, !recipient.contains(","), recipient.contains("@") else { return nil }
        let rawSubject = (lastMessage?["subject"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackSubject ?? ""
        let messageId = (lastMessage?["message_id_header"] as? String).map(headerValue).flatMap { $0.isEmpty ? nil : $0 }
        let previous = (lastMessage?["references_header"] as? String).map(headerValue).flatMap { $0.isEmpty ? nil : $0 }
        let references = [previous, messageId].compactMap { $0 }.joined(separator: " ")
        return ReplyTarget(recipient: recipient, subject: replySubject(rawSubject),
                           inReplyTo: messageId, references: references.isEmpty ? nil : references)
    }

    static func isSidecarFolder(_ nameOrPath: String?) -> Bool {
        guard let nameOrPath, !nameOrPath.isEmpty else { return false }
        let lower = nameOrPath.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == ".metadata" || lower.hasSuffix("/.metadata") || lower.hasSuffix("..metadata")
    }

    /// Formats a `.metadata` IMAP sidecar email matching `metadataSidecarSync.ts`.
    static func buildSidecarEmail(from: String, conversationId: String, personalLabels: [String], now: Date = Date()) -> String {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let payload: [String: Any] = [
            "conversationId": conversationId,
            "targetId": conversationId,
            "type": "personal",
            "updatedAt": nowMs,
            "personalLabels": personalLabels,
        ]
        let jsonBody = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        let cleanEmail = headerValue(from)
        let cleanConv = headerValue(conversationId)
        return [
            "From: <\(cleanEmail)>",
            "To: <\(cleanEmail)>",
            "Subject: SuperMail-Personal-Metadata: \(cleanConv)",
            "Date: \(formatter.string(from: now))",
            "Message-ID: <metadata-\(cleanConv)-\(nowMs)@supermail.local>",
            "X-SuperMail-Sidecar: true",
            "X-SuperMail-Metadata-Scope: personal",
            "X-SuperMail-Conversation-Id: \(cleanConv)",
            "MIME-Version: 1.0",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: 8bit",
            "",
            jsonBody,
        ].joined(separator: "\r\n")
    }

    // MARK: Notification payload

    /// The mail context stored by BackgroundMail and by Capacitor's LocalNotifications (`cap_extra`).
    static func openContext(from userInfo: [AnyHashable: Any]) -> [String: String]? {
        let extra = userInfo["cap_extra"] as? [String: Any] ?? userInfo as? [String: Any] ?? [:]
        var context: [String: String] = [:]
        for key in ["accountId", "threadId", "messageId", "fromAddress", "subject", "listUnsubscribe", "listUnsubscribePost"] {
            if let value = extra[key] as? String, !value.isEmpty { context[key] = value }
        }
        guard context["accountId"] != nil || context["threadId"] != nil else { return nil }
        return context
    }

    static func context(from userInfo: [AnyHashable: Any]) -> (accountId: String, threadId: String, messageId: String?, fromAddress: String?, subject: String?, listUnsubscribe: String?, listUnsubscribePost: String?)? {
        guard let extra = openContext(from: userInfo),
              let accountId = extra["accountId"], let threadId = extra["threadId"] else { return nil }
        return (accountId, threadId, extra["messageId"], extra["fromAddress"], extra["subject"], extra["listUnsubscribe"], extra["listUnsubscribePost"])
    }

    static func matchesThreadNotification(
        userInfo: [AnyHashable: Any],
        accountId: String,
        threadId: String,
        messageIds: Set<String> = []
    ) -> Bool {
        let targetAccount = accountId.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetThread = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetAccount.isEmpty, let extra = openContext(from: userInfo) else { return false }
        guard extra["accountId"]?.trimmingCharacters(in: .whitespacesAndNewlines) == targetAccount else { return false }
        let notifThread = extra["threadId"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let notifMessage = extra["messageId"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !targetThread.isEmpty, notifThread == targetThread { return true }
        if !notifMessage.isEmpty, messageIds.contains(notifMessage) { return true }
        if !notifThread.isEmpty, messageIds.contains(notifThread) { return true }
        return false
    }
}
