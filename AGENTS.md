# Agent Notes

## Android Release Signing

- The keystore for signing Android release builds is in `suitemail-release.jks` (at the repository root).
- Building a signed Android release APK requires JDK 21 (`JAVA_HOME`) and the signing environment variables `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` (`npm run build:android -- --release`).
