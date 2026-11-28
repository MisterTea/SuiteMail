# iOS Simulator test payloads

Sample APNs JSON used by `npm run ios:test-bg` (`scripts/ios-test-bg.sh`).

These match the local notification shape `BackgroundMail.swift` posts after a
background Gmail refresh (`UNMutableNotificationContent` title, subtitle, body,
`threadIdentifier`, and `userInfo` keys including the Capacitor `cap_extra`
wrapper). They use demo addresses only.

`new-mail.apns` sets `aps.category` to `NEW_MAIL`, the `UNNotificationCategory`
the app registers at launch (`NotificationActions.swift`) with Reply (inline text),
Archive and Mark as Read. The batched notification has no category because it
has no single thread to act on. `simctl` cannot tap the buttons: run
`npm run ios:test-actions` to drive the same handler through a DEBUG launch
argument and check the logs.

| File | What it represents |
| --- | --- |
| `new-mail.apns` | One new inbox message (default payload for the script) |
| `new-mail-batch.apns` | The batched “N new emails” notification when more than 3 arrive |

You can also drag a file onto a booted Simulator window, or run:

```sh
xcrun simctl push booted com.suitemail.app ios/test-payloads/new-mail.apns
```
