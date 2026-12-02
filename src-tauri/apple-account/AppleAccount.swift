import AuthenticationServices
import Foundation

#if os(iOS)
import UIKit
#else
import AppKit
#endif

public typealias PlipReply = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void

@MainActor
private final class AppleSignIn: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private static var pending: AppleSignIn?
    private let window: ASPresentationAnchor
    private let completion: (Int32, String) -> Void
    private var controller: ASAuthorizationController?

    private init(window: ASPresentationAnchor, completion: @escaping (Int32, String) -> Void) {
        self.window = window
        self.completion = completion
    }

    static func start(completion: @escaping (Int32, String) -> Void) {
        guard pending == nil else {
            completion(1, "appleSignInFailed")
            return
        }
        #if os(iOS)
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .first(where: { $0.keyWindow != nil })?.keyWindow
        #else
        let window = NSApplication.shared.keyWindow ?? NSApplication.shared.mainWindow
        #endif
        guard let window else {
            completion(1, "appleSignInFailed")
            return
        }
        let signIn = AppleSignIn(window: window, completion: completion)
        pending = signIn
        let request = ASAuthorizationAppleIDProvider().createRequest()
        let controller = ASAuthorizationController(authorizationRequests: [request])
        controller.delegate = signIn
        controller.presentationContextProvider = signIn
        signIn.controller = controller
        controller.performRequests()
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        window
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              !credential.user.isEmpty else {
            finish(1, "appleSignInFailed")
            return
        }
        finish(0, credential.user)
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        let cancelled = (error as? ASAuthorizationError)?.code == .canceled
        finish(1, cancelled ? "cancelled" : "appleSignInFailed")
    }

    private func finish(_ status: Int32, _ message: String) {
        AppleSignIn.pending = nil
        completion(status, message)
    }
}

@_cdecl("plip_apple_account_call")
public func plipAppleAccountCall(
    _ operation: UnsafePointer<CChar>,
    _ user: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping PlipReply
) {
    let reply: (Int32, String) -> Void = { status, message in
        message.withCString { callback(context, status, $0) }
    }
    let action = String(cString: operation)
    if action.hasPrefix("cloud:") {
        runICloud(action, payload: String(cString: user), reply: reply)
        return
    }
    switch action {
    case "signIn":
        DispatchQueue.main.async {
            AppleSignIn.start(completion: reply)
        }
    case "credential":
        ASAuthorizationAppleIDProvider().getCredentialState(forUserID: String(cString: user)) { state, error in
            switch state {
            case .authorized: reply(0, "authorized")
            case .revoked, .transferred: reply(0, "expired")
            case .notFound where error == nil: reply(0, "expired")
            default: reply(1, "appleCredentialUnavailable")
            }
        }
    default:
        reply(1, "appleSignInFailed")
    }
}
