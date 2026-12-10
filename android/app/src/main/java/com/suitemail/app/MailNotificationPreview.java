package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.nodes.Node;
import org.jsoup.nodes.TextNode;
import org.jsoup.parser.Parser;
import org.jsoup.select.NodeTraversor;
import org.jsoup.select.NodeVisitor;
import java.nio.charset.StandardCharsets;
import java.text.BreakIterator;
import java.util.Base64;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class MailNotificationPreview {
    private static final int MAX_BODY_LENGTH = 12_000;
    private static final int MAX_HTML_LENGTH = 150_000;
    private static final int MAX_PREVIEW_LENGTH = 160;
    private static final String NON_CONTENT_SELECTOR =
        "head, style, script, noscript, template, title, svg, iframe, object, embed, "
            + "blockquote, .quoted-message, .gmail_quote, .gmail_attr, .yahoo_quoted, "
            + ".protonmail_quote, .moz-cite-prefix, #divRplyFwdMsg, "
            + "[hidden], [aria-hidden=true]";
    private static final Pattern HIDDEN_STYLE = Pattern.compile(
        "(?i)(?:^|;)\\s*(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)\\b");
    private static final Pattern INVISIBLE_CHARS = Pattern.compile(
        "[\\u00AD\\u034F\\u200B-\\u200D\\u2060\\uFEFF\\uFFFC]");
    private static final Pattern HORIZONTAL_WHITESPACE = Pattern.compile("[\\t\\u00A0\\r\\n\\f ]+");
    private static final Set<String> BLOCK_TAGS = Set.of(
        "address", "article", "aside", "dd", "div", "dl", "dt", "fieldset", "figcaption",
        "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
        "li", "main", "nav", "ol", "p", "pre", "section", "table", "tr", "ul");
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
        String plain = gmailPart(payload, "text/plain", MAX_BODY_LENGTH);
        return plain.trim().isEmpty() ? htmlBody(gmailPart(payload, "text/html", MAX_HTML_LENGTH)) : plain;
    }

    private static String gmailPart(JSONObject part, String mimeType, int maxDecodedBytes) {
        if (part == null || !part.optString("filename", "").isEmpty()) return "";
        String type = part.optString("mimeType", "");
        if (mimeType.equalsIgnoreCase(type)) {
            JSONObject body = part.optJSONObject("body");
            String data = body == null ? "" : body.optString("data", "");
            // Decode only the prefix needed for a notification, on a complete base64 block.
            int limit = Math.min(data.length(), maxDecodedBytes * 4 / 3);
            if (limit < data.length()) limit &= ~3;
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
            String text = gmailPart(parts.optJSONObject(i), mimeType, maxDecodedBytes);
            if (!text.trim().isEmpty()) return text;
        }
        return "";
    }

    static String htmlBody(String html) {
        if (html == null || html.isEmpty()) return "";
        String prefix = limitPrefix(html, MAX_HTML_LENGTH);
        Document doc = Jsoup.parse(prefix);
        doc.select(NON_CONTENT_SELECTOR).remove();
        for (Element element : doc.select("[style]")) {
            if (element.hasParent() && HIDDEN_STYLE.matcher(element.attr("style")).find()) {
                element.remove();
            }
        }
        Element body = doc.body();
        StringBuilder out = new StringBuilder();
        NodeTraversor.traverse(new NodeVisitor() {
            @Override
            public void head(Node node, int depth) {
                if (node instanceof TextNode textNode) {
                    String text = INVISIBLE_CHARS.matcher(textNode.getWholeText()).replaceAll("");
                    text = HORIZONTAL_WHITESPACE.matcher(text).replaceAll(" ");
                    if (text.isEmpty()) return;
                    if (text.equals(" ")) {
                        if (out.length() > 0) {
                            char last = out.charAt(out.length() - 1);
                            if (last != ' ' && last != '\n') out.append(' ');
                        }
                        return;
                    }
                    if (text.charAt(0) == ' ' && (out.length() == 0
                            || out.charAt(out.length() - 1) == ' ' || out.charAt(out.length() - 1) == '\n')) {
                        text = text.substring(1);
                    }
                    out.append(text);
                } else if (node instanceof Element el && "br".equals(el.normalName())) {
                    appendNewline(out);
                }
            }

            @Override
            public void tail(Node node, int depth) {
                if (!(node instanceof Element el)) return;
                String tag = el.normalName();
                if (BLOCK_TAGS.contains(tag)) {
                    appendNewline(out);
                } else if ("td".equals(tag) || "th".equals(tag)) {
                    if (out.length() > 0) {
                        char last = out.charAt(out.length() - 1);
                        if (last != ' ' && last != '\n') out.append(' ');
                    }
                }
            }
        }, body);
        return limitPrefix(out.toString().trim(), MAX_BODY_LENGTH);
    }

    private static void appendNewline(StringBuilder out) {
        while (out.length() > 0 && out.charAt(out.length() - 1) == ' ') {
            out.setLength(out.length() - 1);
        }
        if (out.length() > 0 && out.charAt(out.length() - 1) != '\n') {
            out.append('\n');
        }
    }

    static String gmailSnippet(String snippet) {
        if (snippet == null) return "";
        if (!snippet.contains("&")) return snippet;
        return Parser.unescapeEntities(snippet, false).replaceAll("\\s+", " ").trim();
    }
}
