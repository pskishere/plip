import UIKit
import WebKit

/// The window the user signs in to YouTube with.
///
/// Safari keeps its cookies to itself and the app has no way of reading
/// them, so the sign-in has to happen inside the app. This window is a
/// web view of its own, and the session it ends up with is handed back to
/// the app as a cookie header.
@MainActor
private final class YoutubeLogin: NSObject, UIAdaptivePresentationControllerDelegate {
    /// The page the sign-in starts at.
    private static let loginURL = URL(
        string: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.youtube.com%2F"
    )!

    private static var active: YoutubeLogin?

    private let webView: WKWebView
    private let targetURL: URL
    private let cookieDomains: [String]
    private let signedInCookies: Set<String>
    private let returnJson: Bool
    private let onResult: @convention(c) (UnsafePointer<CChar>?, Int32) -> Void
    /// The result is handed over through a C function pointer, so the
    /// string has to stay alive until the other side has read it.
    private var cookiePointer: UnsafeMutablePointer<CChar>?
    /// The app reads and frees the string after its callback returns, which
    /// can take a few milliseconds (the Rust side copies it). Freeing it
    /// sooner — from `deinit`, for example — can leave the Rust side reading
    /// freed memory and crash the app the moment the user taps 完成登录, so
    /// the window holds on to it until the Rust side releases it.
    private var handedOverPointer: UnsafeMutablePointer<CChar>?
    /// The window the login is shown in.
    private weak var controller: UIViewController?

    init(
        targetURL: URL,
        cookieDomains: [String],
        signedInCookies: Set<String>,
        returnJson: Bool,
        onResult: @escaping @convention(c) (UnsafePointer<CChar>?, Int32) -> Void
    ) {
        self.targetURL = targetURL
        self.cookieDomains = cookieDomains
        self.signedInCookies = signedInCookies
        self.returnJson = returnJson
        self.onResult = onResult
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        self.webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        self.webView.allowsBackForwardNavigationGestures = true
        // Google's sign-in refuses to run in a web view unless it does not
        // look like one, so the window borrows a plain mobile browser's
        // name. It is the same trick every other app that has to sign in on
        // a phone uses.
        self.webView.customUserAgent = YoutubeLogin.userAgent
        if #available(iOS 16.4, *) {
            self.webView.isInspectable = true
        }
    }

    /// A plain mobile browser's name, without the web view marker.
    private static let userAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
            + "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"

    /// Open the window on top of the app.
    static func open(
        targetURL: URL? = nil,
        cookieDomains: [String] = [],
        signedInCookies: Set<String> = [],
        returnJson: Bool = false,
        onResult: @escaping @convention(c) (UnsafePointer<CChar>?, Int32) -> Void
    ) {
        let resolvedURL = targetURL ?? YoutubeLogin.loginURL
        guard active == nil else {
            onResult(nil, 1)
            return
        }
        guard let window = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil })?
            .keyWindow,
            var presenter = window.rootViewController
        else {
            onResult(nil, 1)
            return
        }
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        guard !presenter.isBeingDismissed, !presenter.isBeingPresented else {
            onResult(nil, 1)
            return
        }

        let login = YoutubeLogin(
            targetURL: resolvedURL,
            cookieDomains: cookieDomains,
            signedInCookies: signedInCookies,
            returnJson: returnJson,
            onResult: onResult
        )
        active = login
        let controller = login.buildController()
        controller.presentationController?.delegate = login
        login.controller = controller
        presenter.present(controller, animated: true) {
            login.webView.load(URLRequest(url: login.targetURL))
        }
    }

    /// The window: the page on top, the two buttons below it.
    private func buildController() -> UIViewController {
        let controller = UIViewController()
        controller.view.backgroundColor = .systemBackground

        let web = webView
        web.translatesAutoresizingMaskIntoConstraints = false
        controller.view.addSubview(web)

        let done = UIButton(type: .system)
        done.setTitle("完成登录", for: .normal)
        done.setTitleColor(.white, for: .normal)
        done.backgroundColor = .systemBlue
        done.layer.cornerRadius = 10
        done.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        done.translatesAutoresizingMaskIntoConstraints = false
        done.addAction(UIAction { [weak self] _ in self?.finish(cancelled: false) }, for: .touchUpInside)

        let cancel = UIButton(type: .system)
        cancel.setTitle("取消", for: .normal)
        cancel.setTitleColor(.secondaryLabel, for: .normal)
        cancel.translatesAutoresizingMaskIntoConstraints = false
        cancel.addAction(UIAction { [weak self] _ in self?.finish(cancelled: true) }, for: .touchUpInside)

        let buttons = UIStackView(arrangedSubviews: [done, cancel])
        buttons.axis = .horizontal
        buttons.spacing = 12
        buttons.distribution = .fillEqually
        buttons.translatesAutoresizingMaskIntoConstraints = false
        controller.view.addSubview(buttons)

        let guide = controller.view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: guide.topAnchor),
            web.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: guide.trailingAnchor),

            buttons.topAnchor.constraint(equalTo: web.bottomAnchor, constant: 12),
            buttons.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            buttons.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            buttons.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -12),
            buttons.heightAnchor.constraint(equalToConstant: 44),
        ])
        return controller
    }

    /// Read the session of the window and hand it back.
    ///
    /// The cookies are read off the main thread, because it is slow.
    private func finish(cancelled: Bool) {
        NSLog("[plip-yt] finish called cancelled=\(cancelled)")
        guard Self.active === self else {
            NSLog("[plip-yt] finish ignored: not the active window")
            return
        }
        // The window is the only strong reference to this object, so
        // everything the work needs is taken out of it first.
        let callback = onResult
        let controller = self.controller

        if cancelled {
            Self.active = nil
            controller?.dismiss(animated: true)
            callback(nil, 0)
            return
        }

        let store = webView.configuration.websiteDataStore.httpCookieStore
        let returnJson = self.returnJson
        let cookieDomains = self.cookieDomains
        let signedInCookies = self.signedInCookies
        store.getAllCookies { [weak self] cookies in
            guard let self else {
                NSLog("[plip-yt] finish ignored: the window was gone")
                return
            }
            let payload: String
            let hasSession: Bool
            if returnJson {
                let (json, matchedSession) = plipWebviewCookieJson(
                    cookies,
                    allowedDomains: cookieDomains,
                    signedInCookies: signedInCookies
                )
                payload = json
                hasSession = matchedSession
            } else {
                let header = YoutubeLogin.header(for: cookies)
                payload = header
                hasSession = !header.isEmpty && plipYoutubeCookieHasSession(header)
            }
            NSLog("[plip-yt] cookies=\(cookies.count) payload=\(payload.count) hasSession=\(hasSession)")
            DispatchQueue.main.async {
                Self.active = nil
                controller?.dismiss(animated: true)
                if payload.isEmpty || !hasSession {
                    // No session: the user has to sign in first.
                    NSLog("[plip-yt] no session in the window")
                    callback(nil, 2)
                    return
                }
                let pointer = strdup(payload)
                self.cookiePointer = pointer
                NSLog("[plip-yt] handing the session back")
                callback(pointer, 0)
                // The app has now read the string and released it, so the
                // window can let go too. Nothing reads the pointer again.
                self.cookiePointer = nil
                self.handedOverPointer = nil
            }
        }
    }

    private func dismissWindow() {
        guard let controller else {
            NSLog("[plip-yt] no controller to dismiss")
            return
        }
        NSLog("[plip-yt] dismissing the window")
        if controller.presentingViewController != nil {
            controller.dismiss(animated: true)
        } else {
            controller.view.window?.rootViewController?.dismiss(animated: true)
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(cancelled: true)
    }

    /// Build the cookie header out of the cookies of the window.
    private static func header(for cookies: [HTTPCookie]) -> String {
        plipYoutubeCookieHeader(cookies)
    }
}

/// The cookies the sign-in window keeps, as a header.
///
/// Only the cookies of YouTube are kept: the app only ever sends the
/// header to youtube.com, so a copy of the same name from Google would
/// only get in the way. The last cookie of a name wins, the way a browser
/// sends it.
///
/// These are the names YouTube signs the session with, so the header is
/// what the app reads the session from.
func plipYoutubeCookieHeader(_ cookies: [HTTPCookie]) -> String {
    let wanted = [
        "SID", "HSID", "SSID", "APISID", "SAPISID", "LOGIN_INFO",
        "__Secure-1PSID", "__Secure-3PSID",
        "__Secure-1PAPISID", "__Secure-3PAPISID",
    ]
    var pairs: [String] = []
    for name in wanted {
        if let cookie = cookies.last(where: {
            $0.name == name && $0.domain.contains("youtube.com")
        }) {
            pairs.append("\(cookie.name)=\(cookie.value)")
        }
    }
    return pairs.joined(separator: "; ")
}

/// Whether the header carries a real session.
///
/// The cookies of a visitor who is not signed in are there too, so the
/// header can look full without holding a session. The app checks this
/// before it replaces the session the user has, so the window has to make
/// the same call.
func plipYoutubeCookieHasSession(_ header: String) -> Bool {
    let sessions: Set<String> = [
        "SID", "HSID", "SSID", "APISID", "SAPISID",
        "__Secure-1PSID", "__Secure-3PSID",
        "__Secure-1PAPISID", "__Secure-3PAPISID",
    ]
    return header.split(separator: ";").contains { pair in
        guard let name = pair.split(separator: "=").first else { return false }
        return sessions.contains(String(name))
    }
}

private func plipCookieDomainMatches(_ cookieDomain: String, allowedDomains: [String]) -> Bool {
    let raw = cookieDomain.trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        .lowercased()
    guard !raw.isEmpty else { return false }
    for rule in allowedDomains {
        let trimmed = rule.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.hasPrefix(".") {
            let suffix = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "."))
            if !suffix.isEmpty && (raw == suffix || raw.hasSuffix(".\(suffix)")) {
                return true
            }
        } else if !trimmed.isEmpty && raw == trimmed {
            return true
        }
    }
    return false
}

func plipWebviewCookieJson(
    _ cookies: [HTTPCookie],
    allowedDomains: [String],
    signedInCookies: Set<String>
) -> (String, Bool) {
    let now = Date()
    var rows: [[String: String]] = []
    var hasSession = signedInCookies.isEmpty
    for cookie in cookies {
        if let expires = cookie.expiresDate, expires <= now { continue }
        let path = cookie.path.trimmingCharacters(in: .whitespacesAndNewlines)
        if !path.isEmpty && path != "/" { continue }
        let name = cookie.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = cookie.value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !value.isEmpty else { continue }
        guard plipCookieDomainMatches(cookie.domain, allowedDomains: allowedDomains) else { continue }
        rows.append([
            "domain": cookie.domain,
            "name": name,
            "value": value,
        ])
        if signedInCookies.contains(name) {
            hasSession = true
        }
    }
    guard !rows.isEmpty, hasSession,
          let data = try? JSONSerialization.data(withJSONObject: rows, options: []),
          let text = String(data: data, encoding: .utf8)
    else {
        return ("", false)
    }
    return (text, true)
}

private func plipParseStringArrayJson(_ pointer: UnsafePointer<CChar>?) -> [String] {
    guard let pointer else { return [] }
    let text = String(cString: pointer)
    guard let data = text.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data) as? [String]
    else {
        return []
    }
    return parsed
}

/// Read the session of the sign-in window and hand it to the app.
///
/// The string the callback gets has to be freed by the caller; it is the
/// copy the window made.
@_cdecl("plip_ios_youtube_sign_in")
public func plipIOSYoutubeSignIn(
    _ onResult: @escaping @convention(c) (UnsafePointer<CChar>?, Int32) -> Void
) {
    DispatchQueue.main.async {
        YoutubeLogin.open(onResult: onResult)
    }
}

/// Generalized iOS WebView sign-in for any `webview-cookies` plugin.
@_cdecl("plip_ios_webview_sign_in")
public func plipIOSWebviewSignIn(
    _ loginUrlPtr: UnsafePointer<CChar>?,
    _ cookieDomainsJsonPtr: UnsafePointer<CChar>?,
    _ signedInCookiesJsonPtr: UnsafePointer<CChar>?,
    _ onResult: @escaping @convention(c) (UnsafePointer<CChar>?, Int32) -> Void
) {
    let urlString = loginUrlPtr.map { String(cString: $0) } ?? ""
    guard let targetURL = URL(string: urlString), targetURL.scheme?.lowercased() == "https" else {
        onResult(nil, 1)
        return
    }
    let cookieDomains = plipParseStringArrayJson(cookieDomainsJsonPtr)
    let signedIn = Set(plipParseStringArrayJson(signedInCookiesJsonPtr))
    DispatchQueue.main.async {
        YoutubeLogin.open(
            targetURL: targetURL,
            cookieDomains: cookieDomains,
            signedInCookies: signedIn,
            returnJson: true,
            onResult: onResult
        )
    }
}

/// Free the string the sign-in window handed over.
///
/// The window also holds on to the pointer itself (so the Rust side can
/// never read freed memory), and hands the actual `free` back through
/// this function once it has read the string. The release is a plain C
/// call, so it lives outside the main-actor-isolated window class.
func plipReleaseYoutubeCookie(_ pointer: UnsafeMutablePointer<CChar>?) {
    guard let pointer else { return }
    free(pointer)
}

@_cdecl("plip_ios_youtube_free")
public func plipIOSYoutubeFree(_ pointer: UnsafeMutablePointer<CChar>?) {
    plipReleaseYoutubeCookie(pointer)
}
