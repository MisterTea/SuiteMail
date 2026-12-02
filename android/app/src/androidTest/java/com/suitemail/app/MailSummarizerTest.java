package com.suitemail.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.os.SystemClock;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.Locale;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class MailSummarizerTest {
    private static final String SUBJECT = "School digest";
    private static final String BODY =
        "You received this email because you are a school newsletter subscriber.\n"
        + "The school science fair is on Friday at 6 p.m. in the gym.\n"
        + "Families should bring a printed registration form.\n";

    @Test
    public void downloadedModelSummarizesWithAnApplicationContextAndNoActivity() {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
        MailSummaryModelWorker.schedule(context);
        long deadline = SystemClock.elapsedRealtime() + 180_000;
        while (MailSummaryModelWorker.availableModel(context) == null && SystemClock.elapsedRealtime() < deadline) {
            SystemClock.sleep(250);
        }
        assertNotNull("Expected the model to be available", MailSummaryModelWorker.availableModel(context));
        var summary = MailSummarizer.summarize(context, SUBJECT, BODY, true, true);

        assertTrue("Expected model inference, got: " + summary.text(), summary.generated());
        assertTrue(summary.text().toLowerCase(Locale.ROOT).contains("science fair"));
        assertTrue(summary.text().length() <= 160);
    }

    @Test
    public void optOutSelectsAnOriginalSentenceWithoutLoadingTheModel() {
        var summary = MailSummarizer.summarize(null, SUBJECT, BODY, false, true);

        assertFalse(summary.generated());
        assertEquals("The school science fair is on Friday at 6 p.m. in the gym.", summary.text());
    }
}
