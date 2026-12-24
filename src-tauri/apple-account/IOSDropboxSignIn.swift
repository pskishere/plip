import AuthenticationServices
import Foundation
import UIKit

@MainActor
private final class DropboxBrowserSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private static var pending: DropboxBrowserSession?
    private let anchor: UIWindow
    private let reply: (Int32, String) -> Void
    private var session: ASWebAuthenticationSession?

    private init(anchor: UIWindow, reply: @escaping (Int32, String) -> Void) {
        self.anchor = anchor
        self.reply = reply
    }

    static func start(urlString: String, callbackScheme: String, reply: @escaping (Int32, String) -> Void) {
        guard pending == nil,
              let url = URL(string: urlString),
              !callbackScheme.isEmpty,
              let anchor = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil })?.keyWindow
        else {
            reply(1, "dropboxSignInFailed")
            return
        }
        let coordinator = DropboxBrowserSession(anchor: anchor, reply: reply)
        pending = coordinator
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { callback, error in
            Task { @MainActor in
                guard pending === coordinator else { return }
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    coordinator.finish(1, "cancelled")
                    return
                }
                guard let callback else {
                    coordinator.finish(1, "dropboxSignInFailed")
                    return
                }
                coordinator.finish(0, callback.absoluteString)
            }
        }
        session.presentationContextProvider = coordinator
        coordinator.session = session
        if !session.start() {
            coordinator.finish(1, "dropboxSignInFailed")
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor }

    static func cancelCurrent() {
        guard let coordinator = pending else { return }
        coordinator.session?.cancel()
        coordinator.finish(1, "cancelled")
    }

    private func finish(_ status: Int32, _ result: String) {
        guard Self.pending === self else { return }
        session = nil
        Self.pending = nil
        reply(status, result)
    }
}

@_cdecl("plip_ios_dropbox_authorize")
public func plipIOSDropboxAuthorize(
    _ urlPtr: UnsafePointer<CChar>,
    _ schemePtr: UnsafePointer<CChar>,
    _ context: UnsafeMutableRawPointer?,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>) -> Void
) {
    let urlString = String(cString: urlPtr)
    let callbackScheme = String(cString: schemePtr)
    DispatchQueue.main.async {
        DropboxBrowserSession.start(urlString: urlString, callbackScheme: callbackScheme) { status, message in
            message.withCString { pointer in
                callback(context, status, pointer)
            }
        }
    }
}

@_cdecl("plip_ios_dropbox_cancel")
public func plipIOSDropboxCancel() {
    DispatchQueue.main.async {
        DropboxBrowserSession.cancelCurrent()
    }
}
