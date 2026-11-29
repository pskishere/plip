import AuthenticationServices
import CryptoKit
import Foundation
import Security
import UIKit

private let googleClientID = "603228474633-1obpo34soisnglm3i2v6l53s8jsf3sd9.apps.googleusercontent.com"
private let googleScheme = "com.googleusercontent.apps.603228474633-1obpo34soisnglm3i2v6l53s8jsf3sd9"
private let googleRedirect = googleScheme + ":/oauthredirect"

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

    private init(anchor: UIWindow, reply: @escaping (Int32, String) -> Void) {
        self.anchor = anchor
        self.reply = reply
    }

    static func start(reply: @escaping (Int32, String) -> Void) {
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
            .init(name: "scope", value: "openid profile"),
            .init(name: "state", value: state),
            .init(name: "code_challenge", value: base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))),
            .init(name: "code_challenge_method", value: "S256"),
        ]
        guard let url = authorize.url else { reply(1, "googleSignInFailed"); return }
        let coordinator = GoogleBrowserSession(anchor: anchor, reply: reply)
        pending = coordinator
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: googleScheme) { callback, error in
            Task { @MainActor in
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
                do {
                    coordinator.finish(0, try await googleSubject(code: code, verifier: verifier))
                } catch {
                    coordinator.finish(1, "googleSignInFailed")
                }
            }
        }
        session.presentationContextProvider = coordinator
        coordinator.session = session
        if !session.start() { coordinator.finish(1, "googleSignInFailed") }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor }

    private func finish(_ status: Int32, _ result: String) {
        guard Self.pending === self else { return }
        session = nil
        Self.pending = nil
        reply(status, result)
    }
}

private func googleSubject(code: String, verifier: String) async throws -> String {
    struct Token: Decodable { let access_token: String }
    struct User: Decodable { let sub: String }
    func formEncode(_ value: String) -> String {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    var tokenRequest = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!, timeoutInterval: 12)
    tokenRequest.httpMethod = "POST"
    tokenRequest.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    let values = [
        "client_id": googleClientID, "code": code, "code_verifier": verifier,
        "redirect_uri": googleRedirect, "grant_type": "authorization_code",
    ]
    tokenRequest.httpBody = Data(values.map { formEncode($0.key) + "=" + formEncode($0.value) }.joined(separator: "&").utf8)
    let (tokenData, tokenResponse) = try await URLSession.shared.data(for: tokenRequest)
    guard (tokenResponse as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.userAuthenticationRequired) }
    let token = try JSONDecoder().decode(Token.self, from: tokenData)
    var profile = URLRequest(url: URL(string: "https://openidconnect.googleapis.com/v1/userinfo")!, timeoutInterval: 12)
    profile.setValue("Bearer " + token.access_token, forHTTPHeaderField: "Authorization")
    let (data, response) = try await URLSession.shared.data(for: profile)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.userAuthenticationRequired) }
    return try JSONDecoder().decode(User.self, from: data).sub
}

@_cdecl("plip_ios_google_sign_in")
public func plipIOSGoogleSignIn(
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    DispatchQueue.main.async {
        GoogleBrowserSession.start { status, message in
            message.withCString { callback(context, status, $0) }
        }
    }
}
