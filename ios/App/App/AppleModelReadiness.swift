import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

enum AppleModelReadiness: String {
    case ready, preparing, disabled, unsupported, unavailable

    static var current: Self {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *) {
            switch SystemLanguageModel.default.availability {
            case .available: return .ready
            case .unavailable(.modelNotReady): return .preparing
            case .unavailable(.appleIntelligenceNotEnabled): return .disabled
            case .unavailable(.deviceNotEligible): return .unsupported
            case .unavailable: return .unavailable
            }
        }
        #endif
        return .unsupported
    }

    var message: String {
        switch self {
        case .ready: return "Apple Intelligence is ready."
        case .preparing: return "Apple Intelligence is getting ready. Connecting to Wi-Fi and power can help setup finish."
        case .disabled: return "Turn on Apple Intelligence in Settings."
        case .unsupported: return "This device does not support Apple Intelligence."
        case .unavailable: return "Apple Intelligence is unavailable."
        }
    }

    func updateReadyAlert(pending: inout Bool, inBackground: Bool) -> Bool {
        let shouldNotify = self == .ready && pending && inBackground
        pending = self == .preparing
        return shouldNotify
    }
}

#if os(iOS)
import UIKit
import UserNotifications

@MainActor
enum AppleModelReadyAlert {
    static let identifier = "suitemail-apple-model-ready"
    private static let pendingKey = "apple-model-ready-alert-pending"

    static func checkInForeground() {
        let defaults = UserDefaults.standard
        var pending = defaults.bool(forKey: pendingKey)
        _ = AppleModelReadiness.current.updateReadyAlert(pending: &pending, inBackground: false)
        defaults.set(pending, forKey: pendingKey)
    }

    static func checkInBackground() async {
        guard !Task.isCancelled, UIApplication.shared.applicationState == .background else { return }
        let defaults = UserDefaults.standard
        var pending = defaults.bool(forKey: pendingKey)
        guard AppleModelReadiness.current.updateReadyAlert(pending: &pending, inBackground: true) else {
            defaults.set(pending, forKey: pendingKey)
            return
        }

        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard !Task.isCancelled, UIApplication.shared.applicationState == .background else { return }
        // Another refresh or a foreground check may have consumed the transition during the await.
        pending = defaults.bool(forKey: pendingKey)
        let notify = AppleModelReadiness.current.updateReadyAlert(pending: &pending, inBackground: true)
        defaults.set(pending, forKey: pendingKey)
        guard notify, [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus) else { return }

        let content = UNMutableNotificationContent()
        content.title = AppleModelReadiness.ready.message
        content.body = "SuiteMail can now use Apple Intelligence for on-device mail summaries."
        content.interruptionLevel = .passive
        try? await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }
}
#endif
