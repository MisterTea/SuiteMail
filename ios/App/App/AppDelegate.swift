import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Before anything else: a notification action can launch the app in the background with no web view.
        NotificationActions.registerCategories()
        NotificationActions.shared.installDelegate()
        BackgroundMail.shared.register()
        BackgroundMail.shared.schedule()
        GmailPush.shared.restoreRegistration()
        #if DEBUG
        NotificationActions.shared.debugSimulateIfRequested()
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        GmailPush.shared.registered(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        GmailPush.shared.registrationFailed()
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completion: @escaping (UIBackgroundFetchResult) -> Void) {
        guard userInfo["kind"] as? String == "gmail_changed" else { completion(.noData); return }
        BackgroundMail.shared.refreshFromPush(completion)
    }

    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
