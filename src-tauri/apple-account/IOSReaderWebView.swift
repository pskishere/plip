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

private let iosPauseWebViewMediaJS = """
(function(){
  try {
    var pauseIn = function(root) {
      if (!root) return;
      var media = root.querySelectorAll('video, audio');
      for (var i = 0; i < media.length; i++) {
        try { if (!media[i].paused) media[i].pause(); } catch (_) {}
      }
      var all = root.querySelectorAll('*');
      for (var k = 0; k < all.length; k++) {
        if (all[k].shadowRoot) pauseIn(all[k].shadowRoot);
      }
      var frames = root.querySelectorAll('iframe');
      for (var j = 0; j < frames.length; j++) {
        try {
          if (frames[j].contentDocument) pauseIn(frames[j].contentDocument);
        } catch (_) {}
        try {
          if (frames[j].contentWindow) {
            frames[j].contentWindow.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
          }
        } catch (_) {}
      }
    };
    pauseIn(document);
    if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
      window.speechSynthesis.cancel();
    }
  } catch (_) {}
})();
"""

private let iosInstallMediaObserverJS = """
(function(){
  if (window.__plipMediaPlayHookInstalled) return;
  window.__plipMediaPlayHookInstalled = true;
  var lastNotify = 0;
  var notify = function() {
    var now = Date.now();
    if (now - lastNotify < 180) return;
    lastNotify = now;
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.plipMediaPlay) {
        window.webkit.messageHandlers.plipMediaPlay.postMessage('play');
      }
    } catch (_) {}
  };
  document.addEventListener('play', function(ev) {
    var t = ev && ev.target;
    if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) notify();
  }, true);
  document.addEventListener('playing', function(ev) {
    var t = ev && ev.target;
    if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) notify();
  }, true);
})();
"""

private final class IOSReaderMediaMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var parentWebView: WKWebView?

    init(parentWebView: WKWebView) {
        self.parentWebView = parentWebView
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        parentWebView?.evaluateJavaScript(
            "window.dispatchEvent(new CustomEvent('plip-reader-webview-media-play'));",
            completionHandler: nil
        )
    }
}

@MainActor
private func iosPauseChildWebViewMedia(_ child: WKWebView) {
    if #available(iOS 15.0, *) {
        child.pauseAllMediaPlayback(completionHandler: nil)
    }
    child.evaluateJavaScript(iosPauseWebViewMediaJS, in: nil, in: .defaultClient, completionHandler: nil)
}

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
            let mediaHandler = IOSReaderMediaMessageHandler(parentWebView: parentWebView)
            config.userContentController.add(mediaHandler, name: "plipMediaPlay")
            config.userContentController.addUserScript(
                WKUserScript(
                    source: iosInstallMediaObserverJS,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: false
                )
            )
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
        iosSyncFloatingBarLayout(parentWebView: parentWebView, child: child)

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
        iosSyncFloatingBarLayout(parentWebView: parentWebView, child: child)
    }
}

@_cdecl("plip_ios_hide_reader_webview")
public func plipIOSHideReaderWebView(
    _ pointer: UnsafeMutableRawPointer,
    _ destroy: Int32
) {
    MainActor.assumeIsolated {
        let parentWebView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        iosHideFloatingBar(parentWebView: parentWebView, destroy: destroy != 0)
        guard let child = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserKey) as? WKWebView else {
            return
        }
        iosPauseChildWebViewMedia(child)
        child.isHidden = true
        if destroy != 0 {
            child.configuration.userContentController.removeScriptMessageHandler(forName: "plipMediaPlay")
            child.stopLoading()
            child.removeFromSuperview()
            objc_setAssociatedObject(parentWebView, &embeddedReaderBrowserKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            objc_setAssociatedObject(parentWebView, &embeddedReaderBrowserUrlKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
    }
}

@_cdecl("plip_ios_pause_reader_webview_media")
public func plipIOSPauseReaderWebViewMedia(_ pointer: UnsafeMutableRawPointer) {
    let parent = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let child = objc_getAssociatedObject(parent, &embeddedReaderBrowserKey) as? WKWebView else {
                return
            }
            iosPauseChildWebViewMedia(child)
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
                let readyComplete = (self.didFinishNav || rs == "complete") && !busy && ((textLen >= 120 && self.quietTicks >= 2) || self.quietTicks >= 12)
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
            let replyWithMedia: (Bool) -> Void = { mediaPlaying in
                let payload: [String: Any] = [
                    "url": child.url?.absoluteString ?? "",
                    "title": child.title ?? "",
                    "loading": child.isLoading,
                    "canGoBack": child.canGoBack,
                    "canGoForward": child.canGoForward,
                    "mediaPlaying": mediaPlaying,
                ]
                if let data = try? JSONSerialization.data(withJSONObject: payload),
                   let json = String(data: data, encoding: .utf8) {
                    readerReply(context, callback, 0, json)
                } else {
                    readerReply(context, callback, 1, "Failed to encode nav state")
                }
            }
            if #available(iOS 15.0, *) {
                child.requestMediaPlaybackState { state in
                    MainActor.assumeIsolated {
                        replyWithMedia(state == .playing)
                    }
                }
            } else {
                replyWithMedia(false)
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

// ---------------------------------------------------------------------------
// iOS native floating frosted URL pill (100% public UIKit APIs)
// ---------------------------------------------------------------------------

private var iosFloatingBarKey: UInt8 = 0

private struct IOSReaderBarConfig: Decodable {
    let visible: Bool
    let url: String
    let placeholder: String
    let loading: Bool
    let submitting: Bool
    let readerLabel: String
    let sourceLabel: String
    let reloadTooltip: String
    let externalTooltip: String
    let dismissTooltip: String
    let showExtract: Bool
    let extractLabel: String
    let extractTooltip: String
    let theme: String
    let accentColor: String
    let topOffset: Double
    let bannerPhase: String
    let bannerText: String
    let bannerDismissible: Bool
}

private struct IOSBarPalette {
    let isDark: Bool
    let blurStyle: UIBlurEffect.Style
    let paperTint: UIColor
    let surface: UIColor
    let surfaceMuted: UIColor
    let ink: UIColor
    let inkSoft: UIColor
    let inkMuted: UIColor
    let border: UIColor
    let accent: UIColor
    let shadowColor: UIColor
    let shadowOpacity: Float
}

private func iosParseColor(_ raw: String, fallback: UIColor) -> UIColor {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("#") {
        let hex = String(trimmed.dropFirst())
        if hex.count == 6, let value = UInt64(hex, radix: 16) {
            let r = CGFloat((value >> 16) & 0xFF) / 255.0
            let g = CGFloat((value >> 8) & 0xFF) / 255.0
            let b = CGFloat(value & 0xFF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
        if hex.count == 3, let value = UInt64(hex, radix: 16) {
            let r = CGFloat(((value >> 8) & 0xF) * 17) / 255.0
            let g = CGFloat(((value >> 4) & 0xF) * 17) / 255.0
            let b = CGFloat((value & 0xF) * 17) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
    }
    if trimmed.lowercased().hasPrefix("rgb") {
        if let open = trimmed.firstIndex(of: "("), let close = trimmed.lastIndex(of: ")"), open < close {
            let inner = trimmed[trimmed.index(after: open)..<close]
            let parts = inner
                .replacingOccurrences(of: "/", with: ",")
                .split { $0 == "," || $0 == " " }
                .compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            if parts.count >= 3 {
                let r = CGFloat(min(max(parts[0], 0), 255)) / 255.0
                let g = CGFloat(min(max(parts[1], 0), 255)) / 255.0
                let b = CGFloat(min(max(parts[2], 0), 255)) / 255.0
                let a = parts.count >= 4 ? CGFloat(min(max(parts[3], 0), 1)) : 1.0
                return UIColor(red: r, green: g, blue: b, alpha: a)
            }
        }
    }
    return fallback
}

private func iosPaletteFor(theme: String, accentHex: String) -> IOSBarPalette {
    switch theme {
    case "dark":
        let accent = iosParseColor(accentHex, fallback: UIColor(red: 0.20, green: 0.592, blue: 0.961, alpha: 1.0))
        return IOSBarPalette(
            isDark: true,
            blurStyle: .systemChromeMaterialDark,
            paperTint: UIColor(red: 0.125, green: 0.125, blue: 0.125, alpha: 0.78),
            surface: UIColor(red: 0.141, green: 0.141, blue: 0.141, alpha: 1.0),
            surfaceMuted: UIColor(red: 0.110, green: 0.110, blue: 0.110, alpha: 0.92),
            ink: UIColor(red: 0.722, green: 0.737, blue: 0.769, alpha: 1.0),
            inkSoft: UIColor(red: 0.541, green: 0.565, blue: 0.612, alpha: 1.0),
            inkMuted: UIColor(red: 0.396, green: 0.420, blue: 0.463, alpha: 1.0),
            border: UIColor(white: 1.0, alpha: 0.12),
            accent: accent,
            shadowColor: UIColor.black,
            shadowOpacity: 0.38
        )
    case "sepia":
        let accent = iosParseColor(accentHex, fallback: UIColor(red: 0.106, green: 0.533, blue: 0.933, alpha: 1.0))
        return IOSBarPalette(
            isDark: false,
            blurStyle: .systemChromeMaterialLight,
            paperTint: UIColor(red: 0.961, green: 0.945, blue: 0.910, alpha: 0.84),
            surface: UIColor(red: 0.984, green: 0.973, blue: 0.945, alpha: 1.0),
            surfaceMuted: UIColor(red: 0.937, green: 0.914, blue: 0.863, alpha: 0.95),
            ink: UIColor(red: 0.216, green: 0.204, blue: 0.180, alpha: 1.0),
            inkSoft: UIColor(red: 0.365, green: 0.392, blue: 0.431, alpha: 1.0),
            inkMuted: UIColor(red: 0.541, green: 0.569, blue: 0.612, alpha: 1.0),
            border: UIColor(red: 0.216, green: 0.204, blue: 0.180, alpha: 0.12),
            accent: accent,
            shadowColor: UIColor(red: 0.059, green: 0.090, blue: 0.165, alpha: 1.0),
            shadowOpacity: 0.13
        )
    default:
        let accent = iosParseColor(accentHex, fallback: UIColor(red: 0.106, green: 0.533, blue: 0.933, alpha: 1.0))
        return IOSBarPalette(
            isDark: false,
            blurStyle: .systemChromeMaterialLight,
            paperTint: UIColor(white: 1.0, alpha: 0.82),
            surface: UIColor.white,
            surfaceMuted: UIColor(red: 0.961, green: 0.961, blue: 0.961, alpha: 0.95),
            ink: UIColor(red: 0.129, green: 0.157, blue: 0.196, alpha: 1.0),
            inkSoft: UIColor(red: 0.365, green: 0.392, blue: 0.431, alpha: 1.0),
            inkMuted: UIColor(red: 0.541, green: 0.569, blue: 0.612, alpha: 1.0),
            border: UIColor(red: 0.129, green: 0.157, blue: 0.196, alpha: 0.09),
            accent: accent,
            shadowColor: UIColor(red: 0.059, green: 0.090, blue: 0.165, alpha: 1.0),
            shadowOpacity: 0.14
        )
    }
}

private let iosRefreshCwCGPath: CGPath = {
    let p = CGMutablePath()
    // Exact Ant Design `sync` (RefreshCw) geometry from IconfontIcons.tsx (optical viewBox "-92 -92 1208 1208").
    p.move(to: CGPoint(x: 168.0, y: 504.2))
    p.addCurve(to: CGPoint(x: 194.9, y: 378.2), control1: CGPoint(x: 169.0, y: 460.5), control2: CGPoint(x: 178.0, y: 418.1))
    p.addCurve(to: CGPoint(x: 268.6, y: 268.8), control1: CGPoint(x: 212.2, y: 337.2), control2: CGPoint(x: 237.0, y: 300.5))
    p.addCurve(to: CGPoint(x: 378.0, y: 195.0), control1: CGPoint(x: 300.2, y: 237.1), control2: CGPoint(x: 337.0, y: 212.3))
    p.addCurve(to: CGPoint(x: 511.9, y: 168.0), control1: CGPoint(x: 420.4, y: 177.1), control2: CGPoint(x: 465.4, y: 168.0))
    p.addCurve(to: CGPoint(x: 645.7, y: 195.0), control1: CGPoint(x: 558.4, y: 168.0), control2: CGPoint(x: 603.4, y: 177.1))
    p.addCurve(to: CGPoint(x: 755.0, y: 268.8), control1: CGPoint(x: 686.6, y: 212.3), control2: CGPoint(x: 723.4, y: 237.1))
    p.addCurve(to: CGPoint(x: 782.8, y: 300.2), control1: CGPoint(x: 764.9, y: 278.7), control2: CGPoint(x: 774.2, y: 289.2))
    p.addLine(to: CGPoint(x: 722.6, y: 347.2))
    p.addCurve(to: CGPoint(x: 725.6, y: 361.3), control1: CGPoint(x: 717.3, y: 351.3), control2: CGPoint(x: 719.1, y: 359.7))
    p.addLine(to: CGPoint(x: 901.3, y: 404.3))
    p.addCurve(to: CGPoint(x: 911.2, y: 396.6), control1: CGPoint(x: 906.3, y: 405.5), control2: CGPoint(x: 911.2, y: 401.7))
    p.addLine(to: CGPoint(x: 912.0, y: 215.7))
    p.addCurve(to: CGPoint(x: 899.1, y: 209.4), control1: CGPoint(x: 912.0, y: 209.0), control2: CGPoint(x: 904.3, y: 205.2))
    p.addLine(to: CGPoint(x: 842.7, y: 253.5))
    p.addCurve(to: CGPoint(x: 511.8, y: 92.0), control1: CGPoint(x: 765.8, y: 155.1), control2: CGPoint(x: 646.2, y: 92.0))
    p.addCurve(to: CGPoint(x: 92.0, y: 503.8), control1: CGPoint(x: 282.7, y: 92.0), control2: CGPoint(x: 96.3, y: 275.6))
    p.addCurve(to: CGPoint(x: 100.0, y: 512.0), control1: CGPoint(x: 91.9, y: 508.3), control2: CGPoint(x: 95.5, y: 512.0))
    p.addLine(to: CGPoint(x: 160.0, y: 512.0))
    p.addCurve(to: CGPoint(x: 168.0, y: 504.2), control1: CGPoint(x: 164.4, y: 512.0), control2: CGPoint(x: 167.9, y: 508.5))
    p.closeSubpath()

    p.move(to: CGPoint(x: 924.0, y: 512.0))
    p.addLine(to: CGPoint(x: 864.0, y: 512.0))
    p.addCurve(to: CGPoint(x: 856.0, y: 519.8), control1: CGPoint(x: 859.6, y: 512.0), control2: CGPoint(x: 856.1, y: 515.5))
    p.addCurve(to: CGPoint(x: 829.1, y: 645.8), control1: CGPoint(x: 855.0, y: 563.5), control2: CGPoint(x: 846.0, y: 605.9))
    p.addCurve(to: CGPoint(x: 755.4, y: 755.2), control1: CGPoint(x: 811.8, y: 686.8), control2: CGPoint(x: 787.0, y: 723.6))
    p.addCurve(to: CGPoint(x: 646.0, y: 829.0), control1: CGPoint(x: 723.8, y: 786.8), control2: CGPoint(x: 687.0, y: 811.7))
    p.addCurve(to: CGPoint(x: 512.1, y: 856.0), control1: CGPoint(x: 603.6, y: 846.9), control2: CGPoint(x: 558.6, y: 856.0))
    p.addCurve(to: CGPoint(x: 378.2, y: 829.0), control1: CGPoint(x: 465.6, y: 856.0), control2: CGPoint(x: 420.6, y: 846.9))
    p.addCurve(to: CGPoint(x: 268.9, y: 755.2), control1: CGPoint(x: 337.3, y: 811.7), control2: CGPoint(x: 300.5, y: 786.9))
    p.addCurve(to: CGPoint(x: 241.1, y: 723.8), control1: CGPoint(x: 259.0, y: 745.3), control2: CGPoint(x: 249.7, y: 734.8))
    p.addLine(to: CGPoint(x: 301.3, y: 676.8))
    p.addCurve(to: CGPoint(x: 298.3, y: 662.7), control1: CGPoint(x: 306.6, y: 672.7), control2: CGPoint(x: 304.8, y: 664.3))
    p.addLine(to: CGPoint(x: 122.6, y: 619.7))
    p.addCurve(to: CGPoint(x: 112.7, y: 627.4), control1: CGPoint(x: 117.6, y: 618.5), control2: CGPoint(x: 112.7, y: 622.3))
    p.addLine(to: CGPoint(x: 112.0, y: 808.4))
    p.addCurve(to: CGPoint(x: 124.9, y: 814.7), control1: CGPoint(x: 112.0, y: 815.1), control2: CGPoint(x: 119.7, y: 818.9))
    p.addLine(to: CGPoint(x: 181.3, y: 770.6))
    p.addCurve(to: CGPoint(x: 512.2, y: 932.0), control1: CGPoint(x: 258.2, y: 868.9), control2: CGPoint(x: 377.8, y: 932.0))
    p.addCurve(to: CGPoint(x: 932.0, y: 520.2), control1: CGPoint(x: 741.4, y: 932.0), control2: CGPoint(x: 927.7, y: 748.3))
    p.addCurve(to: CGPoint(x: 924.0, y: 512.0), control1: CGPoint(x: 932.1, y: 515.7), control2: CGPoint(x: 928.5, y: 512.0))
    p.closeSubpath()
    return p
}()

@MainActor
private func iosRefreshCwTemplateImage(size: CGFloat = 14.0) -> UIImage {
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size))
    let img = renderer.image { ctx in
        let cg = ctx.cgContext
        cg.setAllowsAntialiasing(true)
        cg.setShouldAntialias(true)
        let unit = size / 1208.0
        cg.translateBy(x: size / 2.0, y: size / 2.0)
        cg.scaleBy(x: unit, y: unit)
        cg.translateBy(x: -512.0, y: -512.0)
        cg.setFillColor(UIColor.black.cgColor)
        cg.addPath(iosRefreshCwCGPath)
        cg.fillPath()
    }
    return img.withRenderingMode(.alwaysTemplate)
}

@MainActor
private final class IOSPillActionButton: UIControl {
    private let iconView = UIImageView(frame: .zero)
    private let titleLabel = UILabel(frame: .zero)

    var showsTitle: Bool = true {
        didSet {
            if showsTitle != oldValue {
                titleLabel.isHidden = !showsTitle
                setNeedsLayout()
            }
        }
    }
    var isCompact: Bool = false {
        didSet {
            if isCompact != oldValue {
                setNeedsLayout()
            }
        }
    }
    var title: String = "" {
        didSet {
            titleLabel.text = title
            setNeedsLayout()
        }
    }
    var accentFill: UIColor = .systemBlue {
        didSet { backgroundColor = accentFill }
    }

    override var isHighlighted: Bool {
        didSet { updateAlpha() }
    }

    override var isEnabled: Bool {
        didSet { updateAlpha() }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isAccessibilityElement = true
        accessibilityTraits = .button
        layer.masksToBounds = false
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.12
        layer.shadowRadius = 2.0
        layer.shadowOffset = CGSize(width: 0, height: 1)

        let cfg = UIImage.SymbolConfiguration(pointSize: 9.5, weight: .medium)
        iconView.image = UIImage(systemName: "sparkles", withConfiguration: cfg)
        iconView.tintColor = .white
        iconView.contentMode = .scaleAspectFit
        iconView.isUserInteractionEnabled = false
        addSubview(iconView)

        titleLabel.font = .systemFont(ofSize: 11, weight: .medium)
        titleLabel.textColor = .white
        titleLabel.lineBreakMode = .byClipping
        titleLabel.numberOfLines = 1
        titleLabel.isUserInteractionEnabled = false
        addSubview(titleLabel)
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateAlpha() {
        alpha = !isEnabled ? 0.45 : (isHighlighted ? 0.72 : 1.0)
    }

    func preferredWidth(compact: Bool, showsTitle: Bool) -> CGFloat {
        if !showsTitle { return 24.0 }
        let hPad: CGFloat = compact ? 7.0 : 8.0
        let gap: CGFloat = 3.0
        let textW = ceil((title as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium)]).width)
        return hPad + 11.0 + gap + textW + hPad
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.cornerRadius = bounds.height / 2.0
        let iconSide: CGFloat = 11.0
        if showsTitle {
            titleLabel.isHidden = false
            let gap: CGFloat = 3.0
            let textSize = (title as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium)])
            let textW = ceil(textSize.width)
            let contentW = iconSide + gap + textW
            let startX = max(5.0, floor((bounds.width - contentW) / 2.0))
            iconView.frame = CGRect(x: startX, y: floor((bounds.height - iconSide) / 2.0), width: iconSide, height: iconSide)
            titleLabel.frame = CGRect(x: startX + iconSide + gap, y: 0, width: textW, height: bounds.height)
        } else {
            titleLabel.isHidden = true
            iconView.frame = CGRect(
                x: floor((bounds.width - iconSide) / 2.0),
                y: floor((bounds.height - iconSide) / 2.0),
                width: iconSide,
                height: iconSide
            )
        }
    }
}

@MainActor
private final class IOSReaderFloatingBarHostView: UIView {
    weak var hitPillView: UIView?
    weak var hitBannerView: UIView?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, alpha > 0.01 else { return nil }
        if let pill = hitPillView, !pill.isHidden, pill.frame.contains(point) {
            return super.hitTest(point, with: event)
        }
        if let banner = hitBannerView, !banner.isHidden, banner.frame.contains(point) {
            return super.hitTest(point, with: event)
        }
        return nil
    }
}

@MainActor
private final class IOSReaderFloatingBarController: NSObject, UITextFieldDelegate {
    private weak var parentWebView: WKWebView?
    private let hostView = IOSReaderFloatingBarHostView(frame: .zero)

    private let pillShadowBox = UIView(frame: .zero)
    private let pillEffectView = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterialLight))
    private let pillTintView = UIView(frame: .zero)

    private let urlField = UITextField(frame: .zero)
    private let reloadButton = UIButton(type: .system)
    private let extractButton = IOSPillActionButton(frame: .zero)
    private let segmentTrack = UIView(frame: .zero)
    private let readerButton = UIButton(type: .system)
    private let sourcePill = UIView(frame: .zero)
    private let sourceLabel = UILabel(frame: .zero)
    private let externalButton = UIButton(type: .system)

    private let bannerShadowBox = UIView(frame: .zero)
    private let bannerEffectView = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterialLight))
    private let bannerTintView = UIView(frame: .zero)
    private let bannerSpinner = UIActivityIndicatorView(style: .medium)
    private let bannerLabel = UILabel(frame: .zero)
    private let bannerCloseButton = UIButton(type: .system)

    private var onAction: (@convention(c) (UnsafePointer<CChar>) -> Void)?
    private var config: IOSReaderBarConfig?
    private var palette: IOSBarPalette = iosPaletteFor(theme: "light", accentHex: "#1b88ee")
    private var isEditingUrl = false
    private var isSpinning = false
    private var lastSyncedUrl = ""

    init(parentWebView: WKWebView) {
        self.parentWebView = parentWebView
        super.init()
        setupViews()
    }

    private func setupViews() {
        hostView.backgroundColor = .clear
        hostView.isHidden = true
        hostView.hitPillView = pillShadowBox
        hostView.hitBannerView = bannerShadowBox

        // URL Pill
        pillShadowBox.backgroundColor = .clear
        pillShadowBox.layer.masksToBounds = false
        hostView.addSubview(pillShadowBox)

        pillEffectView.layer.masksToBounds = true
        pillEffectView.layer.borderWidth = 0.5
        pillShadowBox.addSubview(pillEffectView)

        pillTintView.isUserInteractionEnabled = false
        pillEffectView.contentView.addSubview(pillTintView)

        urlField.font = .systemFont(ofSize: 12, weight: .regular)
        urlField.borderStyle = .none
        urlField.keyboardType = .URL
        urlField.returnKeyType = .go
        urlField.autocapitalizationType = .none
        urlField.autocorrectionType = .no
        urlField.spellCheckingType = .no
        urlField.clearButtonMode = .whileEditing
        urlField.delegate = self
        pillEffectView.contentView.addSubview(urlField)

        let symCfg = UIImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)
        reloadButton.setImage(iosRefreshCwTemplateImage(size: 14.0), for: .normal)
        reloadButton.contentHorizontalAlignment = .center
        reloadButton.contentVerticalAlignment = .center
        reloadButton.addTarget(self, action: #selector(handleReloadTap), for: .touchUpInside)
        pillEffectView.contentView.addSubview(reloadButton)

        extractButton.isHidden = true
        extractButton.addTarget(self, action: #selector(handleExtractTap), for: .touchUpInside)
        pillEffectView.contentView.addSubview(extractButton)

        segmentTrack.layer.masksToBounds = false
        pillEffectView.contentView.addSubview(segmentTrack)

        readerButton.titleLabel?.font = .systemFont(ofSize: 11, weight: .medium)
        readerButton.addTarget(self, action: #selector(handleReaderTap), for: .touchUpInside)
        segmentTrack.addSubview(readerButton)

        sourcePill.layer.masksToBounds = false
        sourcePill.isUserInteractionEnabled = false
        segmentTrack.addSubview(sourcePill)

        sourceLabel.font = .systemFont(ofSize: 11, weight: .medium)
        sourceLabel.textAlignment = .center
        sourcePill.addSubview(sourceLabel)

        externalButton.setImage(UIImage(systemName: "rectangle.portrait.and.arrow.right", withConfiguration: symCfg), for: .normal)
        externalButton.addTarget(self, action: #selector(handleExternalTap), for: .touchUpInside)
        pillEffectView.contentView.addSubview(externalButton)

        // Banner Pill
        bannerShadowBox.backgroundColor = .clear
        bannerShadowBox.layer.masksToBounds = false
        bannerShadowBox.isHidden = true
        hostView.addSubview(bannerShadowBox)

        bannerEffectView.layer.masksToBounds = true
        bannerEffectView.layer.borderWidth = 0.5
        bannerShadowBox.addSubview(bannerEffectView)

        bannerTintView.isUserInteractionEnabled = false
        bannerEffectView.contentView.addSubview(bannerTintView)

        bannerSpinner.transform = CGAffineTransform(scaleX: 0.65, y: 0.65)
        bannerSpinner.hidesWhenStopped = true
        bannerEffectView.contentView.addSubview(bannerSpinner)

        bannerLabel.font = .systemFont(ofSize: 11, weight: .medium)
        bannerLabel.lineBreakMode = .byTruncatingTail
        bannerLabel.numberOfLines = 1
        bannerEffectView.contentView.addSubview(bannerLabel)

        let closeCfg = UIImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold)
        bannerCloseButton.setImage(UIImage(systemName: "xmark", withConfiguration: closeCfg), for: .normal)
        bannerCloseButton.tintColor = UIColor.white.withAlphaComponent(0.85)
        bannerCloseButton.addTarget(self, action: #selector(handleDismissBannerTap), for: .touchUpInside)
        bannerEffectView.contentView.addSubview(bannerCloseButton)
    }

    func apply(
        config: IOSReaderBarConfig,
        onAction: @escaping @convention(c) (UnsafePointer<CChar>) -> Void,
        child: WKWebView?
    ) {
        self.onAction = onAction
        self.config = config
        self.lastSyncedUrl = config.url
        self.palette = iosPaletteFor(theme: config.theme, accentHex: config.accentColor)

        if !isEditingUrl {
            urlField.text = config.url
        }
        urlField.attributedPlaceholder = NSAttributedString(
            string: config.placeholder,
            attributes: [
                .font: UIFont.systemFont(ofSize: 12, weight: .regular),
                .foregroundColor: palette.inkMuted,
            ]
        )
        urlField.textColor = palette.ink
        urlField.keyboardAppearance = palette.isDark ? .dark : .light

        reloadButton.accessibilityLabel = config.reloadTooltip
        reloadButton.isEnabled = !config.submitting
        reloadButton.alpha = config.submitting ? 0.45 : 1.0
        reloadButton.tintColor = palette.inkSoft

        let showExtract = config.showExtract && !config.extractLabel.isEmpty
        extractButton.isHidden = !showExtract
        extractButton.title = config.extractLabel
        extractButton.accessibilityLabel = config.extractTooltip.isEmpty ? config.extractLabel : config.extractTooltip
        extractButton.isEnabled = !config.submitting && config.bannerPhase != "extracting"
        extractButton.accentFill = palette.accent

        readerButton.setTitle(config.readerLabel, for: .normal)
        readerButton.setTitleColor(palette.inkSoft, for: .normal)

        sourceLabel.text = config.sourceLabel
        sourceLabel.textColor = palette.accent

        externalButton.accessibilityLabel = config.externalTooltip
        externalButton.tintColor = palette.inkSoft

        bannerCloseButton.accessibilityLabel = config.dismissTooltip

        applyThemeStyling()
        updateBanner(config: config)

        if let child, !child.isHidden, config.visible {
            syncLayout(child: child)
            setReloadSpinning(config.loading || config.submitting)
        } else {
            hide(destroy: false)
        }
    }

    private func applyThemeStyling() {
        pillEffectView.effect = UIBlurEffect(style: palette.blurStyle)
        pillTintView.backgroundColor = palette.paperTint
        pillEffectView.layer.borderColor = (
            isEditingUrl ? palette.accent.withAlphaComponent(0.45) : palette.border
        ).cgColor

        pillShadowBox.layer.shadowColor = palette.shadowColor.cgColor
        pillShadowBox.layer.shadowOpacity = palette.shadowOpacity
        pillShadowBox.layer.shadowRadius = 14.0
        pillShadowBox.layer.shadowOffset = CGSize(width: 0, height: 6)

        segmentTrack.backgroundColor = palette.surfaceMuted
        sourcePill.backgroundColor = palette.surface
        sourcePill.layer.shadowColor = UIColor.black.cgColor
        sourcePill.layer.shadowOpacity = 0.08
        sourcePill.layer.shadowRadius = 2.0
        sourcePill.layer.shadowOffset = CGSize(width: 0, height: 1)
    }

    private func updateBanner(config: IOSReaderBarConfig) {
        let showBanner = config.bannerPhase != "idle" && !config.bannerText.isEmpty
        bannerShadowBox.isHidden = !showBanner
        guard showBanner else {
            bannerSpinner.stopAnimating()
            return
        }
        let isBusy = config.bannerPhase == "waiting" || config.bannerPhase == "extracting"
        bannerLabel.text = config.bannerText
        bannerCloseButton.isHidden = !config.bannerDismissible
        bannerEffectView.effect = UIBlurEffect(style: palette.blurStyle)

        if isBusy {
            bannerTintView.backgroundColor = palette.paperTint
            bannerEffectView.layer.borderColor = palette.border.cgColor
            bannerLabel.textColor = palette.inkSoft
            bannerSpinner.color = palette.accent
            bannerSpinner.startAnimating()
            bannerShadowBox.layer.shadowColor = palette.shadowColor.cgColor
            bannerShadowBox.layer.shadowOpacity = palette.shadowOpacity * 0.85
            bannerShadowBox.layer.shadowRadius = 10.0
            bannerShadowBox.layer.shadowOffset = CGSize(width: 0, height: 4)
        } else {
            bannerTintView.backgroundColor = palette.accent
            bannerEffectView.layer.borderColor = UIColor.clear.cgColor
            bannerLabel.textColor = .white
            bannerSpinner.stopAnimating()
            bannerShadowBox.layer.shadowColor = UIColor.black.cgColor
            bannerShadowBox.layer.shadowOpacity = 0.18
            bannerShadowBox.layer.shadowRadius = 8.0
            bannerShadowBox.layer.shadowOffset = CGSize(width: 0, height: 3)
        }
    }

    private func setReloadSpinning(_ spin: Bool) {
        guard spin != isSpinning else { return }
        isSpinning = spin
        if spin {
            let anim = CABasicAnimation(keyPath: "transform.rotation.z")
            anim.fromValue = 0.0
            anim.toValue = Double.pi * 2.0
            anim.duration = 0.85
            anim.repeatCount = .infinity
            reloadButton.imageView?.layer.add(anim, forKey: "plipSpin")
        } else {
            reloadButton.imageView?.layer.removeAnimation(forKey: "plipSpin")
        }
    }

    func syncLayout(child: WKWebView) {
        guard let config, config.visible, !child.isHidden, let container = child.superview else {
            hostView.isHidden = true
            setReloadSpinning(false)
            bannerSpinner.stopAnimating()
            return
        }
        if hostView.superview !== container {
            hostView.removeFromSuperview()
            container.addSubview(hostView)
        }
        hostView.frame = child.frame
        hostView.isHidden = false
        container.bringSubviewToFront(hostView)

        let w = hostView.bounds.width
        guard w > 40 else { return }

        let hPad: CGFloat = w < 640 ? 12.0 : 24.0
        let pillW = min(768.0, max(200.0, w - hPad * 2.0))
        let pillH: CGFloat = 36.0
        let pillX = floor((w - pillW) / 2.0)
        let pillY = CGFloat(max(4.0, config.topOffset))

        pillShadowBox.frame = CGRect(x: pillX, y: pillY, width: pillW, height: pillH)
        let pillBounds = CGRect(origin: .zero, size: CGSize(width: pillW, height: pillH))
        pillEffectView.frame = pillBounds
        pillEffectView.layer.cornerRadius = pillH / 2.0
        pillTintView.frame = pillBounds
        pillShadowBox.layer.shadowPath = UIBezierPath(roundedRect: pillBounds, cornerRadius: pillH / 2.0).cgPath

        let compact = w < 420
        let padR: CGFloat = 4.0
        let padL: CGFloat = 10.0
        let gap: CGFloat = compact ? 2.0 : 4.0
        let btnSize: CGFloat = 28.0
        let btnY: CGFloat = 4.0

        let extX = pillW - padR - btnSize
        externalButton.frame = CGRect(x: extX, y: btnY, width: btnSize, height: btnSize)

        let segTextPad: CGFloat = compact ? 16.0 : 20.0
        let readerTextW = ceil((config.readerLabel as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium)]).width)
        let sourceTextW = ceil((config.sourceLabel as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium)]).width)
        let readerW = readerTextW + segTextPad
        let sourceW = sourceTextW + segTextPad
        let segPad: CGFloat = 2.0
        let segW = segPad * 2.0 + readerW + sourceW
        let segX = extX - gap - segW
        segmentTrack.frame = CGRect(x: segX, y: btnY, width: segW, height: btnSize)
        segmentTrack.layer.cornerRadius = btnSize / 2.0
        readerButton.frame = CGRect(x: segPad, y: segPad, width: readerW, height: btnSize - segPad * 2.0)
        sourcePill.frame = CGRect(x: segPad + readerW, y: segPad, width: sourceW, height: btnSize - segPad * 2.0)
        sourcePill.layer.cornerRadius = sourcePill.bounds.height / 2.0
        sourceLabel.frame = sourcePill.bounds

        let reloadRightAnchor: CGFloat
        if !extractButton.isHidden {
            let extractH: CGFloat = btnSize - segPad * 2.0
            let extractY: CGFloat = floor((pillH - extractH) / 2.0)
            extractButton.isCompact = compact
            let fullExtractW = extractButton.preferredWidth(compact: compact, showsTitle: true)
            let availableForUrlAndExtract = segX - gap - btnSize - gap - padL
            let showTitle = fullExtractW + gap + 56.0 <= availableForUrlAndExtract
            extractButton.showsTitle = showTitle
            let extractW = showTitle ? fullExtractW : extractH
            let extractX = segX - gap - extractW
            extractButton.frame = CGRect(x: extractX, y: extractY, width: extractW, height: extractH)
            reloadRightAnchor = extractX
        } else {
            reloadRightAnchor = segX
        }

        let reloadX = reloadRightAnchor - gap - btnSize
        reloadButton.frame = CGRect(x: reloadX, y: btnY, width: btnSize, height: btnSize)

        let fieldW = max(36.0, reloadX - gap - padL)
        urlField.frame = CGRect(x: padL, y: 4.0, width: fieldW, height: 28.0)

        // Optional status banner pill 6pt below URL pill
        if !bannerShadowBox.isHidden {
            let isBusy = config.bannerPhase == "waiting" || config.bannerPhase == "extracting"
            let hasClose = !bannerCloseButton.isHidden
            let textW = ceil((config.bannerText as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 11, weight: .medium)]).width)
            let spinnerSlot: CGFloat = isBusy ? 18.0 : 0.0
            let closeSlot: CGFloat = hasClose ? 22.0 : 0.0
            let bannerH: CGFloat = 26.0
            let desiredW = 24.0 + spinnerSlot + textW + closeSlot
            let bannerW = min(max(120.0, pillW), max(96.0, desiredW))
            let bannerX = floor((w - bannerW) / 2.0)
            let bannerY = pillY + pillH + 6.0

            bannerShadowBox.frame = CGRect(x: bannerX, y: bannerY, width: bannerW, height: bannerH)
            let bBounds = CGRect(origin: .zero, size: CGSize(width: bannerW, height: bannerH))
            bannerEffectView.frame = bBounds
            bannerEffectView.layer.cornerRadius = bannerH / 2.0
            bannerTintView.frame = bBounds
            bannerShadowBox.layer.shadowPath = UIBezierPath(roundedRect: bBounds, cornerRadius: bannerH / 2.0).cgPath

            var cursorX: CGFloat = 12.0
            if isBusy {
                bannerSpinner.center = CGPoint(x: cursorX + 6.0, y: bannerH / 2.0)
                cursorX += 18.0
            }
            let rightReserve: CGFloat = hasClose ? 26.0 : 12.0
            bannerLabel.frame = CGRect(x: cursorX, y: 0, width: max(20.0, bannerW - cursorX - rightReserve), height: bannerH)
            if hasClose {
                bannerCloseButton.frame = CGRect(x: bannerW - 24.0, y: floor((bannerH - 20.0) / 2.0), width: 20.0, height: 20.0)
            }
        }
    }

    func hide(destroy: Bool) {
        hostView.endEditing(true)
        isEditingUrl = false
        setReloadSpinning(false)
        bannerSpinner.stopAnimating()
        hostView.isHidden = true
        if destroy {
            hostView.removeFromSuperview()
            if let parentWebView {
                objc_setAssociatedObject(parentWebView, &iosFloatingBarKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            }
        }
    }

    private func emitAction(_ action: String, url: String?) {
        guard let onAction else { return }
        var dict: [String: Any] = ["action": action]
        if let url, !url.isEmpty {
            dict["url"] = url
        }
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let json = String(data: data, encoding: .utf8)
        else { return }
        json.withCString { ptr in
            onAction(ptr)
        }
    }

    @objc private func handleReaderTap() {
        hostView.endEditing(true)
        emitAction("switch_reader", url: nil)
    }

    @objc private func handleReloadTap() {
        let trimmed = (urlField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let resolved = trimmed.isEmpty ? lastSyncedUrl : trimmed
        if !resolved.isEmpty { lastSyncedUrl = resolved }
        hostView.endEditing(true)
        emitAction("reload", url: resolved)
    }

    @objc private func handleExtractTap() {
        hostView.endEditing(true)
        emitAction("extract", url: lastSyncedUrl)
    }

    @objc private func handleExternalTap() {
        hostView.endEditing(true)
        emitAction("open_external", url: lastSyncedUrl)
    }

    @objc private func handleDismissBannerTap() {
        emitAction("dismiss_banner", url: nil)
    }

    // MARK: UITextFieldDelegate

    func textFieldDidBeginEditing(_ textField: UITextField) {
        isEditingUrl = true
        pillEffectView.layer.borderColor = palette.accent.withAlphaComponent(0.45).cgColor
    }

    func textFieldDidEndEditing(_ textField: UITextField) {
        isEditingUrl = false
        pillEffectView.layer.borderColor = palette.border.cgColor
        textField.text = lastSyncedUrl
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        let trimmed = (textField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        isEditingUrl = false
        textField.resignFirstResponder()
        if !trimmed.isEmpty {
            lastSyncedUrl = trimmed
            textField.text = trimmed
            emitAction("navigate", url: trimmed)
        }
        return true
    }
}

@MainActor
private func iosSyncFloatingBarLayout(parentWebView: WKWebView, child: WKWebView) {
    guard let controller = objc_getAssociatedObject(parentWebView, &iosFloatingBarKey) as? IOSReaderFloatingBarController else {
        return
    }
    controller.syncLayout(child: child)
}

@MainActor
private func iosHideFloatingBar(parentWebView: WKWebView, destroy: Bool) {
    guard let controller = objc_getAssociatedObject(parentWebView, &iosFloatingBarKey) as? IOSReaderFloatingBarController else {
        return
    }
    controller.hide(destroy: destroy)
}

@_cdecl("plip_ios_sync_reader_bar")
public func plipIOSSyncReaderBar(
    _ pointer: UnsafeMutableRawPointer,
    _ jsonPtr: UnsafePointer<CChar>,
    _ onAction: @escaping @convention(c) (UnsafePointer<CChar>) -> Void
) {
    let json = String(cString: jsonPtr)
    let parentWebView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let data = json.data(using: .utf8),
                  let config = try? JSONDecoder().decode(IOSReaderBarConfig.self, from: data)
            else { return }
            let controller: IOSReaderFloatingBarController
            if let existing = objc_getAssociatedObject(parentWebView, &iosFloatingBarKey) as? IOSReaderFloatingBarController {
                controller = existing
            } else {
                controller = IOSReaderFloatingBarController(parentWebView: parentWebView)
                objc_setAssociatedObject(parentWebView, &iosFloatingBarKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            }
            let child = objc_getAssociatedObject(parentWebView, &embeddedReaderBrowserKey) as? WKWebView
            controller.apply(config: config, onAction: onAction, child: child)
        }
    }
}
