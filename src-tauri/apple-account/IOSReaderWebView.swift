import UIKit
import WebKit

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

private let readerPageSnapshotJS = """
(function(){
  try {
    var imgs = document.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
      var src = img.getAttribute('src') || '';
      if (lazy && (!src || src.indexOf('data:') === 0)) img.setAttribute('src', lazy);
    }
    var raw = (document.documentElement ? document.documentElement.outerHTML : '').slice(0, 1500000);
    return JSON.stringify({url: location.href, title: document.title || '', html: raw});
  } catch (err) {
    return 'ERR:' + String(err && err.message ? err.message : err);
  }
})()
"""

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
    private let reply: (Int32, String) -> Void
    private var finished = false
    private var generation = 0

    static func start(urlString: String, reply: @escaping (Int32, String) -> Void) {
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
        let webView = WKWebView(frame: CGRect(x: -10000, y: 0, width: 390, height: 844), configuration: config)
        webView.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
        webView.isUserInteractionEnabled = false
        let fetch = ReaderPageFetch(webView: webView, reply: reply)
        webView.navigationDelegate = fetch
        window.addSubview(webView)
        active[ObjectIdentifier(fetch)] = fetch
        fetch.armTimers()
        webView.load(URLRequest(url: url))
    }

    private init(webView: WKWebView, reply: @escaping (Int32, String) -> Void) {
        self.webView = webView
        self.reply = reply
    }

    private func armTimers() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) { [weak self] in
            MainActor.assumeIsolated { self?.capture() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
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
        guard !finished else { return }
        generation += 1
        let token = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, token == self.generation else { return }
                self.capture()
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
    }

    private func capture() {
        guard !finished else { return }
        generation += 1
        webView.evaluateJavaScript(readerPageSnapshotJS) { [weak self] result, error in
            MainActor.assumeIsolated {
                guard let self, !self.finished else { return }
                if let message = result as? String, !message.isEmpty {
                    if message.hasPrefix("ERR:") {
                        self.finish(1, String(message.dropFirst(4)))
                    } else {
                        self.finish(0, message)
                    }
                    return
                }
                self.finish(1, error?.localizedDescription ?? "WebView scraper failed")
            }
        }
    }

    private func finish(_ status: Int32, _ message: String) {
        guard !finished else { return }
        finished = true
        let callback = reply
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.removeFromSuperview()
        Self.active[ObjectIdentifier(self)] = nil
        callback(status, message)
    }
}

@_cdecl("plip_ios_capture_reader_webview")
public func plipIOSCaptureReaderWebView(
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
            let box = ReaderOnce()
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
                box.send(context, callback, 1, "Embedded browser capture timed out")
            }
            child.evaluateJavaScript(readerPageSnapshotJS) { result, error in
                if let message = result as? String, !message.isEmpty {
                    if message.hasPrefix("ERR:") {
                        box.send(context, callback, 1, String(message.dropFirst(4)))
                    } else {
                        box.send(context, callback, 0, message)
                    }
                    return
                }
                box.send(context, callback, 1, error?.localizedDescription ?? "Embedded browser capture failed")
            }
        }
    }
}

@_cdecl("plip_ios_scrape_webpage")
public func plipIOSScrapeWebpage(
    _ urlPtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let urlString = String(cString: urlPtr)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            ReaderPageFetch.start(urlString: urlString) { status, message in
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
