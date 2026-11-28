import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Before anything else: a notification action can launch the app in the background with no web view.
        NotificationActions.registerCategories()
        NotificationActions.shared.installDelegate()
        BackgroundMail.shared.register()
        BackgroundMail.shared.schedule()
        #if DEBUG
        NotificationActions.shared.debugSimulateIfRequested()
        #endif
        return true
    }

    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
