import AppKit
import LocalAuthentication
import WebKit

private final class MacPrivateShelfAuthentication: NSObject {
    private static var associationKey: UInt8 = 0
    private weak var webview: WKWebView?
    private var context: LAContext?
    private var unlocked = false

    private init(webview: WKWebView) {
        self.webview = webview
        super.init()
        let workspace = NSWorkspace.shared.notificationCenter
        workspace.addObserver(
            self,
            selector: #selector(handleSystemLock),
            name: NSWorkspace.screensDidSleepNotification,
            object: nil
        )
        workspace.addObserver(
            self,
            selector: #selector(handleSystemLock),
            name: NSWorkspace.sessionDidResignActiveNotification,
            object: nil
        )
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleSystemLock),
            name: Notification.Name("com.apple.screenIsLocked"),
            object: nil
        )
    }

    deinit {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        DistributedNotificationCenter.default().removeObserver(self)
    }

    static func controller(for webview: WKWebView) -> MacPrivateShelfAuthentication {
        if let existing = objc_getAssociatedObject(webview, &associationKey) as? MacPrivateShelfAuthentication {
            return existing
        }
        let controller = MacPrivateShelfAuthentication(webview: webview)
        objc_setAssociatedObject(webview, &associationKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return controller
    }

    func authenticate(reason: String, reply: @escaping (Int32) -> Void) {
        guard context == nil else {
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
                if success {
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

    @objc private func handleSystemLock() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let shouldNotify = self.unlocked || self.context != nil
            self.lock()
            guard shouldNotify else { return }
            self.webview?.evaluateJavaScript(
                "window.dispatchEvent(new Event('plip:lock-private-shelf'))",
                completionHandler: nil
            )
        }
    }
}

@_cdecl("plip_observe_private_shelf")
public func plipObservePrivateShelf(_ webview: UnsafeMutableRawPointer) {
    _ = MacPrivateShelfAuthentication.controller(
        for: Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
    )
}

@_cdecl("plip_authenticate_private_shelf")
public func plipAuthenticatePrivateShelf(
    _ webview: UnsafeMutableRawPointer,
    _ reason: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer, Int32) -> Void
) {
    let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
    MacPrivateShelfAuthentication.controller(for: view).authenticate(reason: String(cString: reason)) {
        callback(context, $0)
    }
}

@_cdecl("plip_lock_private_shelf")
public func plipLockPrivateShelf(_ webview: UnsafeMutableRawPointer) {
    MacPrivateShelfAuthentication.controller(
        for: Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
    ).lock()
}
