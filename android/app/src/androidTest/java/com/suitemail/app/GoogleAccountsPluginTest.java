package com.suitemail.app;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.common.api.Scope;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class GoogleAccountsPluginTest {
    private static final String EMAIL = "mailbox@example.com";
    private static final String EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";

    @Test public void pushIdentityExcludesPreviouslyGrantedMailboxScopes() {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest(EMAIL, true);

        assertTrue(request.getOptOutIncludingGrantedScopes());
        assertEquals(Collections.singletonList(new Scope(EMAIL_SCOPE)), request.getRequestedScopes());
        assertEquals(EMAIL, request.getAccount().name);
    }

    @Test public void mailboxAuthorizationStillRequestsMailAndCalendar() {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest("", false);

        assertFalse(request.getOptOutIncludingGrantedScopes());
        assertTrue(request.getRequestedScopes().contains(new Scope("https://www.googleapis.com/auth/gmail.modify")));
        assertTrue(request.getRequestedScopes().contains(new Scope("https://www.googleapis.com/auth/calendar.events")));
        assertEquals(AuthorizationRequest.Prompt.SELECT_ACCOUNT, request.getPrompt());
    }

    @Test public void relayGrantRequiresEmailAndRejectsMailboxAccess() {
        assertTrue(GoogleAccountsPlugin.isEmailOnlyGrant(Collections.singletonList(EMAIL_SCOPE)));
        assertTrue(GoogleAccountsPlugin.isEmailOnlyGrant(Arrays.asList("email", "openid")));
        assertFalse(GoogleAccountsPlugin.isEmailOnlyGrant(Collections.singletonList("openid")));
        assertFalse(GoogleAccountsPlugin.isEmailOnlyGrant(Arrays.asList(EMAIL_SCOPE, "https://www.googleapis.com/auth/gmail.modify")));
    }
}
