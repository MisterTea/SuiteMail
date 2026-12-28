package com.suitemail.app;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Base64;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Pure rules for Android background notification actions (Archive / Mark as read / Reply).
 * Mirrors iOS NotificationActionRules.swift and src/services/notifications/notificationManager.ts.
 */
final class NotificationActionRules {
    static final long MAX_PENDING_AGE_MS = 7L * 24L * 60L * 60L * 1000L;
    static final long BACKGROUND_TOAST_WINDOW_MS = 15_000L;

    static final class ImapMessageRef {
        final String folder;
        final int uid;

        ImapMessageRef(String folder, int uid) {
            this.folder = folder;
            this.uid = uid;
        }
    }

    static final class ReplyTarget {
        final String recipient;
        final String subject;
        final String inReplyTo;
        final String references;

        ReplyTarget(String recipient, String subject, String inReplyTo, String references) {
            this.recipient = recipient;
            this.subject = subject;
            this.inReplyTo = inReplyTo;
            this.references = references;
        }
    }

    static final class UnsubscribeTarget {
        final String httpUrl;
        final String mailtoAddress;
        final boolean hasOneClick;

        UnsubscribeTarget(String httpUrl, String mailtoAddress, boolean hasOneClick) {
            this.httpUrl = httpUrl;
            this.mailtoAddress = mailtoAddress;
            this.hasOneClick = hasOneClick;
        }

        boolean hasActionableTarget() {
            return (httpUrl != null && isSafeUnsubscribeUrl(httpUrl)) || mailtoAddress != null;
        }

        boolean canRunOneClickPost() {
            return hasOneClick && httpUrl != null && isSafeUnsubscribeUrl(httpUrl);
        }

        boolean requiresBrowserOnly() {
            return !canRunOneClickPost() && mailtoAddress == null && httpUrl != null && isSafeUnsubscribeUrl(httpUrl);
        }
    }

    private static final Pattern UNSUB_HTTP_PATTERN = Pattern.compile("<(https?://[^>]+)>", Pattern.CASE_INSENSITIVE);
    private static final Pattern UNSUB_MAILTO_PATTERN = Pattern.compile("<mailto:([^>]+)>", Pattern.CASE_INSENSITIVE);
    private static final Pattern IPV4_PATTERN = Pattern.compile("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$");

    static UnsubscribeTarget parseUnsubscribe(String listUnsubscribe, String listUnsubscribePost) {
        if (listUnsubscribe == null || listUnsubscribe.trim().isEmpty()) {
            return new UnsubscribeTarget(null, null, false);
        }
        Matcher httpMatcher = UNSUB_HTTP_PATTERN.matcher(listUnsubscribe);
        String httpUrl = httpMatcher.find() ? httpMatcher.group(1).trim() : null;
        Matcher mailtoMatcher = UNSUB_MAILTO_PATTERN.matcher(listUnsubscribe);
        String mailtoAddress = mailtoMatcher.find() ? mailtoMatcher.group(1).trim() : null;
        if (mailtoAddress != null && mailtoAddress.isEmpty()) mailtoAddress = null;
        boolean hasOneClick = listUnsubscribePost != null
            && listUnsubscribePost.toLowerCase(Locale.US).contains("list-unsubscribe=one-click");
        return new UnsubscribeTarget(httpUrl, mailtoAddress, hasOneClick);
    }

    /**
     * Validate an unsubscribe URL against RFC 8058 §3.1 and SSRF protections:
     * HTTPS only and no loopback, link-local, or private RFC 1918 / ULA addresses.
     */
    static boolean isSafeUnsubscribeUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        URI uri;
        try {
            uri = URI.create(rawUrl.trim());
        } catch (IllegalArgumentException invalid) {
            return false;
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return false;
        host = host.replaceAll("^\\[|\\]$", "").toLowerCase(Locale.US);
        if (host.equals("localhost") || host.endsWith(".localhost")
                || host.equals("0.0.0.0") || host.equals("::") || host.equals("::1")) {
            return false;
        }
        Matcher ipv4 = IPV4_PATTERN.matcher(host);
        if (ipv4.matches()) {
            int a = Integer.parseInt(ipv4.group(1));
            int b = Integer.parseInt(ipv4.group(2));
            if (a == 0 || a == 10 || a == 127
                    || (a == 169 && b == 254)
                    || (a == 172 && b >= 16 && b <= 31)
                    || (a == 192 && b == 168)
                    || (a == 100 && b >= 64 && b <= 127)) {
                return false;
            }
        }
        if (host.contains(":")) {
            if (host.startsWith("fc") || host.startsWith("fd")
                    || host.startsWith("fe8") || host.startsWith("fe9")
                    || host.startsWith("fea") || host.startsWith("feb")
                    || host.startsWith("::ffff:")) {
                return false;
            }
        }
        return true;
    }

    static String[] parseMailtoUnsubscribe(String mailtoAddress) {
        if (mailtoAddress == null || mailtoAddress.trim().isEmpty()) return null;
        int q = mailtoAddress.indexOf('?');
        String to = (q >= 0 ? mailtoAddress.substring(0, q) : mailtoAddress).trim();
        to = sanitizeHeaderValue(to);
        if (to.isEmpty() || to.contains(",") || !to.contains("@")) return null;
        String subject = "unsubscribe";
        if (q >= 0 && q + 1 < mailtoAddress.length()) {
            String query = mailtoAddress.substring(q + 1);
            for (String param : query.split("&")) {
                int eq = param.indexOf('=');
                if (eq > 0 && "subject".equalsIgnoreCase(param.substring(0, eq))) {
                    try {
                        String decoded = java.net.URLDecoder.decode(param.substring(eq + 1), StandardCharsets.UTF_8.name());
                        String clean = sanitizeHeaderValue(decoded);
                        if (!clean.isEmpty()) subject = clean;
                    } catch (Exception ignored) {}
                    break;
                }
            }
        }
        return new String[]{to, subject};
    }

    private NotificationActionRules() {}

    static String labelToRemove(String action) {
        if ("archive".equals(action)) return "INBOX";
        if ("mark_read".equals(action)) return "UNREAD";
        return null;
    }

    /**
     * Classifies an HTTP status from Gmail. A send that may have reached Gmail is never "queued"
     * because retrying it later could deliver the reply twice.
     */
    static String outcomeForHttpStatus(int status, boolean isSend) {
        if (status >= 200 && status < 300) return MailNotifications.TOAST_OUTCOME_SUCCESS;
        if (status == 429 || status == 408 || (status >= 500 && status < 600)) {
            return isSend ? MailNotifications.TOAST_OUTCOME_FAILED : MailNotifications.TOAST_OUTCOME_QUEUED;
        }
        return MailNotifications.TOAST_OUTCOME_FAILED;
    }

    /** Only show a background toast when the action finishes shortly after the user tapped it. */
    static boolean shouldShowBackgroundToast(long createdAtMs, long nowMs) {
        return createdAtMs > 0L && nowMs >= createdAtMs && (nowMs - createdAtMs) <= BACKGROUND_TOAST_WINDOW_MS;
    }

    /**
     * Parses either local DB IMAP message IDs (`imap-<accountId>-<folder>-<uid>`) or background
     * notification IDs (`imap:<folder>:<uid>`).
     */
    static ImapMessageRef parseImapMessageRef(String id, String accountId) {
        if (id == null || id.isEmpty()) return null;
        if (id.startsWith("imap:")) {
            int lastColon = id.lastIndexOf(':');
            if (lastColon <= 5) return null;
            String folder = id.substring(5, lastColon);
            int uid = parsePositiveInt(id.substring(lastColon + 1));
            return (!folder.isEmpty() && uid > 0) ? new ImapMessageRef(folder, uid) : null;
        }
        if (accountId != null && !accountId.isEmpty()) {
            String prefix = "imap-" + accountId + "-";
            if (id.startsWith(prefix)) {
                String remainder = id.substring(prefix.length());
                int lastDash = remainder.lastIndexOf('-');
                if (lastDash <= 0) return null;
                String folder = remainder.substring(0, lastDash);
                int uid = parsePositiveInt(remainder.substring(lastDash + 1));
                return (!folder.isEmpty() && uid > 0) ? new ImapMessageRef(folder, uid) : null;
            }
        }
        return null;
    }

    private static int parsePositiveInt(String raw) {
        try {
            int value = Integer.parseInt(raw);
            return value > 0 ? value : -1;
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    /**
     * Removes a Gmail label (e.g. "UNREAD" or "INBOX") from every message in a cached
     * BackgroundMailStore thread payload. Returns true if anything changed.
     */
    static boolean removeLabelFromCachedThread(JSONObject thread, String labelId) {
        if (thread == null || labelId == null || labelId.isEmpty()) return false;
        JSONArray messages = thread.optJSONArray("messages");
        if (messages == null) return false;
        boolean changed = false;
        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null) continue;
            JSONArray labels = message.optJSONArray("labelIds");
            if (labels == null) continue;
            JSONArray filtered = new JSONArray();
            boolean msgChanged = false;
            for (int j = 0; j < labels.length(); j++) {
                String current = labels.optString(j, "");
                if (labelId.equals(current)) {
                    msgChanged = true;
                } else {
                    filtered.put(labels.opt(j));
                }
            }
            if (msgChanged) {
                try {
                    message.put("labelIds", filtered);
                    changed = true;
                } catch (Exception ignored) {}
            }
        }
        return changed;
    }

    static String extractAddress(String header) {
        if (header == null) return "";
        String trimmed = header.trim();
        int lt = trimmed.lastIndexOf('<');
        int gt = trimmed.lastIndexOf('>');
        if (lt >= 0 && gt > lt) {
            return trimmed.substring(lt + 1, gt).trim();
        }
        return trimmed;
    }

    static String sanitizeHeaderValue(String value) {
        if (value == null) return "";
        return value.replaceAll("[\\r\\n]+", " ").trim();
    }

    static String replySubject(String subject) {
        String clean = sanitizeHeaderValue(subject);
        if (clean.toLowerCase(Locale.US).startsWith("re:")) return clean;
        return "Re: " + clean;
    }

    static String encodeHeaderValue(String value) {
        boolean ascii = true;
        for (int i = 0; i < value.length(); i++) {
            if (value.charAt(i) > 0x7F) {
                ascii = false;
                break;
            }
        }
        if (ascii) return value;
        return "=?UTF-8?B?" + Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8)) + "?=";
    }

    static String escapeHtml(String text) {
        return text
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;");
    }

    static String replyHtml(String text, String signatureHtml) {
        String escaped = escapeHtml(text).replace("\r\n", "\n").replace("\n", "<br>");
        StringBuilder html = new StringBuilder("<p>").append(escaped).append("</p>");
        if (signatureHtml != null && !signatureHtml.isEmpty()) {
            html.append("<div style=\"margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px\">")
                .append(signatureHtml)
                .append("</div>");
        }
        return html.toString();
    }

    static ReplyTarget replyTarget(JSONObject thread, String accountEmail, String fallbackFrom, String fallbackSubject) {
        JSONArray messages = thread != null ? thread.optJSONArray("messages") : null;
        JSONObject chosen = null;
        if (messages != null && messages.length() > 0) {
            for (int i = messages.length() - 1; i >= 0; i--) {
                JSONObject candidate = messages.optJSONObject(i);
                if (candidate != null && !isSentByAccount(candidate, accountEmail)) {
                    chosen = candidate;
                    break;
                }
            }
            if (chosen == null) {
                chosen = messages.optJSONObject(messages.length() - 1);
            }
        }

        String recipient = "";
        if (chosen != null) {
            String replyTo = header(chosen, "Reply-To");
            String from = header(chosen, "From");
            recipient = extractAddress(!replyTo.isEmpty() ? replyTo : from);
        }
        if (recipient.isEmpty() && fallbackFrom != null) {
            recipient = extractAddress(fallbackFrom);
        }
        recipient = sanitizeHeaderValue(recipient);
        if (recipient.isEmpty() || recipient.contains(",") || !recipient.contains("@")) {
            return null;
        }

        String rawSubject = chosen != null ? header(chosen, "Subject") : "";
        if (rawSubject.isEmpty() && fallbackSubject != null) rawSubject = fallbackSubject;

        String messageId = chosen != null ? sanitizeHeaderValue(header(chosen, "Message-ID")) : "";
        if (messageId.isEmpty()) messageId = null;

        String previousRefs = chosen != null ? sanitizeHeaderValue(header(chosen, "References")) : "";
        String references;
        if (!previousRefs.isEmpty() && messageId != null) {
            references = previousRefs + " " + messageId;
        } else if (!previousRefs.isEmpty()) {
            references = previousRefs;
        } else {
            references = messageId;
        }

        return new ReplyTarget(recipient, replySubject(rawSubject), messageId, references);
    }

    private static boolean isSentByAccount(JSONObject message, String accountEmail) {
        JSONArray labels = message.optJSONArray("labelIds");
        if (labels != null) {
            for (int i = 0; i < labels.length(); i++) {
                if ("SENT".equals(labels.optString(i, ""))) return true;
            }
        }
        if (accountEmail == null || accountEmail.isEmpty()) return false;
        String from = extractAddress(header(message, "From"));
        return !from.isEmpty() && from.equalsIgnoreCase(accountEmail.trim());
    }

    private static String header(JSONObject message, String name) {
        JSONObject payload = message.optJSONObject("payload");
        if (payload == null) return "";
        JSONArray headers = payload.optJSONArray("headers");
        if (headers == null) return "";
        for (int i = 0; i < headers.length(); i++) {
            JSONObject h = headers.optJSONObject(i);
            if (h != null && name.equalsIgnoreCase(h.optString("name", ""))) {
                return h.optString("value", "");
            }
        }
        return "";
    }

    static String buildReplyMime(
        String from,
        ReplyTarget target,
        String text,
        String signatureHtml,
        String messageIdDomain,
        long nowMs,
        String uuid
    ) {
        String boundary = "----=_Alt_" + uuid.replace("-", "");
        SimpleDateFormat fmt = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));

        StringBuilder sb = new StringBuilder();
        sb.append("From: ").append(sanitizeHeaderValue(from)).append("\r\n");
        sb.append("To: ").append(target.recipient).append("\r\n");
        sb.append("Date: ").append(fmt.format(new Date(nowMs))).append("\r\n");
        sb.append("Message-ID: <").append(uuid.toLowerCase(Locale.US)).append("@")
            .append(sanitizeHeaderValue(messageIdDomain)).append(">\r\n");
        sb.append("Subject: ").append(encodeHeaderValue(target.subject)).append("\r\n");
        sb.append("MIME-Version: 1.0\r\n");
        if (target.inReplyTo != null && !target.inReplyTo.isEmpty()) {
            sb.append("In-Reply-To: ").append(target.inReplyTo).append("\r\n");
        }
        if (target.references != null && !target.references.isEmpty()) {
            sb.append("References: ").append(target.references).append("\r\n");
        }
        sb.append("Content-Type: multipart/alternative; boundary=\"").append(boundary).append("\"\r\n\r\n");

        String plain = text;
        if (signatureHtml != null && !signatureHtml.isEmpty()) {
            String stripped = signatureHtml.replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim();
            if (!stripped.isEmpty()) plain = plain + "\n\n" + stripped;
        }
        String html = replyHtml(text, signatureHtml);

        Base64.Encoder mimeEncoder = Base64.getMimeEncoder(76, new byte[]{'\r', '\n'});
        sb.append("--").append(boundary).append("\r\n");
        sb.append("Content-Type: text/plain; charset=UTF-8\r\n");
        sb.append("Content-Transfer-Encoding: base64\r\n\r\n");
        sb.append(mimeEncoder.encodeToString(plain.getBytes(StandardCharsets.UTF_8))).append("\r\n\r\n");
        sb.append("--").append(boundary).append("\r\n");
        sb.append("Content-Type: text/html; charset=UTF-8\r\n");
        sb.append("Content-Transfer-Encoding: base64\r\n\r\n");
        sb.append(mimeEncoder.encodeToString(html.getBytes(StandardCharsets.UTF_8))).append("\r\n\r\n");
        sb.append("--").append(boundary).append("--\r\n");
        return sb.toString();
    }

    static String base64Url(String input) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(input.getBytes(StandardCharsets.UTF_8));
    }

    /** Builds a ReplyTarget from a local DB `messages` row (if available) or notification context fallback. */
    static ReplyTarget replyTargetFromDbOrContext(JSONObject lastMessage, String fallbackFrom, String fallbackSubject) {
        String recipient = "";
        if (lastMessage != null) {
            String replyTo = lastMessage.optString("reply_to", "");
            String from = lastMessage.optString("from_address", "");
            recipient = extractAddress(!replyTo.isEmpty() ? replyTo : from);
        }
        if (recipient.isEmpty() && fallbackFrom != null) {
            recipient = extractAddress(fallbackFrom);
        }
        recipient = sanitizeHeaderValue(recipient);
        if (recipient.isEmpty() || recipient.contains(",") || !recipient.contains("@")) {
            return null;
        }

        String rawSubject = lastMessage != null ? lastMessage.optString("subject", "") : "";
        if (rawSubject.isEmpty() && fallbackSubject != null) rawSubject = fallbackSubject;

        String messageId = lastMessage != null ? sanitizeHeaderValue(lastMessage.optString("message_id_header", "")) : "";
        if (messageId.isEmpty()) messageId = null;

        String previousRefs = lastMessage != null ? sanitizeHeaderValue(lastMessage.optString("references_header", "")) : "";
        String references;
        if (!previousRefs.isEmpty() && messageId != null) {
            references = previousRefs + " " + messageId;
        } else if (!previousRefs.isEmpty()) {
            references = previousRefs;
        } else {
            references = messageId;
        }
        return new ReplyTarget(recipient, replySubject(rawSubject), messageId, references);
    }

    static boolean isSidecarFolder(String nameOrPath) {
        if (nameOrPath == null || nameOrPath.isEmpty()) return false;
        String lower = nameOrPath.trim().toLowerCase(Locale.US);
        return ".metadata".equals(lower) || lower.endsWith("/.metadata") || lower.endsWith("..metadata");
    }

    /** Formats a `.metadata` IMAP sidecar email matching `metadataSidecarSync.ts`. */
    static String buildSidecarEmail(String fromEmail, String conversationId, List<String> personalLabels, long nowMs) {
        JSONArray labelsJson = new JSONArray();
        if (personalLabels != null) {
            for (String label : personalLabels) labelsJson.put(label);
        }
        JSONObject payload = new JSONObject();
        try {
            payload.put("conversationId", conversationId);
            payload.put("targetId", conversationId);
            payload.put("type", "personal");
            payload.put("updatedAt", nowMs);
            payload.put("personalLabels", labelsJson);
        } catch (Exception ignored) {}

        SimpleDateFormat fmt = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        String cleanEmail = sanitizeHeaderValue(fromEmail);
        String cleanConv = sanitizeHeaderValue(conversationId);
        return "From: <" + cleanEmail + ">\r\n"
            + "To: <" + cleanEmail + ">\r\n"
            + "Subject: SuperMail-Personal-Metadata: " + cleanConv + "\r\n"
            + "Date: " + fmt.format(new Date(nowMs)) + "\r\n"
            + "Message-ID: <metadata-" + cleanConv + "-" + nowMs + "@supermail.local>\r\n"
            + "X-SuperMail-Sidecar: true\r\n"
            + "X-SuperMail-Metadata-Scope: personal\r\n"
            + "X-SuperMail-Conversation-Id: " + cleanConv + "\r\n"
            + "MIME-Version: 1.0\r\n"
            + "Content-Type: text/plain; charset=utf-8\r\n"
            + "Content-Transfer-Encoding: 8bit\r\n\r\n"
            + payload.toString();
    }
}
