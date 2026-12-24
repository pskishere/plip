import AuthenticationServices
import CryptoKit
import Foundation
import Security
import UIKit

private let googleClientID = "603228474633-1obpo34soisnglm3i2v6l53s8jsf3sd9.apps.googleusercontent.com"
private let googleScheme = "com.googleusercontent.apps.603228474633-1obpo34soisnglm3i2v6l53s8jsf3sd9"
private let googleRedirect = googleScheme + ":/oauthredirect"
private let cloudScope = "https://www.googleapis.com/auth/cloud-platform"
private let driveScope = "openid https://www.googleapis.com/auth/drive.appdata"

private final class GoogleOAuthRedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private func base64URL(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

private func googleRandom() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
        throw URLError(.cannotDecodeContentData)
    }
    return base64URL(Data(bytes))
}

@MainActor
private final class GoogleBrowserSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private static var pending: GoogleBrowserSession?
    private let anchor: UIWindow
    private let reply: (Int32, String) -> Void
    private var session: ASWebAuthenticationSession?
    private var exchange: Task<Void, Never>?

    private init(anchor: UIWindow, reply: @escaping (Int32, String) -> Void) {
        self.anchor = anchor
        self.reply = reply
    }

    static func start(scope: String = cloudScope, reply: @escaping (Int32, String) -> Void) {
        guard pending == nil,
              let anchor = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil })?.keyWindow,
              let state = try? googleRandom(), let verifier = try? googleRandom(),
              var authorize = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")
        else {
            reply(1, "googleSignInFailed")
            return
        }
        authorize.queryItems = [
            .init(name: "client_id", value: googleClientID),
            .init(name: "redirect_uri", value: googleRedirect),
            .init(name: "response_type", value: "code"),
            .init(name: "scope", value: scope),
            .init(name: "state", value: state),
            .init(name: "code_challenge", value: base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))),
            .init(name: "code_challenge_method", value: "S256"),
        ]
        authorize.queryItems?.append(contentsOf: [
            .init(name: "access_type", value: "offline"),
            .init(name: "prompt", value: "consent select_account"),
        ])
        guard let url = authorize.url else { reply(1, "googleSignInFailed"); return }
        let coordinator = GoogleBrowserSession(anchor: anchor, reply: reply)
        pending = coordinator
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: googleScheme) { callback, error in
            Task { @MainActor in
                guard pending === coordinator else { return }
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    coordinator.finish(1, "cancelled")
                    return
                }
                guard let callback,
                      let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
                      parts.scheme == googleScheme, parts.host == nil, parts.path == "/oauthredirect",
                      let query = parts.queryItems,
                      query.filter({ $0.name == "state" }).map(\.value) == [state]
                else {
                    coordinator.finish(1, "googleSignInFailed")
                    return
                }
                let codes = query.filter { $0.name == "code" }
                guard codes.count == 1, let code = codes[0].value, !code.isEmpty else {
                    coordinator.finish(1, query.contains(.init(name: "error", value: "access_denied"))
                        ? "cancelled" : "googleSignInFailed")
                    return
                }
                coordinator.exchange = Task {
                    do {
                        let token = try await googleToken([
                            "code": code, "code_verifier": verifier,
                            "redirect_uri": googleRedirect, "grant_type": "authorization_code",
                        ])
                        coordinator.finish(0, String(decoding: token, as: UTF8.self))
                    } catch {
                        coordinator.finish(1, "googleSignInFailed")
                    }
                }
            }
        }
        session.presentationContextProvider = coordinator
        coordinator.session = session
        if !session.start() { coordinator.finish(1, "googleSignInFailed") }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor }

    static func cancelCloud() {
        guard let coordinator = pending else { return }
        coordinator.exchange?.cancel()
        coordinator.session?.cancel()
        coordinator.finish(1, "cancelled")
    }

    private func finish(_ status: Int32, _ result: String) {
        guard Self.pending === self else { return }
        session = nil
        exchange = nil
        Self.pending = nil
        reply(status, result)
    }
}

private func googleToken(_ parameters: [String: String]) async throws -> Data {
    func formEncode(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    var tokenRequest = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!, timeoutInterval: 12)
    tokenRequest.httpMethod = "POST"
    tokenRequest.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    let values = parameters.merging(["client_id": googleClientID]) { _, client in client }
    tokenRequest.httpBody = Data(values.map { formEncode($0.key) + "=" + formEncode($0.value) }.joined(separator: "&").utf8)
    let (tokenData, tokenResponse) = try await URLSession.shared.data(for: tokenRequest, delegate: GoogleOAuthRedirectGuard())
    let status = (tokenResponse as? HTTPURLResponse)?.statusCode
    guard status == 200 else {
        throw URLError(status == 400 || status == 401 ? .userAuthenticationRequired : .badServerResponse)
    }
    return tokenData
}

@_cdecl("plip_ios_google_gemini_authorize")
public func plipIOSGoogleGeminiAuthorize(
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    DispatchQueue.main.async {
        GoogleBrowserSession.start(scope: cloudScope) { status, message in
            message.withCString { callback(context, status, $0) }
        }
    }
}

@_cdecl("plip_ios_google_drive_authorize")
public func plipIOSGoogleDriveAuthorize(
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    DispatchQueue.main.async {
        GoogleBrowserSession.start(scope: driveScope) { status, message in
            message.withCString { callback(context, status, $0) }
        }
    }
}

@_cdecl("plip_ios_google_gemini_cancel")
public func plipIOSGoogleGeminiCancel() {
    DispatchQueue.main.async {
        GoogleBrowserSession.cancelCloud()
    }
}

@_cdecl("plip_ios_google_gemini_refresh")
public func plipIOSGoogleGeminiRefresh(
    _ refreshToken: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let refresh = String(cString: refreshToken)
    Task {
        do {
            let data = try await googleToken(["refresh_token": refresh, "grant_type": "refresh_token"])
            String(decoding: data, as: UTF8.self).withCString { callback(context, 0, $0) }
        } catch let error as URLError where error.code == .userAuthenticationRequired {
            "geminiReconnect".withCString { callback(context, 1, $0) }
        } catch {
            "geminiUnavailable".withCString { callback(context, 1, $0) }
        }
    }
}

