package com.suitemail.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class MailNotificationPreviewTest {
    @Test
    public void extractsPlainTextFromHtmlWithLargeStyleHeader() {
        String largeCss = "body { color: #333; }\n".repeat(800); // > 16 KB
        String html = "<html><head><style>" + largeCss + "</style></head>"
            + "<body><p>Your package arrives tomorrow at 2 PM.</p></body></html>";

        assertEquals("Your package arrives tomorrow at 2 PM.", MailNotificationPreview.htmlBody(html));
    }

    @Test
    public void stripsHiddenPreheadersImagesQuotesAndInvisibleSpacers() {
        String html = "<html><body>"
            + "<div style=\"display: none; max-height: 0;\">Hidden preheader&#847;&zwnj;&nbsp;</div>"
            + "<span style=\"visibility:hidden\">Also hidden</span>"
            + "<div aria-hidden=\"true\">Aria hidden</div>"
            + "<!--[if mso]><div>MSO fallback</div><![endif]-->"
            + "<p><img src=\"https://example.com/logo.png\" alt=\"Logo\">Meeting moved to 3 PM.&zwnj;&#847;</p>"
            + "<table><tr><td>Room</td><td>4B</td></tr></table>"
            + "<div class=\"gmail_quote\">On Mon, Alice wrote:<blockquote>Old message</blockquote></div>"
            + "<div id=\"divRplyFwdMsg\">From: Bob</div>"
            + "</body></html>";

        String text = MailNotificationPreview.htmlBody(html);
        assertEquals("Meeting moved to 3 PM.\nRoom 4B", text);
        assertFalse(text.contains("\uFFFC"));
        assertFalse(text.contains("\u200C"));
        assertFalse(text.contains("\u034F"));
    }

    @Test
    public void preservesLineBreaksForBoilerplateAndQuotedHistoryFiltering() {
        String html = "<p>View this email in browser</p>"
            + "<p>The invoice #4821 for $120.00 is due Friday.</p>"
            + "<p>On Tue, Jan 5, Alice wrote:</p>"
            + "<p>Previous reply content.</p>";

        String text = MailNotificationPreview.htmlBody(html);
        String cleaned = MailSummarizer.cleanBody(text);
        assertEquals("The invoice #4821 for $120.00 is due Friday.", cleaned);
    }

    @Test
    public void preservesParagraphBreaksAndStripsWrappedQuoteAttribution() {
        String body = "From: David Collins\n"
            + "Hello Jason,\n\n"
            + "Would you be open to a brief discussion this week or next?\n\n"
            + "Just wanted to follow up. Want to hear more?\n\n"
            + "On Mon, Nov 30, 2026 2:34:36 PM David Collins\n"
            + "<dcollins@vortexcapcd.com> wrote:\n"
            + "> Earlier message";

        String cleaned = MailSummarizer.cleanBody(body);
        assertEquals(
            "From: David Collins\n"
                + "Hello Jason,\n\n"
                + "Would you be open to a brief discussion this week or next?\n\n"
                + "Just wanted to follow up. Want to hear more?",
            cleaned
        );
    }

    @Test
    public void unescapesHtmlEntitiesInGmailSnippet() {
        assertEquals("Tom & Jerry's <update>", MailNotificationPreview.gmailSnippet("Tom &amp; Jerry&#39;s &lt;update&gt;"));
        assertEquals("Plain snippet", MailNotificationPreview.gmailSnippet("Plain snippet"));
        assertEquals("", MailNotificationPreview.gmailSnippet(null));
    }

    @Test
    public void decodesLargeGmailHtmlPartPastCssHeader() throws Exception {
        String largeCss = ".cls { margin: 0; padding: 0; }\n".repeat(600);
        String html = "<html><head><style>" + largeCss + "</style></head><body><p>Flight confirmed.</p></body></html>";
        String encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(html.getBytes(StandardCharsets.UTF_8));

        JSONObject payload = new JSONObject()
            .put("mimeType", "multipart/alternative")
            .put("parts", new JSONArray()
                .put(new JSONObject()
                    .put("mimeType", "text/html")
                    .put("body", new JSONObject().put("data", encoded))));

        String body = MailNotificationPreview.gmailBody(payload);
        assertTrue("Expected extracted body to contain flight confirmation, got: " + body, body.contains("Flight confirmed."));
    }

    @Test
    public void formatsSingleMessageWithSenderAndStripsRecipientGreetings() {
        String body = "Hi Patrick and Jason,\n\n"
            + "In Episode 190, how would you test for a lost friendship?\n\n"
            + "On Mon, Dec 28, 2026 Alice wrote:\n> Earlier quote";

        String modelBody = MailSummarizer.formatSingleMessageForModel("press@rahewitt.com", body);
        assertEquals(
            "From: press@rahewitt.com\nIn Episode 190, how would you test for a lost friendship?",
            modelBody
        );
        assertEquals(
            "Subject: Episode 190 question: how would you test for a lost friendship?\n\n"
                + "From: press@rahewitt.com\nIn Episode 190, how would you test for a lost friendship?",
            MailSummarizer.buildModelInput(
                MailSummarizer.stripReplyPrefix("Re: Episode 190 question: how would you test for a lost friendship?"),
                modelBody
            )
        );
    }

    @Test
    public void stripsBareVocativeGreetingsWithoutDroppingNormalOpeners() {
        assertEquals(
            "How would you test for a lost friendship?",
            MailSummarizer.stripLeadingGreeting("Patrick and Jason,\n\nHow would you test for a lost friendship?")
        );
        assertEquals(
            "I'll be free by 10:30.",
            MailSummarizer.stripLeadingGreeting("Hey Jason, I'll be free by 10:30.")
        );
        assertEquals(
            "Yes,\nI can make it tomorrow.",
            MailSummarizer.stripLeadingGreeting("Yes,\nI can make it tomorrow.")
        );
        assertEquals(
            "Hello, team!",
            MailSummarizer.stripLeadingGreeting("Hello, team!")
        );
    }
}
