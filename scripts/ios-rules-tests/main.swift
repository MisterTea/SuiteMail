// Run: npm run test:ios-rules
// Compiles the native notification rules with these checks.
import Foundation

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line) {
    if !condition() { failures += 1; print("FAIL (line \(line)): \(message)") }
}
func decodeBase64URL(_ raw: String) -> String {
    var s = raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while s.count % 4 != 0 { s += "=" }
    return String(decoding: Data(base64Encoded: s) ?? Data(), as: UTF8.self)
}

typealias R = NotificationActionRules

var pendingReadyAlert = false
check(!AppleModelReadiness.ready.updateReadyAlert(pending: &pendingReadyAlert, inBackground: true), "already-ready model has no alert")
check(!AppleModelReadiness.preparing.updateReadyAlert(pending: &pendingReadyAlert, inBackground: false) && pendingReadyAlert,
      "preparation arms the ready alert")
check(AppleModelReadiness.ready.updateReadyAlert(pending: &pendingReadyAlert, inBackground: true) && !pendingReadyAlert,
      "background readiness consumes the alert")
check(!AppleModelReadiness.ready.updateReadyAlert(pending: &pendingReadyAlert, inBackground: true), "ready alert is deduplicated")
_ = AppleModelReadiness.preparing.updateReadyAlert(pending: &pendingReadyAlert, inBackground: false)
check(!AppleModelReadiness.ready.updateReadyAlert(pending: &pendingReadyAlert, inBackground: false) && !pendingReadyAlert,
      "foreground readiness clears the pending alert")
_ = AppleModelReadiness.preparing.updateReadyAlert(pending: &pendingReadyAlert, inBackground: true)
check(!AppleModelReadiness.disabled.updateReadyAlert(pending: &pendingReadyAlert, inBackground: true) && !pendingReadyAlert,
      "disabling Apple Intelligence clears the pending alert")

// Wording is the Android three-state wording.
check(R.feedbackTitle(.archive, .success) == "Archived", "archive success")
check(R.feedbackTitle(.archive, .queued) == "Will archive when online", "archive queued")
check(R.feedbackTitle(.archive, .failed) == "Couldn't archive", "archive failed")
check(R.feedbackTitle(.markRead, .success) == "Marked as read", "read success")
check(R.feedbackTitle(.markRead, .queued) == "Will mark as read when online", "read queued")
check(R.feedbackTitle(.markRead, .failed) == "Couldn't mark as read", "read failed")
check(R.feedbackTitle(.reply, .success) == "Reply sent", "reply success")
check(R.feedbackTitle(.reply, .queued) == "Will send reply when online", "reply queued")
check(R.feedbackTitle(.reply, .failed) == "Couldn't send reply", "reply failed")
check(R.feedbackTitle(.unsubscribe, .success) == "Unsubscribed", "unsubscribe success")
check(R.feedbackTitle(.unsubscribe, .queued) == "Will unsubscribe when online", "unsubscribe queued")
check(R.feedbackTitle(.unsubscribe, .failed) == "Couldn't unsubscribe", "unsubscribe failed")
check(R.isMailCategory(R.categoryIdentifier), "NEW_MAIL is a mail category")
check(R.isMailCategory(R.unsubscribeCategoryIdentifier), "NEW_MAIL_UNSUBSCRIBE is a mail category")
let unsub = R.parseUnsubscribe(
    listUnsubscribe: "<https://news.example.com/unsub>, <mailto:unsub@example.com?subject=Leave%20list>",
    listUnsubscribePost: "List-Unsubscribe=One-Click"
)
check(unsub.hasActionableTarget && unsub.canRunOneClickPost, "one-click unsubscribe target")
check(R.parseMailtoUnsubscribe(unsub.mailtoAddress ?? "")?.subject == "Leave list", "mailto subject decoded")
check(!R.isSafeUnsubscribeUrl("http://news.example.com/unsub"), "blocks plaintext http")
check(!R.isSafeUnsubscribeUrl("https://127.0.0.1/unsub"), "blocks loopback")
check(R.isSafeUnsubscribeUrl("https://news.example.com/unsub"), "allows public https")

// HTTP outcomes. A send is never retried when Gmail may have accepted it.
check(R.outcome(forStatus: 200, isSend: false) == .success, "200")
check(R.outcome(forStatus: 503, isSend: false) == .queued, "503 retry")
check(R.outcome(forStatus: 429, isSend: false) == .queued, "429 retry")
check(R.outcome(forStatus: 503, isSend: true) == .failed, "503 send never retried")
check(R.outcome(forStatus: 404, isSend: false) == .failed, "404")
check(R.outcome(forStatus: 403, isSend: false) == .failed, "403")
check(R.outcome(forError: URLError(.notConnectedToInternet), isSend: true) == .queued, "offline send is safe to retry")
check(R.outcome(forError: URLError(.timedOut), isSend: true) == .failed, "timed-out send must not retry")
check(R.outcome(forError: URLError(.timedOut), isSend: false) == .queued, "timed-out modify retries")

check(R.labelsToRemove(.archive) == ["INBOX"], "archive removes INBOX")
check(R.labelsToRemove(.markRead) == ["UNREAD"], "mark read removes UNREAD")
check(R.labelsToRemove(.reply) == nil, "reply has no label change")

// Addresses and subjects.
check(R.address(from: "Alex Rivera <Alex@Example.com>") == "Alex@Example.com", "named address")
check(R.address(from: " bare@example.com ") == "bare@example.com", "bare address")
check(R.replySubject("Hello") == "Re: Hello", "Re prefix added")
check(R.replySubject("RE: Hello") == "RE: Hello", "Re prefix kept")
check(R.replySubject("Hi\r\nBcc: evil@example.com") == "Re: Hi Bcc: evil@example.com", "subject injection flattened")
check(R.encodedSubject("Ünïcode") == "=?UTF-8?B?w5xuw69jb2Rl?=", "RFC 2047 subject")
check(R.encodedSubject("Plain") == "Plain", "ascii subject untouched")
check(R.replyHTML(text: "a < b & \"c\"\nline2", signatureHTML: nil) == "<p>a &lt; b &amp; &quot;c&quot;<br>line2</p>", "escaped html")
check(R.replyHTML(text: "x", signatureHTML: "<b>Sig</b>").contains("<div style=\"margin-top:16px"), "signature appended")

// Reply target: newest message not from me, Reply-To wins, references chain.
func message(from: String, id: String, refs: String? = nil, replyTo: String? = nil, subject: String = "Plan", labels: [String] = ["INBOX"]) -> [String: Any] {
    var headers: [[String: Any]] = [["name": "From", "value": from], ["name": "Message-ID", "value": id], ["name": "Subject", "value": subject]]
    if let refs { headers.append(["name": "References", "value": refs]) }
    if let replyTo { headers.append(["name": "Reply-To", "value": replyTo]) }
    return ["labelIds": labels, "payload": ["headers": headers]]
}
let thread: [String: Any] = ["messages": [
    message(from: "Alex <alex@example.com>", id: "<1@x>"),
    message(from: "Me <me@example.com>", id: "<2@me>", refs: "<1@x>", labels: ["SENT"]),
]]
let target = R.replyTarget(thread: thread, accountEmail: "me@example.com", fallbackFrom: nil, fallbackSubject: nil)
check(target?.recipient == "alex@example.com", "replies to the other person, not myself")
check(target?.inReplyTo == "<1@x>", "in-reply-to is the answered message")
check(target?.references == "<1@x>", "references")
check(target?.subject == "Re: Plan", "subject")
let thread2: [String: Any] = ["messages": [message(from: "Alex <alex@example.com>", id: "<9@x>", refs: "<1@x> <2@x>", replyTo: "list@example.com")]]
let target2 = R.replyTarget(thread: thread2, accountEmail: "me@example.com", fallbackFrom: nil, fallbackSubject: nil)
check(target2?.recipient == "list@example.com", "Reply-To wins")
check(target2?.references == "<1@x> <2@x> <9@x>", "references chain extended")
check(R.replyTarget(thread: ["messages": []], accountEmail: "me@example.com", fallbackFrom: "fb@example.com", fallbackSubject: "S")?.recipient == "fb@example.com", "fallback sender")
check(R.replyTarget(thread: ["messages": []], accountEmail: "me@example.com", fallbackFrom: nil, fallbackSubject: nil) == nil, "no recipient is an error")
check(R.replyTarget(thread: thread2, accountEmail: "me@example.com", fallbackFrom: nil, fallbackSubject: nil) != nil, "ok")
let multi: [String: Any] = ["messages": [message(from: "a@example.com, b@example.com", id: "<m@x>")]]
check(R.replyTarget(thread: multi, accountEmail: "me@example.com", fallbackFrom: nil, fallbackSubject: nil) == nil, "refuses ambiguous recipient list")

// MIME + base64url.
let mime = R.replyMIME(from: "me@example.com", target: target!, text: "Thanks!\nSee you.", signatureHTML: "<p>-- Jason</p>",
                       messageIdDomain: "example.com", now: Date(timeIntervalSince1970: 1_700_000_000),
                       uuid: UUID(uuidString: "00000000-0000-0000-0000-000000000001")!)
check(mime.contains("From: me@example.com\r\n"), "from header")
check(mime.contains("To: alex@example.com\r\n"), "to header")
check(mime.contains("Subject: Re: Plan\r\n"), "subject header")
check(mime.contains("In-Reply-To: <1@x>\r\n"), "in-reply-to header")
check(mime.contains("References: <1@x>\r\n"), "references header")
check(mime.contains("Date: Tue, 14 Nov 2023 22:13:20 GMT\r\n"), "date header: \(mime.prefix(200))")
check(mime.contains("multipart/alternative"), "alternative body")
check(!mime.contains("\n\n--"), "no bare LF blank lines")
let raw = R.base64URL(mime)
check(!raw.contains("+") && !raw.contains("/") && !raw.contains("="), "base64url alphabet and no padding")
check(decodeBase64URL(raw) == mime, "base64url round trip")

// Notification payload context (Swift-posted and Capacitor-posted).
let swiftInfo: [AnyHashable: Any] = ["accountId": "a", "threadId": "t", "cap_extra": ["accountId": "a", "threadId": "t", "fromAddress": "f@x", "subject": "S"]]
check(R.context(from: swiftInfo)?.fromAddress == "f@x", "cap_extra context")
check(R.context(from: ["accountId": "a", "threadId": "t"])?.threadId == "t", "top-level context")
check(R.context(from: ["accountId": "a"]) == nil, "digest/batch notifications have no thread")
check(R.context(from: [:]) == nil, "empty")
check(R.openContext(from: swiftInfo)?["fromAddress"] == "f@x", "tap reads cap_extra context")
check(R.openContext(from: ["cap_extra": ["accountId": "second"]]) == ["accountId": "second"], "batch tap preserves mailbox")
check(R.openContext(from: ["accountId": "second", "threadId": "t"]) == ["accountId": "second", "threadId": "t"], "tap reads top-level context")
check(R.openContext(from: ["cap_extra": ["subject": "No target"]]) == nil, "tap requires a mailbox or thread")

// Pending actions survive a JSON round trip (they live in a file across launches).
let pending = PendingNotificationAction(id: "1", action: .markRead, accountId: "a", threadId: "t", fromAddress: nil, subject: "S",
                                        replyText: nil, notificationId: "n", title: "T", subtitle: nil, body: "B",
                                        created: Date(timeIntervalSince1970: 1000), inFlightUntil: nil)
let data = try! JSONEncoder().encode(pending)
check(try! JSONDecoder().decode(PendingNotificationAction.self, from: data) == pending, "pending round trip")
check(String(decoding: data, as: UTF8.self).contains("\"mark_read\""), "stable action raw value shared with JS")

typealias S = MailNotificationSummary
let now = Date(timeIntervalSince1970: 100)
check(S.generationDeadline(endingBy: now.addingTimeInterval(60), now: now) == now.addingTimeInterval(30),
      "generation has a 30-second deadline when the background window permits it")
check(S.generationDeadline(endingBy: now.addingTimeInterval(8), now: now) == now.addingTimeInterval(6),
      "leave time to deliver the fallback within the background window")

func gmailPart(_ mime: String, _ text: String, filename: String = "") -> [String: Any] {
    ["mimeType": mime, "filename": filename, "body": ["data": R.base64URL(text)]]
}
let message: [String: Any] = ["mimeType": "multipart/mixed", "parts": [
    gmailPart("text/plain", "Attachment text", filename: "agenda.txt"),
    ["mimeType": "multipart/alternative", "parts": [
        gmailPart("text/html", "<p>HTML alternative</p>"),
        gmailPart("text/plain", "You received this email because you subscribed.\nFair starts Friday.\n--\nOffice"),
    ]],
]]
check(S.gmailBody(message) == "Fair starts Friday.", "prefer authored Gmail text and ignore attachments and boilerplate")
check(S.decodeHtmlEntities("I&#39;ll bring &#x1f4dd; &amp; &lt;notes&gt;. Literal: &amp;#39;") ==
      "I'll bring 📝 & <notes>. Literal: &#39;", "decode Gmail snippet entities once")
let html = "<head><title>Ignored</title></head><div>Bring&nbsp;a waiver.</div><blockquote>Old reply</blockquote>"
check(S.gmailBody(gmailPart("text/html", html)) == "Bring a waiver.", "Gmail falls back to HTML text")
check(S.providerBody(["bodyContent": html, "bodyContentType": "html"], provider: "msgraph") == "Bring a waiver.",
      "Graph HTML extracts the message text")
check(S.providerBody(["body_text": "Fair starts Friday."], provider: "imap") == "Fair starts Friday.",
      "IMAP uses downloaded plain text")

let completed = await S.result(before: Date().addingTimeInterval(2)) { "Summary" }
check(completed == "Summary", "completed inference returns its summary")
let timedOut = await S.result(before: Date().addingTimeInterval(0.02)) {
    try? await Task.sleep(for: .seconds(1))
    return "Too late"
}
check(timedOut == nil, "late inference yields the fallback")

// Multi-backend notification action rules (IMAP, MS Graph, EWS)
let bgRef = R.parseImapMessageRef("imap:INBOX:42", accountId: "acc-1")
check(bgRef == R.ImapMessageRef(folder: "INBOX", uid: 42), "parses background imap:folder:uid ref")
let dbRef = R.parseImapMessageRef("imap-acc-1-Work/Sub-Folder-123", accountId: "acc-1")
check(dbRef == R.ImapMessageRef(folder: "Work/Sub-Folder", uid: 123), "parses local DB imap-account-folder-uid ref")
check(R.parseImapMessageRef("imap-other-INBOX-12", accountId: "acc-1") == nil, "rejects mismatched account prefix")

let localReply = R.replyTarget(
    lastMessage: [
        "from_address": "Bob <bob@example.com>",
        "subject": "Status",
        "message_id_header": "<m2@example.com>",
        "references_header": "<m1@example.com>",
    ],
    fallbackFrom: "fallback@example.com",
    fallbackSubject: "Fallback"
)
check(localReply?.recipient == "bob@example.com", "local DB reply target uses from_address")
check(localReply?.subject == "Re: Status", "local DB reply target prefixes Re:")
check(localReply?.references == "<m1@example.com> <m2@example.com>", "local DB reply target chains References")

let ctxWithMsg = R.context(from: ["cap_extra": ["accountId": "a1", "threadId": "t1", "messageId": "m1"]])
check(ctxWithMsg?.messageId == "m1", "notification context preserves messageId")

check(R.matchesThreadNotification(userInfo: ["cap_extra": ["accountId": "a1", "threadId": "t1"]], accountId: "a1", threadId: "t1"), "matches delivered notification by threadId")
check(R.matchesThreadNotification(userInfo: ["accountId": "a1", "threadId": "imap-a1-INBOX-42", "messageId": "imap-a1-INBOX-42"], accountId: "a1", threadId: "conv-1", messageIds: ["imap-a1-INBOX-42"]), "matches IMAP notification by messageId")
check(!R.matchesThreadNotification(userInfo: ["cap_extra": ["accountId": "a2", "threadId": "t1"]], accountId: "a1", threadId: "t1"), "does not match different accountId")
check(!R.matchesThreadNotification(userInfo: ["cap_extra": ["accountId": "a1", "threadId": "t2"]], accountId: "a1", threadId: "t1", messageIds: ["m1"]), "does not match different threadId or messageId")
check(!R.matchesThreadNotification(userInfo: ["accountId": "a1"], accountId: "a1", threadId: "t1"), "does not match batch notification without threadId")

check(R.isSidecarFolder(".metadata"), "matches root .metadata folder")
check(R.isSidecarFolder("Folders/.metadata"), "matches Proton Folders/.metadata folder")
check(!R.isSidecarFolder("INBOX"), "does not match INBOX as sidecar")
let sidecar = R.buildSidecarEmail(from: "me@example.com", conversationId: "t-9", personalLabels: ["archive"], now: Date(timeIntervalSince1970: 1_704_067_200))
check(sidecar.contains("Subject: SuperMail-Personal-Metadata: t-9\r\n"), "sidecar email sets subject")
check(sidecar.contains("\"personalLabels\":[\"archive\"]"), "sidecar email embeds personalLabels")

// Concurrent rules access stress check
let concurrentOk = await withTaskGroup(of: Bool.self) { group in
    for i in 0..<16 {
        group.addTask {
            let ref = R.parseImapMessageRef("imap:INBOX:\(i + 1)", accountId: "acc-\(i)")
            let email = R.buildSidecarEmail(from: "me@example.com", conversationId: "t-\(i)", personalLabels: ["archive"])
            return ref?.uid == i + 1 && email.contains("t-\(i)")
        }
    }
    var all = true
    for await ok in group { all = all && ok }
    return all
}
check(concurrentOk, "concurrent rules helpers are thread-safe")

if failures == 0 { print("iOS notification rules: all checks passed") } else { print("\(failures) check(s) failed"); exit(1) }
