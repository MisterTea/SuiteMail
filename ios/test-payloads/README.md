# iOS Simulator test payloads

Sample APNs JSON used by `npm run ios:test-bg` (`scripts/ios-test-bg.sh`).

These match the local notification shape `BackgroundMail.swift` posts after a
background Gmail refresh (`UNMutableNotificationContent` title, subtitle, body,
`threadIdentifier`, and `userInfo` keys including the Capacitor `cap_extra`
wrapper). They use demo addresses only.

The iOS app does not register `UNNotificationCategory` actions. Archive, mark
as read, and reply buttons exist on Android only, so these payloads do not
include an `aps.category` or action identifiers.

| File | What it represents |
| --- | --- |
| `new-mail.apns` | One new inbox message (default payload for the script) |
| `new-mail-batch.apns` | The batched “N new emails” notification when more than 3 arrive |

You can also drag a file onto a booted Simulator window, or run:

```sh
xcrun simctl push booted com.suitemail.app ios/test-payloads/new-mail.apns
```
