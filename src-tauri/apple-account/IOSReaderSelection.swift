import UIKit
import WebKit

private var readerMenuKey: UInt8 = 0

@MainActor
private final class ReaderEditMenu: NSObject, WKUIDelegate {
    private weak var webView: WKWebView?
    private nonisolated(unsafe) weak var original: (any WKUIDelegate)?
    private var active = false
    private var isDismissing = false
    private var pendingDismissScheduled = false

    init(webView: WKWebView) {
        self.webView = webView
        self.original = webView.uiDelegate
        super.init()
        if #unavailable(iOS 16) {
            NotificationCenter.default.addObserver(
                self, selector: #selector(legacyMenuWillShow),
                name: UIMenuController.willShowMenuNotification, object: nil
            )
        }
    }

    // Leave Wry's other UI callbacks connected to the installed delegate.
    nonisolated override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original?.responds(to: selector) == true
    }

    nonisolated override func forwardingTarget(for selector: Selector!) -> Any? {
        original?.responds(to: selector) == true ? original : super.forwardingTarget(for: selector)
    }

    func setActive(_ active: Bool) {
        guard self.active != active else { return }
        self.active = active
        if active {
            dismissMenu()
            if #available(iOS 16.4, *) {
                // Catch a menu whose transition began just before the selection changed.
                dismissOnNextTurn()
            } else if #available(iOS 16, *) {
                // The WebKit presentation callback is unavailable on iOS 16.0–16.3.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in self?.dismissMenu() }
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
        completionHandler: @escaping @MainActor (UIContextMenuConfiguration?) -> Void
    ) {
        if active {
            completionHandler(nil)
            return
        }
        if let original, original.responds(to: #selector(WKUIDelegate.webView(_:contextMenuConfigurationForElement:completionHandler:))) {
            original.webView?(webView, contextMenuConfigurationForElement: elementInfo, completionHandler: completionHandler)
            return
        }
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, contextMenuWillPresentForElement elementInfo: WKContextMenuElementInfo) {
        original?.webView?(webView, contextMenuWillPresentForElement: elementInfo)
        guard active else { return }
        dismissOnNextTurn()
    }

    @available(iOS 16.4, *)
    func webView(_ webView: WKWebView, willPresentEditMenuWithAnimator animator: any UIEditMenuInteractionAnimating) {
        original?.webView?(webView, willPresentEditMenuWithAnimator: animator)
        guard active else { return }
        dismissOnNextTurn()
        animator.addCompletion { [weak self] in self?.dismissOnNextTurn() }
    }

    @objc private func legacyMenuWillShow() {
        if active { dismissOnNextTurn() }
    }

    private func dismissOnNextTurn() {
        guard !pendingDismissScheduled else { return }
        pendingDismissScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pendingDismissScheduled = false
            self.dismissMenu()
        }
    }

    private func dismissMenu() {
        guard active, !isDismissing, let webView, webView.window != nil else { return }
        isDismissing = true
        defer { isDismissing = false }
        if #available(iOS 16, *) {
            var views: [UIView] = [webView]
            while let view = views.popLast() {
                for interaction in view.interactions {
                    if let edit = interaction as? UIEditMenuInteraction {
                        edit.dismissMenu()
                    } else if let context = interaction as? UIContextMenuInteraction {
                        context.dismissMenu()
                    }
                }
                views.append(contentsOf: view.subviews)
            }
        } else {
            UIMenuController.shared.hideMenu()
        }
    }
}

@_cdecl("plip_set_ios_reader_selection")
public func setIOSReaderSelection(_ pointer: UnsafeMutableRawPointer, _ active: Int32) {
    // Tauri's with_webview callback runs on the main thread and owns the web view.
    MainActor.assumeIsolated {
        let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        let menu: ReaderEditMenu
        if let existing = objc_getAssociatedObject(webView, &readerMenuKey) as? ReaderEditMenu {
            menu = existing
        } else {
            guard active != 0 else { return }
            menu = ReaderEditMenu(webView: webView)
            objc_setAssociatedObject(webView, &readerMenuKey, menu, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            webView.uiDelegate = menu
        }
        menu.setActive(active != 0)
    }
}

private var embeddedReaderBrowserKey: UInt8 = 0
private var embeddedReaderBrowserUrlKey: UInt8 = 0

@_cdecl("plip_ios_show_reader_webview")
public func plipIOSShowReaderWebView(
    _ pointer: UnsafeMutableRawPointer,
    _ urlPtr: UnsafePointer<CChar>,
    _ x: Double,
    _ y: Double,
    _ width: Double,
    _ height: Double,
    _ reload: Int32
) {
    let urlString = String(cString: urlPtr)
    guard let url = URL(string: urlString) else { return }
    MainActor.assumeIsolated {
        let parentWebView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        let container: UIView = parentWebView.superview ?? parentWebView
        let frame = CGRect(
            x: max(0, x),
            y: max(0, y),
            width: max(100, width),
            height: max(100, height)
        )

        let child: WKWebView
        if let existing = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserKey) as? WKWebView {
            child = existing
            if child.superview !== container {
                container.addSubview(child)
            }
        } else {
            let config = WKWebViewConfiguration()
            config.allowsInlineMediaPlayback = true
            child = WKWebView(frame: frame, configuration: config)
            child.allowsBackForwardNavigationGestures = true
            child.isOpaque = true
            child.backgroundColor = .systemBackground
            child.scrollView.contentInsetAdjustmentBehavior = .never
            container.addSubview(child)
            objc_setAssociatedObject(
                parentWebView,
                &embeddedReaderBrowserKey,
                child,
                .OBJC_ASSOCIATION_RETAIN_NONATOMIC
            )
        }

        child.frame = frame
        child.isHidden = false
        container.bringSubviewToFront(child)

        let lastUrl = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserUrlKey) as? String
        if reload != 0 || lastUrl != urlString {
            objc_setAssociatedObject(
                parentWebView,
                &embeddedReaderBrowserUrlKey,
                urlString,
                .OBJC_ASSOCIATION_RETAIN_NONATOMIC
            )
            child.load(URLRequest(url: url))
        }
    }
}

@_cdecl("plip_ios_update_reader_webview_bounds")
public func plipIOSUpdateReaderWebViewBounds(
    _ pointer: UnsafeMutableRawPointer,
    _ x: Double,
    _ y: Double,
    _ width: Double,
    _ height: Double
) {
    MainActor.assumeIsolated {
        let parentWebView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        guard let child = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserKey) as? WKWebView else {
            return
        }
        child.frame = CGRect(
            x: max(0, x),
            y: max(0, y),
            width: max(100, width),
            height: max(100, height)
        )
    }
}

@_cdecl("plip_ios_hide_reader_webview")
public func plipIOSHideReaderWebView(
    _ pointer: UnsafeMutableRawPointer,
    _ destroy: Int32
) {
    MainActor.assumeIsolated {
        let parentWebView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        guard let child = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserKey) as? WKWebView else {
            return
        }
        child.isHidden = true
        if destroy != 0 {
            child.stopLoading()
            child.removeFromSuperview()
            objc_setAssociatedObject(parentWebView, &embeddedReaderBrowserKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            objc_setAssociatedObject(parentWebView, &embeddedReaderBrowserUrlKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
    }
}
