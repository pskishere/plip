import LocalAuthentication
import UIKit
import WebKit

@MainActor
private final class PrivateShelfAuthentication: NSObject {
    private static var associationKey: UInt8 = 0
    private weak var webview: WKWebView?
    private var context: LAContext?
    private var unlocked = false
    private var relockOnReturn = false
    private var shield: UIView?

    private init(webview: WKWebView) {
        self.webview = webview
        super.init()
        let notifications = NotificationCenter.default
        notifications.addObserver(self, selector: #selector(willResignActive),
                                  name: UIApplication.willResignActiveNotification, object: nil)
        notifications.addObserver(self, selector: #selector(didEnterBackground),
                                  name: UIApplication.didEnterBackgroundNotification, object: nil)
        notifications.addObserver(self, selector: #selector(didBecomeActive),
                                  name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    static func controller(for webview: WKWebView) -> PrivateShelfAuthentication {
        if let existing = objc_getAssociatedObject(webview, &associationKey) as? PrivateShelfAuthentication {
            return existing
        }
        let controller = PrivateShelfAuthentication(webview: webview)
        objc_setAssociatedObject(webview, &associationKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return controller
    }

    func authenticate(reason: String, reply: @escaping (Int32) -> Void) {
        guard UIApplication.shared.applicationState == .active, context == nil else {
            reply(1)
            return
        }
        let request = LAContext()
        guard request.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            reply(2)
            return
        }
        context = request
        request.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { [weak self] success, error in
            DispatchQueue.main.async {
                guard let self, self.context === request else {
                    reply(1)
                    return
                }
                self.context = nil
                if success && UIApplication.shared.applicationState != .background {
                    self.unlocked = true
                    reply(0)
                } else {
                    switch (error as? LAError)?.code {
                    case .userCancel, .appCancel, .systemCancel:
                        reply(1)
                    default:
                        reply(3)
                    }
                }
            }
        }
    }

    func lock() {
        unlocked = false
        let request = context
        context = nil
        request?.invalidate()
    }

    @objc private func willResignActive() {
        guard unlocked, shield == nil, let webview else { return }
        let cover = UIView(frame: webview.bounds)
        cover.backgroundColor = .systemBackground
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webview.addSubview(cover)
        shield = cover
    }

    @objc private func didEnterBackground() {
        willResignActive()
        relockOnReturn = relockOnReturn || unlocked || context != nil
        lock()
        stopPrivateAudiobook()
    }

    @objc private func didBecomeActive() {
        guard relockOnReturn, let webview else {
            removeShield()
            return
        }
        relockOnReturn = false
        webview.evaluateJavaScript("window.dispatchEvent(new Event('plip:lock-private-shelf'))") { [weak self] _, _ in
            guard UIApplication.shared.applicationState == .active else { return }
            self?.removeShield()
        }
    }

    private func removeShield() {
        shield?.removeFromSuperview()
        shield = nil
    }
}

@_cdecl("plip_observe_private_shelf")
public func plipObservePrivateShelf(_ webview: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        _ = PrivateShelfAuthentication.controller(for: Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue())
    }
}

@_cdecl("plip_authenticate_private_shelf")
public func plipAuthenticatePrivateShelf(
    _ webview: UnsafeMutableRawPointer, _ reason: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer, Int32) -> Void
) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        PrivateShelfAuthentication.controller(for: view).authenticate(reason: String(cString: reason)) {
            callback(context, $0)
        }
    }
}

@_cdecl("plip_lock_private_shelf")
public func plipLockPrivateShelf(_ webview: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        PrivateShelfAuthentication.controller(for: Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()).lock()
    }
}
