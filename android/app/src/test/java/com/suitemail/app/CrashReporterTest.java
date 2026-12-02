package com.suitemail.app;

import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class CrashReporterTest {
    @Test public void sanitizesEmailsAndSecrets() {
        String raw = "Failed for alice.smith@example.com with Bearer secret_abc123 and \"refresh_token\":\"xyz\" password=hunter2";
        String clean = CrashReporter.sanitize(raw);
        assertFalse(clean.contains("alice.smith@example.com"));
        assertFalse(clean.contains("secret_abc123"));
        assertFalse(clean.contains("xyz"));
        assertFalse(clean.contains("hunter2"));
        assertTrue(clean.contains("[EMAIL]"));
        assertTrue(clean.contains("Bearer [REDACTED]"));
        assertTrue(clean.contains("\"refresh_token\":\"[REDACTED]\""));
        assertTrue(clean.contains("password=[REDACTED]"));
    }

    @Test public void buildsBoundedSanitizedPayload() throws Exception {
        String longStack = "a".repeat(10000);
        JSONObject payload = CrashReporter.buildPayload(
            "0.1.20",
            "java_uncaught",
            "Android 15 (API 35)",
            "Crash for bob@company.org",
            longStack,
            "step1\nstep2"
        );
        assertEquals("0.1.20", payload.getString("version"));
        assertEquals("android", payload.getString("platform"));
        assertEquals("java_uncaught", payload.getString("kind"));
        assertEquals("Crash for [EMAIL]", payload.getString("summary"));
        assertTrue(payload.getString("stack").length() <= 8192);
        assertEquals("step1\nstep2", payload.getString("breadcrumbs"));
    }
}
