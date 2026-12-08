# SuiteMail for iPhone

The iOS beta targets iOS 26 or later. It runs on compatible iPads in iPhone compatibility mode. It uses the shared SuiteMail interface, a bundled Rust mail backend, and a local SQLite database. Gmail and password or app-password IMAP/SMTP connect directly to their providers. IMAP/SMTP requires TLS and a trusted server certificate.

## Build and run

On an Apple silicon Mac with Xcode 26 or later, install the repository’s Node.js dependencies and the Rust targets.

```sh
npm ci
rustup target add aarch64-apple-ios aarch64-apple-ios-sim --toolchain stable
npm run dev:ios
```

Choose an iPhone simulator and run the **App** scheme. `npm run build:ios` prepares the packaged web files and the XCFramework without opening Xcode. Re-run it after changing the web app or Rust. The iOS bundle excludes the desktop Gmail client ID and client secret.

`cap sync ios` rewrites `ios/App/CapApp-SPM/Package.swift` to `platforms: [.iOS(.v26)]` (it copies the major version from `IPHONEOS_DEPLOYMENT_TARGET`), which a Swift 5.9 manifest can't build (`'v26' is unavailable`). The `capacitor:sync:after` and `capacitor:update:after` hooks in `package.json` run `scripts/fix-ios-spm-platform.mjs`, which writes the equivalent `.iOS("26.0")`, so `npx cap sync ios` leaves the committed file unchanged. `npm run build:ios` also fails if the manifest still needs the fix (`--check`).

To run the iPhone UI smoke test, select a disposable iPhone simulator on iOS 26 or later. Use `xcrun simctl list devices available` to find its ID. The test enables the local sandbox account, searches its generated inbox, recovers a draft after relaunch, and sends it within the sandbox. Run the **App** scheme’s test action in Xcode, or use:

```sh
npm run build:ios
xcodebuild -project ios/App/App.xcodeproj -scheme App \
  -destination 'id=SIMULATOR_UDID' \
  -derivedDataPath ios/DerivedData -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO test
```

## Apple Intelligence

Build with Xcode 27 or later to use on-device AI on compatible devices running iOS 27 or later. **General Settings → AI** shows the system model and lets you summarize a sample email. AI is enabled by default. You can turn it off per account under **Mailbox Settings → AI**. SuiteMail uses the AFM variant provided by the system.

## Run on an Apple silicon Mac (testing only)

Run the iOS app on your Mac as "Designed for iPad" or "Designed for iPhone" to exercise iOS code without a phone. Mac users should use the Electron desktop app. Sign in under Xcode > Settings > Accounts, set `DEVELOPMENT_TEAM` in `ios/Signing.local.xcconfig`, run `npm run build:ios`, then:

```sh
npm run run:ios-mac      # Designed for iPad
npm run run:iphone-mac   # Designed for iPhone
```

The script builds for `My Mac (Designed for iPad)` or `My Mac (Designed for iPhone)` (overriding `TARGETED_DEVICE_FAMILY=1` for iPhone), wraps the signed app in the layout macOS needs, and opens it. Opening the raw `Debug-iphoneos/App.app` fails with "incorrect executable format". Quit the Electron desktop app before launching the wrapper because both use `com.suitemail.app`. To build in Xcode, choose the **App** scheme and the **My Mac (Designed for iPad)** destination.

## Configure Google and signing

Create an **iOS** OAuth client for `com.suitemail.app` in the SuiteLeaf Google Cloud project. Enable the Gmail API, add the Gmail modify scope under Google Auth Platform, and allowlist named test users while the project is in Testing. Google expires these test grants after seven days.

Create the ignored file `ios/Signing.local.xcconfig` with the configuration for your team and client. Use the actual Google client ID and its reversed URL scheme from the Google Cloud console.

```xcconfig
DEVELOPMENT_TEAM = YOUR_APPLE_TEAM_ID
SUITEMAIL_GOOGLE_IOS_CLIENT_ID = YOUR_IOS_CLIENT_ID.apps.googleusercontent.com
SUITEMAIL_GOOGLE_IOS_REDIRECT_SCHEME = com.googleusercontent.apps.YOUR_IOS_CLIENT_ID
```

The iOS client is public and needs no OAuth client secret. Google sign-in uses the system authentication session. SuiteMail stores each Gmail grant in the device Keychain. Builds without a configured Google client can open the sandbox and connect to IMAP/SMTP.

## Sync and drafts

- Opening the app, returning to it, and pulling down in the inbox check for mail. Settings → Accounts shows the last successful sync.
- When iOS grants background time, SuiteMail can cache a page of Gmail changes for the next foreground sync. Foreground sync fetches the affected messages from Gmail and continues from the last successfully committed sync position. Background execution has no guaranteed schedule.
- Scheduled Gmail sends go out from native code (`BackgroundMail.swift`) both while the app is open (about once a minute and on resume) and from the background refresh task. A send is never early: a row is claimed only when its scheduled time has passed on the device clock. iOS decides when background refresh runs, so with the app closed a send can be late by a long time, and it does not run at all after the user force-quits the app until it is opened again. A send interrupted after reaching Gmail is marked failed rather than retried, so it is never sent twice.
- Drafts created on iOS are saved on the device. They appear under **On this device** in Drafts and survive app relaunch. When delivery is uncertain, check Sent before retrying.
- The picker uses the iOS Files interface. Supported attachments open in Quick Look, and export uses the iOS share sheet.

## Logs

The app writes JS console output (sync, Gmail client, quota, notifications, errors) and native messages to two places:

- **os_log**, subsystem `com.suitemail.app`, categories `sync`, `gmail`, `quota`, `notifications`, `background`, `imap`, `db`, `app`. No permissions are needed to read it.
- **A rotating file** in the app container: `Library/Logs/suitemail.log` (5 MB, plus `suitemail.log.1` and `.2`).
  - Simulator: `$(xcrun simctl get_app_container booted com.suitemail.app data)/Library/Logs/suitemail.log`
  - Mac (Designed for iPad): `~/Library/Containers/<UUID>/Data/Library/Logs/suitemail.log`. macOS blocks other apps from reading app containers, so the terminal needs Full Disk Access to read it. Use os_log instead when it doesn't have that access.

Tokens, `Authorization` headers, client secrets and message bodies are redacted in the web view before anything is logged (`src/platform/iosLog.ts`). Each entry is capped at 2,000 characters.

```sh
npm run logs:ios-mac                        # live stream from the app on this Mac
npm run logs:ios-sim                        # live stream from the booted Simulator
npm run logs:ios-mac -- --last 30m          # history instead of a live stream
npm run logs:ios-mac -- --category sync     # one category
npm run logs:ios-mac -- --file              # print the log file (current + rotated)
npm run logs:ios-sim -- --file
```

The raw command is `log stream --style compact --predicate 'subsystem == "com.suitemail.app"'`. For the Simulator, prefix it with `xcrun simctl spawn booted`.

## Notification taps

The native notification handler retains the `mailNotificationOpened` event until the web layer is listening. `openNotification` (`src/services/notifications/notificationManager.ts`) waits for the database and router, switches to the receiving mailbox, and opens the thread. Grouped notifications open that mailbox’s inbox. If the app needs to fetch the thread, the reading pane shows a loading state while `ensureThreadAvailable` fetches it through the normal sync pipeline. After about 25 seconds it offers **Retry** and **Go to inbox**. A thread deleted on the server shows "This message is no longer available". The log category is `notifications`.

To exercise this without tapping a banner, a debug build accepts a launch argument that delivers the same event as a real tap, including on a cold launch:

```sh
open -n ios/DerivedData/Build/Products/MacWrapper/SuiteMail-iOS.app --args \
  -SuiteMailDebugOpenNotification "ACCOUNT_ID|THREAD_ID|Subject|sender@example.com"
npm run logs:ios-mac -- --last 1m --category notifications
```

## App Store Connect export

Sign in under Xcode → Settings → Accounts and set `DEVELOPMENT_TEAM` in `ios/Signing.local.xcconfig` to the paid Apple Developer team that owns `com.suitemail.app`. Xcode uses automatic signing to provision the Release archive and sign the exported IPA for App Store Connect. Register the explicit bundle ID and create the matching iOS app record in App Store Connect before uploading.

```bash
IOS_BUILD_NUMBER=1 npm run package:ios
```

Use a build number greater than the last uploaded build number. The marketing version comes from `package.json`. The archive and signed IPA go into a new directory under `ios/App/output/`. Upload the IPA using Transporter, or open the archive in Xcode Organizer to distribute it from Xcode.

## Device and TestFlight verification

Install a signed build on an iPad with iPadOS 26 or later. Exercise Gmail sign-in and reconnect, outgoing IMAP/SMTP, account isolation and removal, Files and sharing, VoiceOver, and the background launch and expiration paths. Open and lock the device between sync attempts. Repeat the core flows with two Gmail accounts and a password-based IMAP account.

Check the archive’s privacy report, complete the encryption export answers, and add beta review information and a dedicated demo account. Start with internal testers. After beta approval, have an external tester verify a signed build on an iPhone before opening more invitations.
