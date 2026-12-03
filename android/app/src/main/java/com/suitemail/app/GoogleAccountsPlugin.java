package com.suitemail.app;

import android.accounts.Account;
import android.app.Activity;
import android.os.CancellationSignal;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.Scope;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;
import java.util.Arrays;
import java.util.List;
import java.util.stream.Collectors;
import org.json.JSONArray;

/** Google Play services owns account credentials and token renewal. No account enumeration permission. */
@CapacitorPlugin(name = "GoogleAccounts")
public class GoogleAccountsPlugin extends Plugin {
    private static final String EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";
    static final String MAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
    private static final String PROFILE_SCOPE = "https://www.googleapis.com/auth/userinfo.profile";
    private static final String CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";

    private static List<String> requiredScopes(boolean narrowCalendarAccess) {
        String calendarListScope = narrowCalendarAccess
            ? "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
            : "https://www.googleapis.com/auth/calendar.readonly";
        return Arrays.asList(MAIL_SCOPE, calendarListScope, CALENDAR_EVENTS_SCOPE);
    }

    private ActivityResultLauncher<IntentSenderRequest> consent;
    private PluginCall interactiveCall;
    private CancellationSignal pushSignIn;

    @Override public void load() {
        consent = getActivity().registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(), result -> {
                PluginCall call = interactiveCall;
                if (call == null || pushSignIn != null) return;
                if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
                    reject(call, "Google account selection was cancelled.", "GOOGLE_CANCELLED");
                    return;
                }
                try {
                    complete(call, Identity.getAuthorizationClient(getActivity()).getAuthorizationResultFromIntent(result.getData()));
                } catch (Exception e) { failure(call, e); }
            }
        );
    }

    @PluginMethod public void authorize(PluginCall call) {
        authorize(call, call.getBoolean("interactive", false));
    }

    @PluginMethod public void authorizePushIdentity(PluginCall call) {
        String email = call.getString("email", "").trim();
        if (email.isEmpty()) { call.reject("A Google account is required."); return; }
        String clientId = getContext().getString(R.string.gmail_push_google_client_id);
        if (clientId.isEmpty()) {
            call.reject("Faster Gmail alerts are not configured for this build.", "GOOGLE_CONFIGURATION_REQUIRED");
            return;
        }
        getActivity().runOnUiThread(() -> {
            if (interactiveCall != null) {
                call.reject("Finish the current Google account selection first.", "GOOGLE_BUSY");
                return;
            }
            // Google can include prior mailbox scopes in access tokens. Ask only for a signed identity.
            GetCredentialRequest request = new GetCredentialRequest.Builder()
                .addCredentialOption(new GetSignInWithGoogleOption.Builder(clientId).build())
                .build();
            interactiveCall = call;
            pushSignIn = new CancellationSignal();
            CredentialManager.create(getActivity()).getCredentialAsync(
                getActivity(), request, pushSignIn, getActivity()::runOnUiThread, new CredentialManagerCallback<>() {
                    @Override public void onResult(GetCredentialResponse result) {
                        if (interactiveCall != call) return;
                        pushSignIn = null;
                        completePushIdentity(call, email, result);
                    }

                    @Override public void onError(GetCredentialException error) {
                        if (interactiveCall != call) return;
                        pushSignIn = null;
                        if (error instanceof GetCredentialCancellationException) {
                            reject(call, "Google account selection was cancelled.", "GOOGLE_CANCELLED");
                        } else if (error instanceof NoCredentialException) {
                            reject(call, "Add this Gmail account to the device before enabling faster alerts.", "GOOGLE_ACCOUNT_REQUIRED");
                        } else {
                            reject(call, "Google could not verify your identity for faster alerts. Please try again.", "GOOGLE_AUTH_FAILED");
                        }
                    }
                }
            );
        });
    }

    private void completePushIdentity(PluginCall call, String email, GetCredentialResponse result) {
        if (!(result.getCredential() instanceof CustomCredential credential)
            || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) {
            reject(call, "Google did not return an identity for faster alerts.", "GOOGLE_PERMISSION_REQUIRED");
            return;
        }
        GoogleIdTokenCredential identity;
        try {
            identity = GoogleIdTokenCredential.createFrom(credential.getData());
        } catch (Exception ignored) {
            // The Kotlin API can throw a parsing exception without a Java throws declaration.
            reject(call, "Google did not return an identity for faster alerts.", "GOOGLE_PERMISSION_REQUIRED");
            return;
        }
        if (!email.equalsIgnoreCase(identity.getId())) {
            reject(call, "Choose the Google account for this mailbox.", "GOOGLE_ACCOUNT_MISMATCH");
            return;
        }
        interactiveCall = null;
        call.resolve(new JSObject().put("token", identity.getIdToken()).put("kind", "id-token"));
    }

    private void authorize(PluginCall call, boolean interactive) {
        getActivity().runOnUiThread(() -> {
            if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(getContext()) != ConnectionResult.SUCCESS) {
                call.reject("Google Play services is unavailable. Update it or connect using IMAP / SMTP.", "GOOGLE_PLAY_SERVICES_UNAVAILABLE");
                return;
            }
            String email = call.getString("email", "").trim();
            if (!interactive && email.isEmpty()) {
                call.reject("A Google account is required for token renewal.", "GOOGLE_ACCOUNT_REQUIRED"); return;
            }
            if (interactive) {
                if (interactiveCall != null) { call.reject("Finish the current Google account selection first.", "GOOGLE_BUSY"); return; }
                interactiveCall = call;
            }
            String invalidToken = call.getString("invalidToken", "");
            if (!invalidToken.isEmpty()) {
                Identity.getAuthorizationClient(getActivity())
                    .clearToken(ClearTokenRequest.builder().setToken(invalidToken).build())
                    .addOnSuccessListener(unused -> request(call, email, interactive))
                    .addOnFailureListener(e -> failure(call, e));
            } else request(call, email, interactive);
        });
    }

    private void request(PluginCall call, String email, boolean interactive) {
        Identity.getAuthorizationClient(getActivity()).authorize(buildAuthorizationRequest(email, narrowCalendarAccess()))
            .addOnSuccessListener(result -> {
                if (result.hasResolution()) {
                    if (!interactive) {
                        reject(call, "Reconnect this Google account in Settings to grant access again.", "GOOGLE_REAUTH_REQUIRED");
                    } else {
                        try { consent.launch(new IntentSenderRequest.Builder(result.getPendingIntent().getIntentSender()).build()); }
                        catch (Exception e) { failure(call, e); }
                    }
                } else complete(call, result);
            })
            .addOnFailureListener(e -> failure(call, e));
    }

    private boolean narrowCalendarAccess() {
        return getContext().getResources().getBoolean(R.bool.google_calendar_list_scope);
    }

    static AuthorizationRequest buildAuthorizationRequest(String email, boolean narrowCalendarAccess) {
        List<Scope> scopes = requiredScopes(narrowCalendarAccess).stream().map(Scope::new)
            .collect(Collectors.toList());
        scopes.add(new Scope(EMAIL_SCOPE));
        scopes.add(new Scope(PROFILE_SCOPE));
        AuthorizationRequest.Builder builder = AuthorizationRequest.builder().setRequestedScopes(scopes);
        // Always offer an account choice when adding a mailbox.
        if (email.isEmpty()) builder.setPrompt(AuthorizationRequest.Prompt.SELECT_ACCOUNT);
        else builder.setAccount(new Account(email, "com.google"));
        return builder.build();
    }

    private void complete(PluginCall call, AuthorizationResult result) {
        String token = result.getAccessToken();
        if (token == null || token.isEmpty() || !result.getGrantedScopes().containsAll(requiredScopes(narrowCalendarAccess()))) {
            reject(call, "Mail and calendar access was not fully granted. Allow the requested access when reconnecting.", "GOOGLE_PERMISSION_REQUIRED"); return;
        }
        JSObject data = new JSObject();
        data.put("accessToken", token);
        data.put("scopes", new JSONArray(result.getGrantedScopes()));
        // Play services caches/renews real token expiry. Recheck conservatively every few minutes;
        // Gmail 401 responses additionally clear the invalid token before requesting another.
        data.put("expiresIn", 600);
        if (interactiveCall == call) interactiveCall = null;
        call.resolve(data);
    }

    private void reject(PluginCall call, String message, String code) {
        if (interactiveCall == call) interactiveCall = null;
        call.reject(message, code);
    }

    private void failure(PluginCall call, Exception error) {
        int status = error instanceof ApiException ? ((ApiException) error).getStatusCode() : -1;
        if (!call.getBoolean("interactive", false) && (status == 4 || status == 6 || status == 16 || status == 12501))
            reject(call, "Reconnect this Google account in Settings to grant access again.", "GOOGLE_REAUTH_REQUIRED");
        else if (status == 12501 || status == 16) reject(call, "Google account selection was cancelled.", "GOOGLE_CANCELLED");
        else if (status == 10 || status == 12500) reject(call,
            "Google sign-in is not configured for this SuiteMail build. Register com.suitemail.app and its signing certificate in the Google Cloud project.", "GOOGLE_CONFIGURATION_REQUIRED");
        else reject(call, "Google authorization failed (" + status + "). Check your connection and try again.", "GOOGLE_AUTH_FAILED");
    }

    @Override protected void handleOnDestroy() {
        if (interactiveCall != null) reject(interactiveCall, "Google account selection was interrupted. Please try again.", "GOOGLE_CANCELLED");
        if (pushSignIn != null) pushSignIn.cancel();
        pushSignIn = null;
        if (consent != null) consent.unregister();
    }
}
