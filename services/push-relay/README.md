# SuiteMail mobile Gmail push relay

The Worker runs at `https://suitemail-push-relay.jgmath2000.workers.dev`. Gmail sends Inbox change events through Cloud Pub/Sub, and the Worker queues a wake-up for each opted-in phone. Android receives a data message from Firebase Cloud Messaging. iOS receives a background notification directly from Apple Push Notification service. Both apps check Gmail using their on-device credentials and apply their existing notification rules. Desktop uses its existing monitoring and sync.

D1 stores a keyed hash of the Gmail address, the push token, the registration key hash, its expiry, and the last history ID sent. The push body is a Google mailbox-change signal with no Gmail address, history ID, or message data. The relay accepts Android credentials scoped only to email identity and Google ID tokens on iOS to verify ownership during registration. These credentials are used for the request and discarded. A 30-day registration lease removes abandoned devices. Android and iOS renew their Gmail watch and lease during foreground or scheduled checks. Turning alerts off removes that device’s relay registration and lets the shared Gmail watch expire.

## Deploy

Run the Cloudflare commands from `services/push-relay`. The configured D1 database, queue, and Android delivery credentials are provisioned. `GET /v1/status` lists the platforms ready for registration. The `suiteleaf` OAuth audience is still in Testing, so Gmail authorization is limited to that project's test users.

```sh
wrangler d1 migrations apply suitemail-push-relay --remote
wrangler deploy
```

On a new deployment, create a random `MAILBOX_HMAC_KEY` with at least 32 bytes of entropy and use `wrangler secret put MAILBOX_HMAC_KEY`. Keep the key stable across deployments to preserve existing registrations. Set `GOOGLE_CLIENT_IDS` to a space-separated list of the iOS OAuth client IDs and any Android client IDs used by older builds. For current Android builds, set `GOOGLE_ANDROID_PUSH_CLIENT_ID` to the dedicated Web application OAuth client ID in `suiteleaf`. It must match `gmail_push_google_client_id` in Android's resources. The relay verifies Google's signed ID token against that audience. Android uses its Gmail access token locally when it starts or renews its Gmail watch.

### Google Cloud and Android

In the `suiteleaf` project, enable the Gmail API, Pub/Sub, Firebase Management API, and Firebase Cloud Messaging API. The topic must be in the same Google Cloud project as the Android and iOS Gmail OAuth clients. Create the resources named in `wrangler.toml` using an authenticated `gcloud` session. [Gmail topic requirements](https://developers.google.com/workspace/gmail/api/guides/push)

```sh
gcloud services enable gmail.googleapis.com pubsub.googleapis.com firebase.googleapis.com fcm.googleapis.com --project=suiteleaf
gcloud pubsub topics create suitemail-mailbox-changes --project=suiteleaf
gcloud pubsub topics add-iam-policy-binding suitemail-mailbox-changes --project=suiteleaf \
  --member=serviceAccount:gmail-api-push@system.gserviceaccount.com --role=roles/pubsub.publisher
gcloud iam service-accounts create suitemail-pubsub-push --project=suiteleaf
gcloud pubsub subscriptions create suitemail-push-relay --project=suiteleaf \
  --topic=suitemail-mailbox-changes \
  --push-endpoint=https://suitemail-push-relay.jgmath2000.workers.dev/v1/pubsub \
  --push-auth-service-account=suitemail-pubsub-push@suiteleaf.iam.gserviceaccount.com \
  --push-auth-token-audience=https://suitemail-push-relay.jgmath2000.workers.dev/v1/pubsub
```

The deployer needs permission to act as the push service account. Give the Pub/Sub service agent permission to mint its ID tokens if the project requires it. Also add Firebase to `suiteleaf` and register the Android app `com.suitemail.app`. Install its `google-services.json` in `android/app` before building. A dedicated service account with Firebase Cloud Messaging send access can authenticate the relay. From a shell that supports stdin redirection, load its JSON with `wrangler secret put FCM_SERVICE_ACCOUNT < /path/to/service-account.json`. [Pub/Sub push authentication](https://docs.cloud.google.com/pubsub/docs/create-push-subscription#authentication) · [Firebase Android setup](https://firebase.google.com/docs/android/setup) · [FCM server authentication](https://firebase.google.com/docs/cloud-messaging/send/v1-api)

### Apple and iOS

iOS delivery is deferred. To prepare a future device build, enable Push Notifications for the `com.suitemail.app` App ID in Apple Developer, refresh its provisioning profiles, and set `SUITEMAIL_APNS_ENTITLEMENTS_FILE = App/App.entitlements` in the iOS signing configuration. Add the Apple Team ID, APNs Key ID, and private `.p8` key as `APNS_TEAM_ID`, `APNS_KEY_ID`, and `APNS_PRIVATE_KEY` Worker secrets. Debug builds use sandbox APNs and release builds use production APNs by default. The actual signing profile must match the build’s APNs environment. [Apple’s APNs token setup](https://developer.apple.com/documentation/UserNotifications/establishing-a-token-based-connection-to-apns)

Once Pub/Sub is wired and a platform’s credentials are available, set `RELAY_ENABLED` to `true` with `wrangler secret put RELAY_ENABLED`. Check `/v1/status`, install a configured build, and enable **Settings → Accounts → Faster Gmail alerts** on a Gmail mailbox. Send a test message while SuiteMail is backgrounded. Then disable the mailbox and verify the registration disappears. Silent delivery is best effort on both mobile platforms, so regular mail checks remain available. [Apple’s background notification behavior](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app) · [Android push priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)

Run local relay tests with `node --test services/push-relay/worker.test.js` from the repository root. The tests use SQLite and substitute Google and Apple endpoints. Verify actual APNs delivery with the deployed Worker and a signed device.
