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
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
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

private let macPauseWebViewMediaJS = """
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

private let macInstallMediaObserverJS = """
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
  var checkActive = function() {
    try {
      var list = document.querySelectorAll('video, audio');
      for (var i = 0; i < list.length; i++) {
        if (!list[i].paused && !list[i].ended && list[i].readyState > 1) {
          notify();
          return;
        }
      }
    } catch (_) {}
  };
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    checkActive();
  } else {
    document.addEventListener('DOMContentLoaded', checkActive, { once: true });
  }
})();
"""

private var macMediaObserverInstalledKey: UInt8 = 0

private final class MacReaderMediaMessageHandler: NSObject, WKScriptMessageHandler {
    private let onPlay: @convention(c) () -> Void

    init(onPlay: @escaping @convention(c) () -> Void) {
        self.onPlay = onPlay
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        onPlay()
    }
}

@_cdecl("plip_macos_webview_install_media_observer")
public func plipMacOSWebViewInstallMediaObserver(
    _ pointer: UnsafeMutableRawPointer,
    _ onPlay: @escaping @convention(c) () -> Void
) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            if objc_getAssociatedObject(webView, &macMediaObserverInstalledKey) == nil {
                let controller = webView.configuration.userContentController
                let handler = MacReaderMediaMessageHandler(onPlay: onPlay)
                controller.add(handler, name: "plipMediaPlay")
                let script = WKUserScript(
                    source: macInstallMediaObserverJS,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: false
                )
                controller.addUserScript(script)
                objc_setAssociatedObject(
                    webView,
                    &macMediaObserverInstalledKey,
                    NSNumber(value: true),
                    .OBJC_ASSOCIATION_RETAIN_NONATOMIC
                )
            }
            webView.evaluateJavaScript(macInstallMediaObserverJS, in: nil, in: .defaultClient, completionHandler: nil)
        }
    }
}

@_cdecl("plip_macos_webview_pause_media")
public func plipMacOSWebViewPauseMedia(_ pointer: UnsafeMutableRawPointer) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            if #available(macOS 12.0, *) {
                webView.pauseAllMediaPlayback(completionHandler: nil)
            }
            webView.evaluateJavaScript(macPauseWebViewMediaJS, in: nil, in: .defaultClient, completionHandler: nil)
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
            let replyWithMedia: (Bool) -> Void = { mediaPlaying in
                let payload: [String: Any] = [
                    "url": webView.url?.absoluteString ?? "",
                    "title": webView.title ?? "",
                    "loading": webView.isLoading,
                    "canGoBack": webView.canGoBack,
                    "canGoForward": webView.canGoForward,
                    "mediaPlaying": mediaPlaying,
                ]
                if let data = try? JSONSerialization.data(withJSONObject: payload),
                   let json = String(data: data, encoding: .utf8) {
                    macReaderReply(context, callback, 0, json)
                } else {
                    macReaderReply(context, callback, 1, "Failed to encode nav state")
                }
            }
            if #available(macOS 12.0, *) {
                webView.requestMediaPlaybackState { state in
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

// ---------------------------------------------------------------------------
// macOS native floating frosted URL pill (100% public AppKit APIs)
// ---------------------------------------------------------------------------

private var macFloatingBarKey: UInt8 = 0

private struct MacReaderBarConfig: Decodable {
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

private struct MacBarPalette {
    let isDark: Bool
    let material: NSVisualEffectView.Material
    let paperTint: NSColor
    let surface: NSColor
    let surfaceMuted: NSColor
    let surfaceHover: NSColor
    let ink: NSColor
    let inkSoft: NSColor
    let inkMuted: NSColor
    let border: NSColor
    let accent: NSColor
    let shadowColor: NSColor
    let shadowOpacity: Float
}

private func macParseColor(_ raw: String, fallback: NSColor) -> NSColor {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("#") {
        let hex = String(trimmed.dropFirst())
        if hex.count == 6, let value = UInt64(hex, radix: 16) {
            let r = CGFloat((value >> 16) & 0xFF) / 255.0
            let g = CGFloat((value >> 8) & 0xFF) / 255.0
            let b = CGFloat(value & 0xFF) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
        }
        if hex.count == 3, let value = UInt64(hex, radix: 16) {
            let r = CGFloat(((value >> 8) & 0xF) * 17) / 255.0
            let g = CGFloat(((value >> 4) & 0xF) * 17) / 255.0
            let b = CGFloat((value & 0xF) * 17) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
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
                return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
            }
        }
    }
    return fallback
}

private func macPaletteFor(theme: String, accentHex: String) -> MacBarPalette {
    switch theme {
    case "dark":
        let accent = macParseColor(accentHex, fallback: NSColor(srgbRed: 0.20, green: 0.592, blue: 0.961, alpha: 1.0))
        return MacBarPalette(
            isDark: true,
            material: .hudWindow,
            paperTint: NSColor(srgbRed: 0.125, green: 0.125, blue: 0.125, alpha: 0.80),
            surface: NSColor(srgbRed: 0.141, green: 0.141, blue: 0.141, alpha: 1.0),
            surfaceMuted: NSColor(srgbRed: 0.110, green: 0.110, blue: 0.110, alpha: 0.92),
            surfaceHover: NSColor(srgbRed: 0.196, green: 0.196, blue: 0.196, alpha: 0.92),
            ink: NSColor(srgbRed: 0.722, green: 0.737, blue: 0.769, alpha: 1.0),
            inkSoft: NSColor(srgbRed: 0.541, green: 0.565, blue: 0.612, alpha: 1.0),
            inkMuted: NSColor(srgbRed: 0.396, green: 0.420, blue: 0.463, alpha: 1.0),
            border: NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.11),
            accent: accent,
            shadowColor: NSColor.black,
            shadowOpacity: 0.42
        )
    case "sepia":
        let accent = macParseColor(accentHex, fallback: NSColor(srgbRed: 0.106, green: 0.533, blue: 0.933, alpha: 1.0))
        return MacBarPalette(
            isDark: false,
            material: .popover,
            paperTint: NSColor(srgbRed: 0.961, green: 0.945, blue: 0.910, alpha: 0.86),
            surface: NSColor(srgbRed: 0.984, green: 0.973, blue: 0.945, alpha: 1.0),
            surfaceMuted: NSColor(srgbRed: 0.937, green: 0.914, blue: 0.863, alpha: 0.95),
            surfaceHover: NSColor(srgbRed: 0.910, green: 0.882, blue: 0.824, alpha: 0.95),
            ink: NSColor(srgbRed: 0.216, green: 0.204, blue: 0.180, alpha: 1.0),
            inkSoft: NSColor(srgbRed: 0.365, green: 0.392, blue: 0.431, alpha: 1.0),
            inkMuted: NSColor(srgbRed: 0.541, green: 0.569, blue: 0.612, alpha: 1.0),
            border: NSColor(srgbRed: 0.216, green: 0.204, blue: 0.180, alpha: 0.12),
            accent: accent,
            shadowColor: NSColor(srgbRed: 0.059, green: 0.090, blue: 0.165, alpha: 1.0),
            shadowOpacity: 0.13
        )
    default:
        let accent = macParseColor(accentHex, fallback: NSColor(srgbRed: 0.106, green: 0.533, blue: 0.933, alpha: 1.0))
        return MacBarPalette(
            isDark: false,
            material: .popover,
            paperTint: NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.84),
            surface: NSColor.white,
            surfaceMuted: NSColor(srgbRed: 0.961, green: 0.961, blue: 0.961, alpha: 0.95),
            surfaceHover: NSColor(srgbRed: 0.929, green: 0.929, blue: 0.929, alpha: 0.95),
            ink: NSColor(srgbRed: 0.129, green: 0.157, blue: 0.196, alpha: 1.0),
            inkSoft: NSColor(srgbRed: 0.365, green: 0.392, blue: 0.431, alpha: 1.0),
            inkMuted: NSColor(srgbRed: 0.541, green: 0.569, blue: 0.612, alpha: 1.0),
            border: NSColor(srgbRed: 0.129, green: 0.157, blue: 0.196, alpha: 0.09),
            accent: accent,
            shadowColor: NSColor(srgbRed: 0.059, green: 0.090, blue: 0.165, alpha: 1.0),
            shadowOpacity: 0.14
        )
    }
}

@MainActor
private final class MacFlippedView: NSView {
    override var isFlipped: Bool { true }
}

private let macRefreshCwCGPath: CGPath = {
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

private func macRenderRefreshCwImage(size: CGFloat, scale: CGFloat, tint: NSColor) -> CGImage? {
    let px = max(1, Int(round(size * scale)))
    guard let ctx = CGContext(
        data: nil,
        width: px,
        height: px,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.translateBy(x: 0, y: CGFloat(px))
    ctx.scaleBy(x: scale, y: -scale)
    let unit = size / 1208.0
    ctx.translateBy(x: size / 2.0, y: size / 2.0)
    ctx.scaleBy(x: unit, y: unit)
    ctx.translateBy(x: -512.0, y: -512.0)
    let fill = tint.usingColorSpace(.sRGB)?.cgColor ?? tint.cgColor
    ctx.setFillColor(fill)
    ctx.addPath(macRefreshCwCGPath)
    ctx.fillPath()
    return ctx.makeImage()
}

@MainActor
private final class MacPillIconButton: NSView {
    enum IconKind {
        case sfSymbol(String)
        case refreshCw
    }

    private let iconLayer = CALayer()
    private var hovered = false
    private var isSpinning = false
    var isEnabled: Bool = true {
        didSet {
            alphaValue = isEnabled ? 1.0 : 0.45
            if !isEnabled { hovered = false; updateVisuals() }
        }
    }
    var icon: IconKind
    var symbolSize: CGFloat
    var normalTint: NSColor = .secondaryLabelColor
    var hoverTint: NSColor = .labelColor
    var hoverFill: NSColor = NSColor.black.withAlphaComponent(0.06)
    var onClick: (() -> Void)?

    convenience init(symbolName: String, symbolSize: CGFloat = 12.5) {
        self.init(icon: .sfSymbol(symbolName), symbolSize: symbolSize)
    }

    init(icon: IconKind, symbolSize: CGFloat = 14.0) {
        self.icon = icon
        self.symbolSize = symbolSize
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = false
        iconLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
        iconLayer.contentsGravity = .resizeAspect
        layer?.addSublayer(iconLayer)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateVisuals()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        ))
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if isEnabled {
            addCursorRect(bounds, cursor: .pointingHand)
        }
    }

    override func layout() {
        super.layout()
        layer?.cornerRadius = min(bounds.width, bounds.height) / 2.0
        let side: CGFloat
        switch icon {
        case .refreshCw:
            side = symbolSize
        case .sfSymbol:
            side = max(12.0, symbolSize + 2.0)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        iconLayer.bounds = CGRect(x: 0, y: 0, width: side, height: side)
        iconLayer.position = CGPoint(x: bounds.midX, y: bounds.midY)
        CATransaction.commit()
        updateVisuals()
    }

    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        hovered = true
        updateVisuals()
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        updateVisuals()
    }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        alphaValue = 0.72
    }

    override func mouseUp(with event: NSEvent) {
        guard isEnabled else { return }
        alphaValue = 1.0
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onClick?()
        }
    }

    func setSpinning(_ spin: Bool) {
        guard spin != isSpinning else { return }
        isSpinning = spin
        if spin {
            let anim = CABasicAnimation(keyPath: "transform.rotation.z")
            anim.fromValue = 0.0
            anim.toValue = -Double.pi * 2.0
            anim.duration = 0.85
            anim.repeatCount = .infinity
            iconLayer.add(anim, forKey: "plipSpin")
        } else {
            iconLayer.removeAnimation(forKey: "plipSpin")
        }
    }

    func updateVisuals() {
        layer?.backgroundColor = hovered ? hoverFill.cgColor : NSColor.clear.cgColor
        let tint = hovered ? hoverTint : normalTint
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        iconLayer.contentsScale = scale
        switch icon {
        case .refreshCw:
            iconLayer.contents = macRenderRefreshCwImage(size: symbolSize, scale: scale, tint: tint)
        case .sfSymbol(let symbolName):
            let cfg = NSImage.SymbolConfiguration(pointSize: symbolSize, weight: .medium)
            guard let base = NSImage(systemSymbolName: symbolName, accessibilityDescription: toolTip)?
                .withSymbolConfiguration(cfg)
            else { return }
            let tinted = NSImage(size: base.size, flipped: false) { rect in
                base.draw(in: rect)
                tint.set()
                rect.fill(using: .sourceAtop)
                return true
            }
            var proposed = CGRect(origin: .zero, size: tinted.size)
            iconLayer.contents = tinted.cgImage(forProposedRect: &proposed, context: nil, hints: nil)
        }
    }
}

@MainActor
private final class MacPillActionButton: NSView {
    private let iconLayer = CALayer()
    private let label = NSTextField(labelWithString: "")
    private var hovered = false
    private let symbolName: String

    var isEnabled: Bool = true {
        didSet {
            if !isEnabled { hovered = false }
            updateVisuals()
        }
    }
    var showsTitle: Bool = true {
        didSet {
            if showsTitle != oldValue {
                label.isHidden = !showsTitle
                needsLayout = true
            }
        }
    }
    var accentFill: NSColor = .systemBlue { didSet { updateVisuals() } }
    var onClick: (() -> Void)?

    var title: String {
        get { label.stringValue }
        set {
            label.stringValue = newValue
            needsLayout = true
        }
    }

    init(symbolName: String) {
        self.symbolName = symbolName
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = false

        iconLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
        iconLayer.contentsGravity = .resizeAspect
        layer?.addSublayer(iconLayer)

        label.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        label.textColor = .white
        label.alignment = .left
        label.lineBreakMode = .byClipping
        label.maximumNumberOfLines = 1
        label.isBezeled = false
        label.drawsBackground = false
        label.isEditable = false
        label.isSelectable = false
        addSubview(label)
    }

    required init?(coder: NSCoder) { fatalError() }

    func preferredWidth(showsTitle: Bool) -> CGFloat {
        if !showsTitle { return 24.0 }
        label.sizeToFit()
        return 8.0 + 11.0 + 3.0 + ceil(label.frame.width) + 8.0
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, isEnabled else { return nil }
        let local = convert(point, from: superview)
        return bounds.contains(local) ? self : nil
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateVisuals()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        ))
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if isEnabled {
            addCursorRect(bounds, cursor: .pointingHand)
        }
    }

    override func layout() {
        super.layout()
        layer?.cornerRadius = bounds.height / 2.0
        let iconSide: CGFloat = 11.0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        iconLayer.bounds = CGRect(x: 0, y: 0, width: iconSide, height: iconSide)
        if showsTitle {
            label.isHidden = false
            label.sizeToFit()
            let lw = ceil(label.frame.width)
            let lh = ceil(label.frame.height)
            let contentW = iconSide + 3.0 + lw
            let startX = max(6.0, floor((bounds.width - contentW) / 2.0))
            iconLayer.position = CGPoint(x: startX + iconSide / 2.0, y: bounds.midY)
            label.frame = CGRect(
                x: startX + iconSide + 3.0,
                y: floor((bounds.height - lh) / 2.0),
                width: lw,
                height: lh
            )
        } else {
            label.isHidden = true
            iconLayer.position = CGPoint(x: bounds.midX, y: bounds.midY)
        }
        CATransaction.commit()
        updateVisuals()
    }

    override func mouseEntered(with event: NSEvent) {
        guard isEnabled else { return }
        hovered = true
        updateVisuals()
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        updateVisuals()
    }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        alphaValue = 0.75
    }

    override func mouseUp(with event: NSEvent) {
        guard isEnabled else { return }
        updateVisuals()
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt) {
            onClick?()
        }
    }

    func updateVisuals() {
        layer?.backgroundColor = accentFill.cgColor
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.12
        layer?.shadowRadius = 2.0
        layer?.shadowOffset = CGSize(width: 0, height: -1)
        alphaValue = !isEnabled ? 0.45 : (hovered ? 0.90 : 1.0)
        label.textColor = .white

        let cfg = NSImage.SymbolConfiguration(pointSize: 9.5, weight: .medium)
        guard let base = NSImage(systemSymbolName: symbolName, accessibilityDescription: toolTip)?
            .withSymbolConfiguration(cfg)
        else { return }
        let tinted = NSImage(size: base.size, flipped: false) { rect in
            base.draw(in: rect)
            NSColor.white.set()
            rect.fill(using: .sourceAtop)
            return true
        }
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        iconLayer.contentsScale = scale
        var proposed = CGRect(origin: .zero, size: tinted.size)
        iconLayer.contents = tinted.cgImage(forProposedRect: &proposed, context: nil, hints: nil)
    }
}

@MainActor
private final class MacPillSegmentButton: NSView {
    private let label = NSTextField(labelWithString: "")
    private var hovered = false
    var isActive: Bool = false { didSet { updateVisuals() } }
    var normalTint: NSColor = .secondaryLabelColor
    var hoverTint: NSColor = .labelColor
    var activeTint: NSColor = .systemBlue
    var activeFill: NSColor = .white
    var onClick: (() -> Void)?

    var title: String {
        get { label.stringValue }
        set {
            label.stringValue = newValue
            invalidateIntrinsicContentSize()
            needsLayout = true
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        label.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        label.alignment = .center
        label.lineBreakMode = .byClipping
        label.maximumNumberOfLines = 1
        label.isBezeled = false
        label.drawsBackground = false
        label.isEditable = false
        label.isSelectable = false
        addSubview(label)
    }

    required init?(coder: NSCoder) { fatalError() }

    func preferredWidth() -> CGFloat {
        label.sizeToFit()
        return ceil(label.frame.width) + 20.0
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden else { return nil }
        let local = convert(point, from: superview)
        return bounds.contains(local) ? self : nil
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        ))
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func layout() {
        super.layout()
        layer?.cornerRadius = bounds.height / 2.0
        label.sizeToFit()
        let lh = ceil(label.frame.height)
        label.frame = CGRect(
            x: 0,
            y: floor((bounds.height - lh) / 2.0),
            width: bounds.width,
            height: lh
        )
        updateVisuals()
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        updateVisuals()
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        updateVisuals()
    }

    override func mouseDown(with event: NSEvent) {
        if !isActive { alphaValue = 0.72 }
    }

    override func mouseUp(with event: NSEvent) {
        alphaValue = 1.0
        let pt = convert(event.locationInWindow, from: nil)
        if bounds.contains(pt), !isActive {
            onClick?()
        }
    }

    func updateVisuals() {
        if isActive {
            layer?.backgroundColor = activeFill.cgColor
            layer?.shadowColor = NSColor.black.cgColor
            layer?.shadowOpacity = 0.08
            layer?.shadowRadius = 2.0
            layer?.shadowOffset = CGSize(width: 0, height: -1)
            label.textColor = activeTint
        } else {
            layer?.backgroundColor = NSColor.clear.cgColor
            layer?.shadowOpacity = 0.0
            label.textColor = hovered ? hoverTint : normalTint
        }
    }
}

@MainActor
private final class MacReaderFloatingBarHostView: NSView {
    override var isFlipped: Bool { true }
    weak var hitPillView: NSView?
    weak var hitBannerView: NSView?

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, alphaValue > 0.01 else { return nil }
        let local = convert(point, from: superview)
        if let pill = hitPillView, !pill.isHidden, pill.frame.contains(local) {
            return super.hitTest(point)
        }
        if let banner = hitBannerView, !banner.isHidden, banner.frame.contains(local) {
            return super.hitTest(point)
        }
        return nil
    }
}

@MainActor
private final class MacReaderFloatingBarController: NSObject, NSTextFieldDelegate {
    private weak var webView: WKWebView?
    private let hostView = MacReaderFloatingBarHostView(frame: .zero)

    private let pillShadowBox = NSView(frame: .zero)
    private let pillEffectView = NSVisualEffectView(frame: .zero)
    private let pillTintView = NSView(frame: .zero)
    private let pillContent = MacFlippedView(frame: .zero)

    private let urlField = NSTextField(frame: .zero)
    private let reloadButton = MacPillIconButton(icon: .refreshCw, symbolSize: 14.0)
    private let extractButton = MacPillActionButton(symbolName: "sparkles")
    private let segmentTrack = NSView(frame: .zero)
    private let readerButton = MacPillSegmentButton(frame: .zero)
    private let sourceButton = MacPillSegmentButton(frame: .zero)
    private let externalButton = MacPillIconButton(symbolName: "rectangle.portrait.and.arrow.right", symbolSize: 12.5)

    private let bannerShadowBox = NSView(frame: .zero)
    private let bannerEffectView = NSVisualEffectView(frame: .zero)
    private let bannerTintView = NSView(frame: .zero)
    private let bannerContent = MacFlippedView(frame: .zero)
    private let bannerSpinner = NSProgressIndicator(frame: .zero)
    private let bannerLabel = NSTextField(labelWithString: "")
    private let bannerCloseButton = MacPillIconButton(symbolName: "xmark", symbolSize: 9.0)

    private var onAction: (@convention(c) (UnsafePointer<CChar>) -> Void)?
    private var config: MacReaderBarConfig?
    private var palette: MacBarPalette = macPaletteFor(theme: "light", accentHex: "#1b88ee")
    private var isEditingUrl = false
    private var lastSyncedUrl = ""
    private var frameObserver: NSObjectProtocol?

    init(webView: WKWebView) {
        self.webView = webView
        super.init()
        setupViews()
        webView.postsFrameChangedNotifications = true
        frameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification,
            object: webView,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.syncFrameAndLayout()
            }
        }
    }

    private func setupViews() {
        hostView.wantsLayer = true
        hostView.isHidden = true
        hostView.hitPillView = pillShadowBox
        hostView.hitBannerView = bannerShadowBox

        // URL Pill
        pillShadowBox.wantsLayer = true
        pillShadowBox.layer?.masksToBounds = false
        hostView.addSubview(pillShadowBox)

        pillEffectView.blendingMode = .withinWindow
        pillEffectView.state = .active
        pillEffectView.wantsLayer = true
        pillEffectView.layer?.masksToBounds = true
        pillEffectView.layer?.borderWidth = 0.5
        pillShadowBox.addSubview(pillEffectView)

        pillTintView.wantsLayer = true
        pillEffectView.addSubview(pillTintView)

        pillContent.wantsLayer = true
        pillEffectView.addSubview(pillContent)

        urlField.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        urlField.isBordered = false
        urlField.isBezeled = false
        urlField.drawsBackground = false
        urlField.focusRingType = .none
        urlField.usesSingleLineMode = true
        urlField.lineBreakMode = .byTruncatingTail
        urlField.cell?.isScrollable = true
        urlField.cell?.wraps = false
        urlField.delegate = self
        pillContent.addSubview(urlField)

        reloadButton.onClick = { [weak self] in
            guard let self else { return }
            let target = self.urlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolved = target.isEmpty ? self.lastSyncedUrl : target
            if !resolved.isEmpty {
                self.lastSyncedUrl = resolved
            }
            if self.isEditingUrl {
                self.isEditingUrl = false
                self.hostView.window?.makeFirstResponder(self.webView)
            }
            self.emitAction("reload", url: resolved)
        }
        pillContent.addSubview(reloadButton)

        extractButton.isHidden = true
        extractButton.onClick = { [weak self] in
            guard let self else { return }
            if self.isEditingUrl {
                self.isEditingUrl = false
                self.hostView.window?.makeFirstResponder(self.webView)
            }
            self.emitAction("extract", url: self.lastSyncedUrl)
        }
        pillContent.addSubview(extractButton)

        segmentTrack.wantsLayer = true
        pillContent.addSubview(segmentTrack)

        readerButton.isActive = false
        readerButton.onClick = { [weak self] in
            self?.emitAction("switch_reader", url: nil)
        }
        segmentTrack.addSubview(readerButton)

        sourceButton.isActive = true
        segmentTrack.addSubview(sourceButton)

        externalButton.onClick = { [weak self] in
            guard let self else { return }
            self.emitAction("open_external", url: self.lastSyncedUrl)
        }
        pillContent.addSubview(externalButton)

        // Banner Pill
        bannerShadowBox.wantsLayer = true
        bannerShadowBox.layer?.masksToBounds = false
        bannerShadowBox.isHidden = true
        hostView.addSubview(bannerShadowBox)

        bannerEffectView.blendingMode = .withinWindow
        bannerEffectView.state = .active
        bannerEffectView.wantsLayer = true
        bannerEffectView.layer?.masksToBounds = true
        bannerEffectView.layer?.borderWidth = 0.5
        bannerShadowBox.addSubview(bannerEffectView)

        bannerTintView.wantsLayer = true
        bannerEffectView.addSubview(bannerTintView)

        bannerContent.wantsLayer = true
        bannerEffectView.addSubview(bannerContent)

        bannerSpinner.style = .spinning
        bannerSpinner.controlSize = .small
        bannerSpinner.isDisplayedWhenStopped = false
        bannerContent.addSubview(bannerSpinner)

        bannerLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        bannerLabel.lineBreakMode = .byTruncatingTail
        bannerLabel.maximumNumberOfLines = 1
        bannerLabel.isBezeled = false
        bannerLabel.drawsBackground = false
        bannerLabel.isEditable = false
        bannerLabel.isSelectable = false
        bannerContent.addSubview(bannerLabel)

        bannerCloseButton.normalTint = NSColor.white.withAlphaComponent(0.82)
        bannerCloseButton.hoverTint = NSColor.white
        bannerCloseButton.hoverFill = NSColor.white.withAlphaComponent(0.18)
        bannerCloseButton.onClick = { [weak self] in
            self?.emitAction("dismiss_banner", url: nil)
        }
        bannerContent.addSubview(bannerCloseButton)
    }

    func apply(
        config: MacReaderBarConfig,
        onAction: @escaping @convention(c) (UnsafePointer<CChar>) -> Void
    ) {
        self.onAction = onAction
        self.config = config
        self.lastSyncedUrl = config.url
        self.palette = macPaletteFor(theme: config.theme, accentHex: config.accentColor)

        if !isEditingUrl {
            urlField.stringValue = config.url
        }
        urlField.placeholderAttributedString = NSAttributedString(
            string: config.placeholder,
            attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .regular),
                .foregroundColor: palette.inkMuted,
            ]
        )
        urlField.textColor = palette.ink

        reloadButton.toolTip = config.reloadTooltip
        reloadButton.isEnabled = !config.submitting
        reloadButton.normalTint = palette.inkSoft
        reloadButton.hoverTint = palette.ink
        reloadButton.hoverFill = palette.surfaceHover

        let showExtract = config.showExtract && !config.extractLabel.isEmpty
        extractButton.isHidden = !showExtract
        extractButton.title = config.extractLabel
        extractButton.toolTip = config.extractTooltip.isEmpty ? config.extractLabel : config.extractTooltip
        extractButton.isEnabled = !config.submitting && config.bannerPhase != "extracting"
        extractButton.accentFill = palette.accent

        readerButton.title = config.readerLabel
        readerButton.normalTint = palette.inkSoft
        readerButton.hoverTint = palette.ink

        sourceButton.title = config.sourceLabel
        sourceButton.activeTint = palette.accent
        sourceButton.activeFill = palette.surface

        externalButton.toolTip = config.externalTooltip
        externalButton.normalTint = palette.inkSoft
        externalButton.hoverTint = palette.ink
        externalButton.hoverFill = palette.surfaceHover

        bannerCloseButton.toolTip = config.dismissTooltip

        applyThemeStyling()

        let shouldShow = config.visible && webView != nil && !(webView?.isHidden ?? true)
        if shouldShow {
            attachToSuperviewIfNeeded()
            hostView.isHidden = false
            reloadButton.setSpinning(config.loading || config.submitting)
            updateBanner(config: config)
            syncFrameAndLayout()
        } else {
            hide(destroy: false)
        }
    }

    private func applyThemeStyling() {
        let appearance = NSAppearance(named: palette.isDark ? .darkAqua : .aqua)
        pillEffectView.appearance = appearance
        pillEffectView.material = palette.material
        pillTintView.layer?.backgroundColor = palette.paperTint.cgColor
        pillEffectView.layer?.borderColor = (
            isEditingUrl ? palette.accent.withAlphaComponent(0.45) : palette.border
        ).cgColor

        pillShadowBox.layer?.shadowColor = palette.shadowColor.cgColor
        pillShadowBox.layer?.shadowOpacity = palette.shadowOpacity
        pillShadowBox.layer?.shadowRadius = 14.0
        pillShadowBox.layer?.shadowOffset = CGSize(width: 0, height: -6)

        segmentTrack.layer?.backgroundColor = palette.surfaceMuted.cgColor
        reloadButton.updateVisuals()
        extractButton.updateVisuals()
        readerButton.updateVisuals()
        sourceButton.updateVisuals()
        externalButton.updateVisuals()
    }

    private func updateBanner(config: MacReaderBarConfig) {
        let showBanner = config.bannerPhase != "idle" && !config.bannerText.isEmpty
        bannerShadowBox.isHidden = !showBanner
        guard showBanner else {
            bannerSpinner.stopAnimation(nil)
            return
        }
        let isBusy = config.bannerPhase == "waiting" || config.bannerPhase == "extracting"
        bannerLabel.stringValue = config.bannerText
        bannerCloseButton.isHidden = !config.bannerDismissible

        let appearance = NSAppearance(named: palette.isDark ? .darkAqua : .aqua)
        bannerEffectView.appearance = appearance
        bannerEffectView.material = palette.material

        if isBusy {
            bannerTintView.layer?.backgroundColor = palette.paperTint.cgColor
            bannerEffectView.layer?.borderColor = palette.border.cgColor
            bannerLabel.textColor = palette.inkSoft
            bannerSpinner.isHidden = false
            bannerSpinner.startAnimation(nil)
            bannerShadowBox.layer?.shadowColor = palette.shadowColor.cgColor
            bannerShadowBox.layer?.shadowOpacity = palette.shadowOpacity * 0.85
            bannerShadowBox.layer?.shadowRadius = 10.0
            bannerShadowBox.layer?.shadowOffset = CGSize(width: 0, height: -4)
        } else {
            bannerTintView.layer?.backgroundColor = palette.accent.cgColor
            bannerEffectView.layer?.borderColor = NSColor.clear.cgColor
            bannerLabel.textColor = NSColor.white
            bannerSpinner.stopAnimation(nil)
            bannerSpinner.isHidden = true
            bannerShadowBox.layer?.shadowColor = NSColor.black.cgColor
            bannerShadowBox.layer?.shadowOpacity = 0.18
            bannerShadowBox.layer?.shadowRadius = 8.0
            bannerShadowBox.layer?.shadowOffset = CGSize(width: 0, height: -3)
        }
    }

    private func attachToSuperviewIfNeeded() {
        guard let webView, let superview = webView.superview else { return }
        if hostView.superview !== superview {
            hostView.removeFromSuperview()
            superview.addSubview(hostView, positioned: .above, relativeTo: webView)
        } else {
            // Keep hostView strictly above webView if Tauri re-ordered subviews.
            let subviews = superview.subviews
            if let webIdx = subviews.firstIndex(of: webView),
               let hostIdx = subviews.firstIndex(of: hostView),
               hostIdx < webIdx {
                superview.addSubview(hostView, positioned: .above, relativeTo: webView)
            }
        }
    }

    func syncFrameAndLayout() {
        guard let webView, let config else { return }
        if webView.isHidden || !config.visible {
            hostView.isHidden = true
            reloadButton.setSpinning(false)
            bannerSpinner.stopAnimation(nil)
            return
        }
        attachToSuperviewIfNeeded()
        hostView.frame = webView.frame
        hostView.isHidden = false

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
        pillEffectView.layer?.cornerRadius = pillH / 2.0
        pillTintView.frame = pillBounds
        pillContent.frame = pillBounds
        pillShadowBox.layer?.shadowPath = CGPath(
            roundedRect: pillBounds,
            cornerWidth: pillH / 2.0,
            cornerHeight: pillH / 2.0,
            transform: nil
        )

        // Right-to-left layout inside 36pt pill (p-1 pl-2.5, gap 4pt)
        let padR: CGFloat = 4.0
        let padL: CGFloat = 12.0
        let gap: CGFloat = 4.0
        let btnSize: CGFloat = 28.0
        let btnY: CGFloat = 4.0

        let extX = pillW - padR - btnSize
        externalButton.frame = CGRect(x: extX, y: btnY, width: btnSize, height: btnSize)

        let readerW = readerButton.preferredWidth()
        let sourceW = sourceButton.preferredWidth()
        let segPad: CGFloat = 2.0
        let segW = segPad * 2.0 + readerW + sourceW
        let segX = extX - gap - segW
        segmentTrack.frame = CGRect(x: segX, y: btnY, width: segW, height: btnSize)
        segmentTrack.layer?.cornerRadius = btnSize / 2.0
        readerButton.frame = CGRect(x: segPad, y: segPad, width: readerW, height: btnSize - segPad * 2.0)
        sourceButton.frame = CGRect(x: segPad + readerW, y: segPad, width: sourceW, height: btnSize - segPad * 2.0)

        let reloadRightAnchor: CGFloat
        if !extractButton.isHidden {
            let extractH: CGFloat = btnSize - segPad * 2.0
            let extractY: CGFloat = floor((pillH - extractH) / 2.0)
            let fullExtractW = extractButton.preferredWidth(showsTitle: true)
            let availableForUrlAndExtract = segX - gap - btnSize - gap - padL
            let showTitle = fullExtractW + gap + 60.0 <= availableForUrlAndExtract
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

        let fieldW = max(40.0, reloadX - gap - padL)
        let fieldH = max(16.0, ceil(urlField.fittingSize.height))
        urlField.frame = CGRect(x: padL, y: floor((pillH - fieldH) / 2.0), width: fieldW, height: fieldH)

        // Optional status banner pill 6pt below URL pill
        if !bannerShadowBox.isHidden {
            let isBusy = !bannerSpinner.isHidden
            let hasClose = !bannerCloseButton.isHidden
            bannerLabel.sizeToFit()
            let spinnerSlot: CGFloat = isBusy ? 18.0 : 0.0
            let closeSlot: CGFloat = hasClose ? 22.0 : 0.0
            let bannerH: CGFloat = 26.0
            let maxBannerW = max(120.0, pillW)
            let desiredW = 24.0 + spinnerSlot + ceil(bannerLabel.frame.width) + closeSlot
            let bannerW = min(maxBannerW, max(96.0, desiredW))
            let bannerX = floor((w - bannerW) / 2.0)
            let bannerY = pillY + pillH + 6.0

            bannerShadowBox.frame = CGRect(x: bannerX, y: bannerY, width: bannerW, height: bannerH)
            let bBounds = CGRect(origin: .zero, size: CGSize(width: bannerW, height: bannerH))
            bannerEffectView.frame = bBounds
            bannerEffectView.layer?.cornerRadius = bannerH / 2.0
            bannerTintView.frame = bBounds
            bannerContent.frame = bBounds
            bannerShadowBox.layer?.shadowPath = CGPath(
                roundedRect: bBounds,
                cornerWidth: bannerH / 2.0,
                cornerHeight: bannerH / 2.0,
                transform: nil
            )

            var cursorX: CGFloat = 12.0
            if isBusy {
                bannerSpinner.frame = CGRect(x: cursorX, y: floor((bannerH - 12.0) / 2.0), width: 12.0, height: 12.0)
                cursorX += 18.0
            }
            let rightReserve: CGFloat = hasClose ? 26.0 : 12.0
            let labelW = max(20.0, bannerW - cursorX - rightReserve)
            let labelH = max(14.0, ceil(bannerLabel.frame.height))
            bannerLabel.frame = CGRect(x: cursorX, y: floor((bannerH - labelH) / 2.0), width: labelW, height: labelH)
            if hasClose {
                bannerCloseButton.frame = CGRect(x: bannerW - 22.0, y: floor((bannerH - 16.0) / 2.0), width: 16.0, height: 16.0)
            }
        }
    }

    func hide(destroy: Bool) {
        if isEditingUrl, let win = hostView.window {
            win.makeFirstResponder(nil)
        }
        isEditingUrl = false
        reloadButton.setSpinning(false)
        bannerSpinner.stopAnimation(nil)
        hostView.isHidden = true
        if destroy {
            if let observer = frameObserver {
                NotificationCenter.default.removeObserver(observer)
                frameObserver = nil
            }
            hostView.removeFromSuperview()
            if let webView {
                objc_setAssociatedObject(webView, &macFloatingBarKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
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

    // MARK: NSTextFieldDelegate

    func controlTextDidBeginEditing(_ obj: Notification) {
        isEditingUrl = true
        pillEffectView.layer?.borderColor = palette.accent.withAlphaComponent(0.45).cgColor
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        isEditingUrl = false
        pillEffectView.layer?.borderColor = palette.border.cgColor
        urlField.stringValue = lastSyncedUrl
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let trimmed = urlField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            isEditingUrl = false
            hostView.window?.makeFirstResponder(webView)
            if !trimmed.isEmpty {
                lastSyncedUrl = trimmed
                urlField.stringValue = trimmed
                emitAction("navigate", url: trimmed)
            }
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            isEditingUrl = false
            urlField.stringValue = lastSyncedUrl
            hostView.window?.makeFirstResponder(webView)
            return true
        }
        return false
    }
}

@_cdecl("plip_macos_sync_reader_bar")
public func plipMacOSSyncReaderBar(
    _ pointer: UnsafeMutableRawPointer,
    _ jsonPtr: UnsafePointer<CChar>,
    _ onAction: @escaping @convention(c) (UnsafePointer<CChar>) -> Void
) {
    let json = String(cString: jsonPtr)
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let data = json.data(using: .utf8),
                  let config = try? JSONDecoder().decode(MacReaderBarConfig.self, from: data)
            else { return }
            let controller: MacReaderFloatingBarController
            if let existing = objc_getAssociatedObject(webView, &macFloatingBarKey) as? MacReaderFloatingBarController {
                controller = existing
            } else {
                controller = MacReaderFloatingBarController(webView: webView)
                objc_setAssociatedObject(webView, &macFloatingBarKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            }
            controller.apply(config: config, onAction: onAction)
        }
    }
}

@_cdecl("plip_macos_layout_reader_bar")
public func plipMacOSLayoutReaderBar(_ pointer: UnsafeMutableRawPointer) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let controller = objc_getAssociatedObject(webView, &macFloatingBarKey) as? MacReaderFloatingBarController else {
                return
            }
            controller.syncFrameAndLayout()
        }
    }
}

@_cdecl("plip_macos_hide_reader_bar")
public func plipMacOSHideReaderBar(_ pointer: UnsafeMutableRawPointer, _ destroy: Int32) {
    let webView = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let controller = objc_getAssociatedObject(webView, &macFloatingBarKey) as? MacReaderFloatingBarController else {
                return
            }
            controller.hide(destroy: destroy != 0)
        }
    }
}
