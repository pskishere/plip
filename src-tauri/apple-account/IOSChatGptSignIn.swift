import SafariServices
import UIKit

@MainActor
private final class ChatGptBrowser: NSObject, SFSafariViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private static var active: ChatGptBrowser?
    private let id: UInt64
    private let safari: SFSafariViewController
    private let onClose: @convention(c) (UInt64, Int32) -> Void

    private init(id: UInt64, url: URL, onClose: @escaping @convention(c) (UInt64, Int32) -> Void) {
        self.id = id
        self.safari = SFSafariViewController(url: url)
        self.onClose = onClose
    }

    static func open(id: UInt64, url: URL, onClose: @escaping @convention(c) (UInt64, Int32) -> Void) {
        guard active == nil,
              let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                  .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil })?.keyWindow,
              var presenter = window.rootViewController
        else {
            onClose(id, 1)
            return
        }
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        guard !presenter.isBeingDismissed, !presenter.isBeingPresented else {
            onClose(id, 1)
            return
        }

        let browser = ChatGptBrowser(id: id, url: url, onClose: onClose)
        active = browser
        browser.safari.delegate = browser
        browser.safari.presentationController?.delegate = browser
        presenter.present(browser.safari, animated: true)
    }

    static func close(id: UInt64) {
        guard let browser = active, browser.id == id else { return }
        active = nil
        browser.safari.dismiss(animated: true)
    }

    nonisolated func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
        Task { @MainActor in finished() }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finished()
    }

    private func finished() {
        guard Self.active === self else { return }
        Self.active = nil
        onClose(id, 0)
    }
}

private let allowedOAuthHosts: Set<String> = [
    "auth.openai.com",
    "platform.claude.com",
    "account.minimax.io",
    "account.minimaxi.com",
    "platform.minimax.io",
    "platform.minimaxi.com",
    "auth.kimi.com",
    "www.kimi.com",
    "kimi.com",
    "auth.qwen.ai",
    "chat.qwen.ai",
    "console.mistral.ai",
    "accounts.google.com",
    "www.dropbox.com",
]

@_cdecl("plip_ios_chatgpt_open_browser")
public func plipIOSChatGptOpenBrowser(
    _ id: UInt64,
    _ address: UnsafePointer<CChar>,
    _ onClose: @escaping @convention(c) (UInt64, Int32) -> Void
) {
    guard let url = URL(string: String(cString: address)),
          url.scheme == "https",
          let host = url.host?.lowercased(),
          allowedOAuthHosts.contains(host)
    else {
        onClose(id, 1)
        return
    }
    DispatchQueue.main.async { ChatGptBrowser.open(id: id, url: url, onClose: onClose) }
}

@_cdecl("plip_ios_chatgpt_close_browser")
public func plipIOSChatGptCloseBrowser(_ id: UInt64) {
    DispatchQueue.main.async { ChatGptBrowser.close(id: id) }
}
