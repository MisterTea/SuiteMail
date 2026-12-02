package com.suitemail.app;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.common.api.Scope;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class GoogleAccountsPluginTest {
    private static final String EMAIL = "mailbox@example.com";

    @Test public void mailboxReauthorizationTargetsTheExistingAccount() {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest(EMAIL);

        assertEquals(EMAIL, request.getAccount().name);
    }

    @Test public void mailboxAuthorizationStillRequestsMailAndCalendar() {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest("");

        assertFalse(request.getOptOutIncludingGrantedScopes());
        assertTrue(request.getRequestedScopes().contains(new Scope("https://www.googleapis.com/auth/gmail.modify")));
        assertTrue(request.getRequestedScopes().contains(new Scope("https://www.googleapis.com/auth/calendar.events")));
        assertEquals(AuthorizationRequest.Prompt.SELECT_ACCOUNT, request.getPrompt());
    }
}
