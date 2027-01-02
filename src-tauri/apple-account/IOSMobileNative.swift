import AVFoundation
import MediaPlayer
import ObjectiveC.runtime
import UIKit
import WebKit

private var statusBarHiddenGlobal = false
private var statusBarHooksInstalled = false
private var mobileControllerKey: UInt8 = 0

@MainActor
private final class MobileHaptics {
    static let shared = MobileHaptics()

    private let selection = UISelectionFeedbackGenerator()
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let medium = UIImpactFeedbackGenerator(style: .medium)
    private let heavy = UIImpactFeedbackGenerator(style: .heavy)
    private let notification = UINotificationFeedbackGenerator()

    func trigger(_ kind: String) {
        switch kind {
        case "selection":
            selection.selectionChanged()
            selection.prepare()
        case "light":
            light.impactOccurred()
            light.prepare()
        case "medium":
            medium.impactOccurred()
            medium.prepare()
        case "heavy":
            heavy.impactOccurred()
            heavy.prepare()
        case "success":
            notification.notificationOccurred(.success)
            notification.prepare()
        case "warning":
            notification.notificationOccurred(.warning)
            notification.prepare()
        case "error":
            notification.notificationOccurred(.error)
            notification.prepare()
        default:
            selection.selectionChanged()
            selection.prepare()
        }
    }
}

@MainActor
private final class StatusBarScrollDelegateProxy: NSObject, UIScrollViewDelegate {
    private weak var webview: WKWebView?
    private nonisolated(unsafe) weak var original: (any UIScrollViewDelegate)?
    private var resettingOffset = false

    init(webview: WKWebView) {
        self.webview = webview
        self.original = webview.scrollView.delegate
        super.init()
    }

    nonisolated override func responds(to selector: Selector!) -> Bool {
        guard let selector else { return false }
        if selector == #selector(UIScrollViewDelegate.scrollViewShouldScrollToTop(_:))
            || selector == #selector(UIScrollViewDelegate.scrollViewDidScroll(_:)) {
            return true
        }
        return super.responds(to: selector) || original?.responds(to: selector) == true
    }

    nonisolated override func forwardingTarget(for selector: Selector!) -> Any? {
        guard let selector else { return nil }
        if selector == #selector(UIScrollViewDelegate.scrollViewShouldScrollToTop(_:))
            || selector == #selector(UIScrollViewDelegate.scrollViewDidScroll(_:)) {
            return self
        }
        return original?.responds(to: selector) == true ? original : super.forwardingTarget(for: selector)
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        webview?.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('plip:status-bar-tap'));",
            completionHandler: nil
        )
        return false
    }

    /// The outer WKWebView shell is fixed to the viewport (`overflow: clip`); all
    /// scrolling belongs to inner CSS scroll containers. Clamping `contentOffset`
    /// synchronously prevents WebKit's automatic focus-scroll from twitching the
    /// whole page before JS reacts when an input brings up the iOS keyboard.
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if !resettingOffset && (abs(scrollView.contentOffset.x) > 0.5 || abs(scrollView.contentOffset.y) > 0.5) {
            resettingOffset = true
            scrollView.setContentOffset(.zero, animated: false)
            resettingOffset = false
        }
        original?.scrollViewDidScroll?(scrollView)
    }
}

@MainActor
private final class MobileNativeController: NSObject {
    private weak var webview: WKWebView?
    private var scrollDelegateProxy: StatusBarScrollDelegateProxy?
    private var splashOverlay: UIView?
    private var splashTimer: Timer?
    private var savedSystemBrightness: CGFloat?
    private var readerBrightness: CGFloat?
    private var volumePageTurnEnabled = false
    private var volumeView: MPVolumeView?
    private var volumeObserver: NSKeyValueObservation?
    private var anchorVolume: Float = 0.5
    private var originalVolume: Float?
    private var suppressingVolumeEvent = false

    init(webview: WKWebView) {
        self.webview = webview
        super.init()
        configureWebView(webview)
        installSplashOverlay(on: webview)
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(willResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(didBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(keyboardWillShow),
            name: UIResponder.keyboardWillShowNotification,
            object: nil
        )
    }

    static func install(on webview: WKWebView) -> MobileNativeController {
        if let existing = objc_getAssociatedObject(webview, &mobileControllerKey) as? MobileNativeController {
            return existing
        }
        let controller = MobileNativeController(webview: webview)
        objc_setAssociatedObject(webview, &mobileControllerKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return controller
    }

    private func configureWebView(_ webview: WKWebView) {
        webview.allowsLinkPreview = false
        let scrollView = webview.scrollView
        scrollView.decelerationRate = .normal
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.scrollsToTop = true
        let proxy = StatusBarScrollDelegateProxy(webview: webview)
        scrollDelegateProxy = proxy
        scrollView.delegate = proxy
        hideKeyboardAccessoryBar(on: webview)
    }

    /// Suppresses WKWebView's default web-form input accessory bar (`^ ⌄ ✓`), so chat
    /// composers dock directly above the system keyboard & IME candidate strip like
    /// native iOS messaging apps.
    private func hideKeyboardAccessoryBar(on webview: WKWebView) {
        guard let contentView = webview.scrollView.subviews.first(where: {
            NSStringFromClass(type(of: $0)).hasPrefix("WKContent")
        }) else {
            return
        }
        let currentClass: AnyClass = type(of: contentView)
        let currentName = NSStringFromClass(currentClass)
        if currentName.hasSuffix("_PlipNoAccessory") {
            return
        }
        let subclassName = "\(currentName)_PlipNoAccessory"
        let targetClass: AnyClass
        if let existing = NSClassFromString(subclassName) {
            targetClass = existing
        } else if let allocated = objc_allocateClassPair(currentClass, subclassName, 0) {
            let sel = #selector(getter: UIResponder.inputAccessoryView)
            let nilBlock: @convention(block) (AnyObject) -> AnyObject? = { _ in nil }
            let imp = imp_implementationWithBlock(nilBlock)
            class_addMethod(allocated, sel, imp, "@@:")
            objc_registerClassPair(allocated)
            targetClass = allocated
        } else {
            return
        }
        _ = object_setClass(contentView, targetClass)
    }

    @objc private func keyboardWillShow() {
        guard let webview else { return }
        hideKeyboardAccessoryBar(on: webview)
        let scrollView = webview.scrollView
        if abs(scrollView.contentOffset.x) > 0.5 || abs(scrollView.contentOffset.y) > 0.5 {
            scrollView.setContentOffset(.zero, animated: false)
        }
    }

    private func installSplashOverlay(on webview: WKWebView) {
        guard splashOverlay == nil else { return }
        let overlay = UIView(frame: webview.bounds)
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overlay.backgroundColor = UIColor.systemBackground
        overlay.isUserInteractionEnabled = false
        webview.addSubview(overlay)
        splashOverlay = overlay
        splashTimer = Timer.scheduledTimer(withTimeInterval: 1.8, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.dismissSplash()
            }
        }
    }

    func dismissSplash() {
        splashTimer?.invalidate()
        splashTimer = nil
        guard let overlay = splashOverlay else { return }
        splashOverlay = nil
        UIView.animate(
            withDuration: 0.18,
            delay: 0,
            options: [.curveEaseOut, .beginFromCurrentState],
            animations: { overlay.alpha = 0 },
            completion: { _ in overlay.removeFromSuperview() }
        )
    }

    func setBrightness(_ value: Double) {
        if value < 0 {
            readerBrightness = nil
            if let saved = savedSystemBrightness {
                UIScreen.main.brightness = saved
                savedSystemBrightness = nil
            }
            return
        }
        let clamped = CGFloat(min(1.0, max(0.04, value)))
        if savedSystemBrightness == nil {
            savedSystemBrightness = UIScreen.main.brightness
        }
        readerBrightness = clamped
        UIScreen.main.brightness = clamped
    }

    func setStatusBarHidden(_ hidden: Bool) {
        guard statusBarHiddenGlobal != hidden else { return }
        statusBarHiddenGlobal = hidden
        guard let webview, let rootVC = webview.window?.rootViewController else { return }
        installStatusBarHooks(on: type(of: rootVC))
        UIView.animate(withDuration: 0.18) {
            rootVC.setNeedsStatusBarAppearanceUpdate()
        }
    }

    func setVolumePageTurn(_ enabled: Bool) {
        guard volumePageTurnEnabled != enabled else { return }
        volumePageTurnEnabled = enabled
        if enabled {
            startVolumeObserver()
        } else {
            stopVolumeObserver(restoreOriginal: true)
        }
    }

    private func startVolumeObserver() {
        guard let webview, volumeObserver == nil else { return }
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(true)
        let current = session.outputVolume
        if originalVolume == nil {
            originalVolume = current
        }
        let anchor: Float
        if current <= 0.06 {
            anchor = 0.15
        } else if current >= 0.94 {
            anchor = 0.85
        } else {
            anchor = current
        }
        anchorVolume = anchor

        let view = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
        view.alpha = 0.01
        webview.addSubview(view)
        volumeView = view

        if abs(anchor - current) > 0.01 {
            setSliderVolume(anchor)
        }

        volumeObserver = session.observe(\.outputVolume, options: [.new, .old]) { [weak self] _, change in
            guard let newVal = change.newValue else { return }
            Task { @MainActor in
                self?.handleVolumeChanged(newVal)
            }
        }
    }

    private func stopVolumeObserver(restoreOriginal: Bool) {
        volumeObserver?.invalidate()
        volumeObserver = nil
        if restoreOriginal, let orig = originalVolume {
            setSliderVolume(orig)
            originalVolume = nil
        }
        volumeView?.removeFromSuperview()
        volumeView = nil
    }

    private func handleVolumeChanged(_ newVal: Float) {
        guard volumePageTurnEnabled, !suppressingVolumeEvent else { return }
        let delta = newVal - anchorVolume
        guard abs(delta) >= 0.005 else { return }
        let direction = delta > 0 ? "prev" : "next"
        setSliderVolume(anchorVolume)
        webview?.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('plip:volume-key', { detail: { direction: '\(direction)' } }));",
            completionHandler: nil
        )
    }

    private func setSliderVolume(_ target: Float) {
        guard let volumeView else { return }
        suppressingVolumeEvent = true
        for subview in volumeView.subviews {
            if let slider = subview as? UISlider {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.01) { [weak self] in
                    slider.value = target
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
                        self?.suppressingVolumeEvent = false
                    }
                }
                return
            }
        }
        suppressingVolumeEvent = false
    }

    func presentShare(title: String?, text: String?, filePath: String?) -> Bool {
        guard let webview, let hostVC = topViewController(from: webview.window?.rootViewController) else {
            return false
        }
        var items: [Any] = []
        if let filePath, !filePath.isEmpty {
            let url = URL(fileURLWithPath: filePath)
            if FileManager.default.fileExists(atPath: url.path) {
                items.append(url)
            }
        }
        if items.isEmpty, let text, !text.isEmpty {
            items.append(text)
        }
        guard !items.isEmpty else { return false }

        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let title, !title.isEmpty {
            controller.setValue(title, forKey: "subject")
        }
        if let popover = controller.popoverPresentationController {
            popover.sourceView = webview
            popover.sourceRect = CGRect(
                x: webview.bounds.midX,
                y: webview.bounds.maxY - 60,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }
        hostVC.present(controller, animated: true)
        return true
    }

    private func topViewController(from root: UIViewController?) -> UIViewController? {
        var current = root
        while let presented = current?.presentedViewController {
            current = presented
        }
        return current
    }

    @objc private func willResignActive() {
        if let saved = savedSystemBrightness {
            UIScreen.main.brightness = saved
        }
        if volumePageTurnEnabled {
            stopVolumeObserver(restoreOriginal: false)
        }
    }

    @objc private func didBecomeActive() {
        if let readerBrightness {
            savedSystemBrightness = UIScreen.main.brightness
            UIScreen.main.brightness = readerBrightness
        }
        if volumePageTurnEnabled {
            startVolumeObserver()
        }
    }
}

private func installStatusBarHooks(on cls: AnyClass) {
    guard !statusBarHooksInstalled else { return }
    statusBarHooksInstalled = true

    // Add directly on the concrete root view controller subclass instead of
    // mutating UIViewController's inherited Method via method_setImplementation.
    let hiddenSel = #selector(getter: UIViewController.prefersStatusBarHidden)
    let hiddenBlock: @convention(block) (AnyObject) -> Bool = { _ in statusBarHiddenGlobal }
    let hiddenImp = imp_implementationWithBlock(hiddenBlock)
    if !class_addMethod(cls, hiddenSel, hiddenImp, "B@:") {
        class_replaceMethod(cls, hiddenSel, hiddenImp, "B@:")
    }

    let animSel = #selector(getter: UIViewController.preferredStatusBarUpdateAnimation)
    let animBlock: @convention(block) (AnyObject) -> Int = { _ in UIStatusBarAnimation.fade.rawValue }
    let animImp = imp_implementationWithBlock(animBlock)
    if !class_addMethod(cls, animSel, animImp, "q@:") {
        class_replaceMethod(cls, animSel, animImp, "q@:")
    }
}

@_cdecl("plip_ios_mobile_native_install")
public func plipIosMobileNativeInstall(_ webview: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        _ = MobileNativeController.install(on: view)
    }
}

@_cdecl("plip_ios_mobile_app_ready")
public func plipIosMobileAppReady(_ webview: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        MobileNativeController.install(on: view).dismissSplash()
    }
}

@_cdecl("plip_ios_trigger_haptic")
public func plipIosTriggerHaptic(_ kind: UnsafePointer<CChar>) {
    let value = String(cString: kind)
    MainActor.assumeIsolated {
        MobileHaptics.shared.trigger(value)
    }
}

@_cdecl("plip_ios_set_brightness")
public func plipIosSetBrightness(_ webview: UnsafeMutableRawPointer, _ value: Double) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        MobileNativeController.install(on: view).setBrightness(value)
    }
}

@_cdecl("plip_ios_set_keep_screen_on")
public func plipIosSetKeepScreenOn(_ enabled: Int32) {
    MainActor.assumeIsolated {
        UIApplication.shared.isIdleTimerDisabled = enabled != 0
    }
}

@_cdecl("plip_ios_set_status_bar_hidden")
public func plipIosSetStatusBarHidden(_ webview: UnsafeMutableRawPointer, _ hidden: Int32) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        MobileNativeController.install(on: view).setStatusBarHidden(hidden != 0)
    }
}

@_cdecl("plip_ios_set_volume_page_turn")
public func plipIosSetVolumePageTurn(_ webview: UnsafeMutableRawPointer, _ enabled: Int32) {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        MobileNativeController.install(on: view).setVolumePageTurn(enabled != 0)
    }
}

@_cdecl("plip_ios_native_share")
public func plipIosNativeShare(
    _ webview: UnsafeMutableRawPointer,
    _ title: UnsafePointer<CChar>?,
    _ text: UnsafePointer<CChar>?,
    _ filePath: UnsafePointer<CChar>?
) -> Int32 {
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        let titleStr = title.map { String(cString: $0) }
        let textStr = text.map { String(cString: $0) }
        let pathStr = filePath.map { String(cString: $0) }
        return MobileNativeController.install(on: view)
            .presentShare(title: titleStr, text: textStr, filePath: pathStr) ? 1 : 0
    }
}
