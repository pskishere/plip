import AppKit
import Foundation
import WebKit

private func macReaderReply(
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void,
    _ status: Int32,
    _ message: String
) {
    message.withCString { pointer in
        callback(context, status, pointer)
    }
}

private final class MacReaderOnce {
    private var sent = false
    func send(
        _ context: UnsafeMutableRawPointer?,
        _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void,
        _ status: Int32,
        _ message: String
    ) {
        guard !sent else { return }
        sent = true
        macReaderReply(context, callback, status, message)
    }
}

private let macReadinessProbeJS = """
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
      hasLazy: imgs.length > 0 && scrollH > (window.innerHeight || 800) * 1.15,
      scrollH: scrollH
    });
  } catch (_) {
    return '{"rs":"complete","textLen":0,"busy":false,"hasLazy":false,"scrollH":0}';
  }
})()
"""

@MainActor
private final class MacPageScrapeSession: NSObject, WKNavigationDelegate {
    private static var active: [ObjectIdentifier: MacPageScrapeSession] = [:]

    private let window: NSWindow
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
        userAgent: String,
        collectorScript: String,
        reply: @escaping (Int32, String) -> Void
    ) {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https"
        else {
            reply(1, "Invalid webpage URL")
            return
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.mediaTypesRequiringUserActionForPlayback = .all

        let frame = CGRect(x: 0, y: 0, width: 1280, height: 900)
        let webView = WKWebView(frame: frame, configuration: config)
        if !userAgent.isEmpty {
            webView.customUserAgent = userAgent
        }

        let hostWindow = NSWindow(
            contentRect: NSRect(x: -16000, y: -16000, width: 1280, height: 900),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        hostWindow.isReleasedWhenClosed = false
        hostWindow.alphaValue = 0.0
        hostWindow.ignoresMouseEvents = true
        hostWindow.contentView = webView
        hostWindow.orderBack(nil)

        let session = MacPageScrapeSession(
            window: hostWindow,
            webView: webView,
            collectorScript: collectorScript,
            reply: reply
        )
        webView.navigationDelegate = session
        active[ObjectIdentifier(session)] = session
        session.armTimers()
        webView.load(URLRequest(url: url))
    }

    private init(
        window: NSWindow,
        webView: WKWebView,
        collectorScript: String,
        reply: @escaping (Int32, String) -> Void
    ) {
        self.window = window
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
        webView.evaluateJavaScript(macReadinessProbeJS, in: nil, in: .defaultClient) { [weak self] result in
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
            runCapture()
            return
        }

        let scrollJS = """
        (function(){
          var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
          window.scrollTo(0, Math.round(h * 0.35));
          setTimeout(function(){ window.scrollTo(0, Math.round(h * 0.72)); }, 110);
          setTimeout(function(){ window.scrollTo(0, Math.max(0, h - (window.innerHeight || 900))); }, 220);
          setTimeout(function(){ window.scrollTo(0, 0); }, 340);
          return 'ok';
        })()
        """
        webView.evaluateJavaScript(scrollJS, in: nil, in: .defaultClient) { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
                MainActor.assumeIsolated { self?.runCapture() }
            }
        }
    }

    private func runCapture() {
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
                        self.finish(1, "WebView scraper returned empty snapshot")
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
        window.contentView = nil
        window.close()
        Self.active[ObjectIdentifier(self)] = nil
        callback(status, message)
    }
}

@_cdecl("plip_macos_eval_webview")
public func plipMacOSEvalWebView(
    _ pointer: UnsafeMutableRawPointer,
    _ scriptPtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let script = String(cString: scriptPtr)
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            let box = MacReaderOnce()
            DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) {
                box.send(context, callback, 1, "Embedded browser capture timed out")
            }
            webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { result in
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

@_cdecl("plip_macos_scrape_webpage")
public func plipMacOSScrapeWebpage(
    _ urlPtr: UnsafePointer<CChar>,
    _ uaPtr: UnsafePointer<CChar>,
    _ scriptPtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let urlString = String(cString: urlPtr)
    let userAgent = String(cString: uaPtr)
    let script = String(cString: scriptPtr)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            MacPageScrapeSession.start(urlString: urlString, userAgent: userAgent, collectorScript: script) { status, message in
                macReaderReply(context, callback, status, message)
            }
        }
    }
}

@_cdecl("plip_macos_webview_nav_state")
public func plipMacOSWebViewNavState(
    _ pointer: UnsafeMutableRawPointer,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            let payload: [String: Any] = [
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
                "loading": webView.isLoading,
                "canGoBack": webView.canGoBack,
                "canGoForward": webView.canGoForward,
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                macReaderReply(context, callback, 0, json)
            } else {
                macReaderReply(context, callback, 1, "Failed to encode nav state")
            }
        }
    }
}

@_cdecl("plip_macos_webview_go_back")
public func plipMacOSWebViewGoBack(_ pointer: UnsafeMutableRawPointer) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            if webView.canGoBack {
                webView.goBack()
            }
        }
    }
}

@_cdecl("plip_macos_webview_go_forward")
public func plipMacOSWebViewGoForward(_ pointer: UnsafeMutableRawPointer) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            if webView.canGoForward {
                webView.goForward()
            }
        }
    }
}

@_cdecl("plip_macos_webview_set_ua")
public func plipMacOSWebViewSetUA(
    _ pointer: UnsafeMutableRawPointer,
    _ uaPtr: UnsafePointer<CChar>,
    _ reload: Int32
) {
    let ua = String(cString: uaPtr)
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            webView.customUserAgent = ua.isEmpty ? nil : ua
            if reload != 0 {
                webView.reload()
            }
        }
    }
}
