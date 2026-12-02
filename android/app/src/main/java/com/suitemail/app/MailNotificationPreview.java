package com.suitemail.app;

import android.text.Html;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.text.BreakIterator;
import java.util.Base64;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class MailNotificationPreview {
    private static final int MAX_BODY_LENGTH = 12_000;
    private static final int MAX_PREVIEW_LENGTH = 160;
    private static final Pattern QUOTED_HISTORY = Pattern.compile(
        "(?i)^(?:On .+ wrote:|-----\\s*(?:Original|Forwarded) Message\\s*-----|Begin forwarded message:|--)$");
    private static final Pattern BOILERPLATE = Pattern.compile(
        "(?i)^(?:(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\\b.{0,60}[!,.:]?|"
            + "(?:view|read) (?:this|the email|in browser)\\b.*|.*\\bunsubscribe\\b.*)$");
    private static final Pattern HAS_TEXT = Pattern.compile("[\\p{L}\\p{N}]");
    private static final Pattern SENTENCE_END = Pattern.compile("[.!?…][\\p{Pe}\\p{Pf}\"']*$");

    private MailNotificationPreview() {}

    // Select a sentence when model inference is disabled or unavailable.
    static String summarize(String subject, String text) {
        if (text.trim().isEmpty()) return "";
        Set<String> subjectWords = keywords(subject);
        BreakIterator sentences = BreakIterator.getSentenceInstance();
        String best = "";
        int bestScore = Integer.MIN_VALUE;
        for (String line : text.substring(0, Math.min(MAX_BODY_LENGTH, text.length())).split("\\R")) {
            String trimmed = line.trim();
            if (isQuotedHistory(trimmed)) break;
            if (trimmed.startsWith(">")) continue;
            sentences.setText(trimmed);
            int start = sentences.first();
            for (int end = sentences.next(); end != BreakIterator.DONE; start = end, end = sentences.next()) {
                String sentence = trimmed.substring(start, end).replaceAll("\\s+", " ").trim();
                if (!HAS_TEXT.matcher(sentence).find() || sentence.equalsIgnoreCase(subject)
                        || BOILERPLATE.matcher(sentence).matches()) continue;
                Set<String> words = keywords(sentence);
                words.retainAll(subjectWords);
                int score = Math.min(words.size(), 4) * 2;
                if (SENTENCE_END.matcher(sentence).find()) score += 5;
                if (sentence.length() >= 40 && sentence.length() <= MAX_PREVIEW_LENGTH) score += 3;
                if (score > bestScore) {
                    best = sentence;
                    bestScore = score;
                }
            }
        }
        return limit(best, MAX_PREVIEW_LENGTH);
    }

    static boolean isQuotedHistory(String line) {
        return QUOTED_HISTORY.matcher(line).matches();
    }

    static String limit(String text, int maxLength) {
        if (text.length() <= maxLength) return text;
        int limit = maxLength - 1;
        int breakAt = text.lastIndexOf(' ', limit);
        int end = breakAt >= limit / 2 ? breakAt : limit;
        return limitPrefix(text, end) + "…";
    }

    static String limitPrefix(String text, int limit) {
        if (text.length() <= limit) return text;
        int end = Character.isHighSurrogate(text.charAt(limit - 1)) ? limit - 1 : limit;
        return text.substring(0, end);
    }

    private static Set<String> keywords(String text) {
        Set<String> words = new HashSet<>();
        for (String word : text.toLowerCase(Locale.ROOT).split("[^\\p{L}\\p{N}]+")) {
            if (word.length() >= 4) words.add(word);
        }
        return words;
    }

    static String gmailBody(JSONObject payload) {
        String plain = gmailPart(payload, "text/plain");
        return plain.trim().isEmpty() ? htmlBody(gmailPart(payload, "text/html")) : plain;
    }

    private static String gmailPart(JSONObject part, String mimeType) {
        if (part == null || !part.optString("filename", "").isEmpty()) return "";
        String type = part.optString("mimeType", "");
        if (mimeType.equalsIgnoreCase(type)) {
            JSONObject body = part.optJSONObject("body");
            String data = body == null ? "" : body.optString("data", "");
            // Decode only the prefix needed for a notification, on a complete base64 block.
            int limit = Math.min(data.length(), MAX_BODY_LENGTH * 4 / 3);
            try {
                return new String(Base64.getUrlDecoder().decode(data.substring(0, limit)), StandardCharsets.UTF_8);
            } catch (IllegalArgumentException malformed) {
                return "";
            }
        }
        if (!type.isEmpty() && !type.startsWith("multipart/")) return "";
        JSONArray parts = part.optJSONArray("parts");
        if (parts == null) return "";
        for (int i = 0; i < parts.length(); i++) {
            String text = gmailPart(parts.optJSONObject(i), mimeType);
            if (!text.trim().isEmpty()) return text;
        }
        return "";
    }

    static String htmlBody(String html) {
        if (html.isEmpty()) return "";
        String prefix = html.substring(0, Math.min(MAX_BODY_LENGTH, html.length()));
        String content = prefix.replaceAll("(?is)<(head|style|script|blockquote)\\b[^>]*>.*?(?:</\\1\\s*>|\\z)", "");
        return Html.fromHtml(content, Html.FROM_HTML_MODE_LEGACY).toString();
    }

    static String gmailSnippet(String snippet) {
        if (!snippet.contains("&")) return snippet;
        return Html.fromHtml(snippet.replace("<", "&lt;").replace(">", "&gt;"), Html.FROM_HTML_MODE_LEGACY)
            .toString().replaceAll("\\s+", " ").trim();
    }
}
