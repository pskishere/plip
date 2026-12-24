import UIKit
import WebKit

private var embeddedReaderBrowserKey: UInt8 = 0
private var embeddedReaderBrowserUrlKey: UInt8 = 0

private let iosMobileUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
private let iosDesktopUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

private let iosReadinessProbeJS = """
(function(){
  try {
    var rs = document.readyState || '';
    var body = document.body;
    var textLen = body ? (body.innerText || '').replace(/\\s+/g, ' ').trim().length : 0;
    var busy = !!document.querySelector('[aria-busy="true"], .skeleton, .loading-spinner, [data-testid="loading"]');
    var imgs = document.querySelectorAll('img[data-src], img[data-lazy-src], img[data-original], img[data-actualsrc], img[loading="lazy"]');
    var scrollH = Math.max(body ? body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
    return JSON.stringify({
      rs: rs,
      textLen: textLen,
      busy: busy,
      hasLazy: imgs.length > 0 && scrollH > (window.innerHeight || 800) * 1.15
    });
  } catch (_) {
    return '{"rs":"complete","textLen":0,"busy":false,"hasLazy":false}';
  }
})()
"""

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
            config.websiteDataStore = .default()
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

@_cdecl("plip_ios_reader_go_back")
public func plipIOSReaderGoBack(_ pointer: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        guard let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView else { return }
        if child.canGoBack { child.goBack() }
    }
}

@_cdecl("plip_ios_reader_go_forward")
public func plipIOSReaderGoForward(_ pointer: UnsafeMutableRawPointer) {
    MainActor.assumeIsolated {
        let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        guard let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView else { return }
        if child.canGoForward { child.goForward() }
    }
}

@_cdecl("plip_ios_reader_set_desktop_ua")
public func plipIOSReaderSetDesktopUA(_ pointer: UnsafeMutableRawPointer, _ desktop: Int32) {
    MainActor.assumeIsolated {
        let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        guard let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView else { return }
        child.customUserAgent = desktop != 0 ? iosDesktopUA : iosMobileUA
        child.reload()
    }
}

private func readerReply(
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void,
    _ status: Int32,
    _ message: String
) {
    message.withCString { pointer in
        callback(context, status, pointer)
    }
}

private func readerKeyWindow() -> UIWindow? {
    UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap(\.windows)
        .first { $0.isKeyWindow }
}

@MainActor
private final class ReaderPageFetch: NSObject, WKNavigationDelegate {
    private static var active: [ObjectIdentifier: ReaderPageFetch] = [:]
    private let webView: WKWebView
    private let collectorScript: String
    private let reply: (Int32, String) -> Void
    private var finished = false
    private var capturing = false
    private var didFinishNav = false
    private var lastTextLen = -1
    private var quietTicks = 0
    private var pollTimer: Timer?

    static func start(
        urlString: String,
        desktopMode: Bool,
        collectorScript: String,
        reply: @escaping (Int32, String) -> Void
    ) {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let window = readerKeyWindow()
        else {
            reply(1, "Invalid article URL")
            return
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.mediaTypesRequiringUserActionForPlayback = .all
        let size = desktopMode ? CGSize(width: 1280, height: 900) : CGSize(width: 390, height: 844)
        let webView = WKWebView(frame: CGRect(x: -10000, y: 0, width: size.width, height: size.height), configuration: config)
        webView.customUserAgent = desktopMode ? iosDesktopUA : iosMobileUA
        webView.isUserInteractionEnabled = false
        let fetch = ReaderPageFetch(webView: webView, collectorScript: collectorScript, reply: reply)
        webView.navigationDelegate = fetch
        window.addSubview(webView)
        active[ObjectIdentifier(fetch)] = fetch
        fetch.armTimers()
        webView.load(URLRequest(url: url))
    }

    private init(webView: WKWebView, collectorScript: String, reply: @escaping (Int32, String) -> Void) {
        self.webView = webView
        self.collectorScript = collectorScript
        self.reply = reply
    }

    private func armTimers() {
        pollTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.pollReadiness()
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
            MainActor.assumeIsolated { self?.beginHydrateAndCapture(hasLazy: false) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 12.0) { [weak self] in
            MainActor.assumeIsolated { self?.finish(1, "WebView scraper timed out") }
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let scheme = navigationAction.request.url?.scheme?.lowercased()
        if scheme == nil || scheme == "http" || scheme == "https" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        didFinishNav = true
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.code == NSURLErrorCancelled { return }
        finish(1, error.localizedDescription)
    }

    private func pollReadiness() {
        guard !finished, !capturing else { return }
        webView.evaluateJavaScript(iosReadinessProbeJS, in: nil, in: .defaultClient) { [weak self] result in
            MainActor.assumeIsolated {
                guard let self, !self.finished, !self.capturing else { return }
                guard case .success(let raw) = result,
                      let jsonStr = raw as? String,
                      let data = jsonStr.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                else { return }

                let rs = (obj["rs"] as? String) ?? ""
                let textLen = (obj["textLen"] as? Int) ?? 0
                let busy = (obj["busy"] as? Bool) ?? false
                let hasLazy = (obj["hasLazy"] as? Bool) ?? false

                if textLen == self.lastTextLen {
                    self.quietTicks += 1
                } else {
                    self.lastTextLen = textLen
                    self.quietTicks = 0
                }

                let readyRich = textLen >= 300 && !busy && self.quietTicks >= 2
                let readyComplete = (self.didFinishNav || rs == "complete") && !busy && self.quietTicks >= 2
                if readyRich || readyComplete {
                    self.beginHydrateAndCapture(hasLazy: hasLazy)
                }
            }
        }
    }

    private func beginHydrateAndCapture(hasLazy: Bool) {
        guard !finished, !capturing else { return }
        capturing = true
        pollTimer?.invalidate()
        pollTimer = nil

        if !hasLazy {
            capture()
            return
        }

        let scrollJS = """
        (function(){
          var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
          window.scrollTo(0, Math.round(h * 0.35));
          setTimeout(function(){ window.scrollTo(0, Math.round(h * 0.72)); }, 110);
          setTimeout(function(){ window.scrollTo(0, Math.max(0, h - (window.innerHeight || 844))); }, 220);
          setTimeout(function(){ window.scrollTo(0, 0); }, 340);
          return 'ok';
        })()
        """
        webView.evaluateJavaScript(scrollJS, in: nil, in: .defaultClient) { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
                MainActor.assumeIsolated { self?.capture() }
            }
        }
    }

    private func capture() {
        guard !finished else { return }
        webView.evaluateJavaScript(collectorScript, in: nil, in: .defaultClient) { [weak self] result in
            MainActor.assumeIsolated {
                guard let self, !self.finished else { return }
                switch result {
                case .success(let value):
                    if let message = value as? String, !message.isEmpty {
                        if message.hasPrefix("ERR:") {
                            self.finish(1, String(message.dropFirst(4)))
                        } else {
                            self.finish(0, message)
                        }
                    } else {
                        self.finish(1, "WebView scraper failed")
                    }
                case .failure(let error):
                    self.finish(1, error.localizedDescription)
                }
            }
        }
    }

    private func finish(_ status: Int32, _ message: String) {
        guard !finished else { return }
        finished = true
        pollTimer?.invalidate()
        pollTimer = nil
        let callback = reply
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.removeFromSuperview()
        Self.active[ObjectIdentifier(self)] = nil
        callback(status, message)
    }
}

@_cdecl("plip_ios_eval_reader_webview")
public func plipIOSEvalReaderWebView(
    _ pointer: UnsafeMutableRawPointer,
    _ scriptPtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let script = String(cString: scriptPtr)
    let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let child else {
                readerReply(context, callback, 1, "Embedded browser is not open")
                return
            }
            let box = ReaderOnce()
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                box.send(context, callback, 1, "Embedded browser capture timed out")
            }
            child.evaluateJavaScript(script, in: nil, in: .defaultClient) { result in
                switch result {
                case .success(let value):
                    if let message = value as? String {
                        if message.hasPrefix("ERR:") {
                            box.send(context, callback, 1, String(message.dropFirst(4)))
                        } else {
                            box.send(context, callback, 0, message)
                        }
                    } else {
                        box.send(context, callback, 0, "")
                    }
                case .failure(let error):
                    box.send(context, callback, 1, error.localizedDescription)
                }
            }
        }
    }
}

@_cdecl("plip_ios_reader_nav_state")
public func plipIOSReaderNavState(
    _ pointer: UnsafeMutableRawPointer,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let child else {
                readerReply(context, callback, 1, "Embedded browser is not open")
                return
            }
            let payload: [String: Any] = [
                "url": child.url?.absoluteString ?? "",
                "title": child.title ?? "",
                "loading": child.isLoading,
                "canGoBack": child.canGoBack,
                "canGoForward": child.canGoForward,
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                readerReply(context, callback, 0, json)
            } else {
                readerReply(context, callback, 1, "Failed to encode nav state")
            }
        }
    }
}

@_cdecl("plip_ios_scrape_webpage")
public func plipIOSScrapeWebpage(
    _ urlPtr: UnsafePointer<CChar>,
    _ desktopMode: Int32,
    _ scriptPtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let urlString = String(cString: urlPtr)
    let script = String(cString: scriptPtr)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            ReaderPageFetch.start(
                urlString: urlString,
                desktopMode: desktopMode != 0,
                collectorScript: script
            ) { status, message in
                readerReply(context, callback, status, message)
            }
        }
    }
}

private final class ReaderOnce {
    private var sent = false
    func send(
        _ context: UnsafeMutableRawPointer?,
        _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void,
        _ status: Int32,
        _ message: String
    ) {
        guard !sent else { return }
        sent = true
        readerReply(context, callback, status, message)
    }
}
