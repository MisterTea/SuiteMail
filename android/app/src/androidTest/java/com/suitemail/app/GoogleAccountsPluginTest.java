package com.suitemail.app;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.common.api.Scope;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class GoogleAccountsPluginTest {
    private static final String EMAIL = "mailbox@example.com";

    @Test public void mailboxReauthorizationTargetsTheExistingAccount() {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest(EMAIL, true);

        assertEquals(EMAIL, request.getAccount().name);
    }

    @Test public void mailboxAuthorizationStillRequestsMailAndCalendar() {
        assertMailboxScopes(false, "calendar.readonly");
        assertMailboxScopes(true, "calendar.calendarlist.readonly");
    }

    private void assertMailboxScopes(boolean narrowCalendarAccess, String calendarListScope) {
        AuthorizationRequest request = GoogleAccountsPlugin.buildAuthorizationRequest("", narrowCalendarAccess);

        assertEquals(Set.of(
            new Scope("https://www.googleapis.com/auth/gmail.modify"),
            new Scope("https://www.googleapis.com/auth/userinfo.email"),
            new Scope("https://www.googleapis.com/auth/userinfo.profile"),
            new Scope("https://www.googleapis.com/auth/" + calendarListScope),
            new Scope("https://www.googleapis.com/auth/calendar.events")
        ), new HashSet<>(request.getRequestedScopes()));
        assertEquals(AuthorizationRequest.Prompt.SELECT_ACCOUNT, request.getPrompt());
    }
}
