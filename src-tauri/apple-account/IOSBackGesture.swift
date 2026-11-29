import UIKit
import WebKit

@MainActor
private final class BackGesture: NSObject, UIGestureRecognizerDelegate {
    private static var associationKey: UInt8 = 0
    private weak var webview: WKWebView?
    private lazy var recognizer: UIScreenEdgePanGestureRecognizer = {
        let gesture = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(didPan(_:)))
        gesture.edges = .left
        gesture.cancelsTouchesInView = true
        gesture.delegate = self
        return gesture
    }()

    private init(webview: WKWebView) {
        self.webview = webview
        super.init()
        webview.addGestureRecognizer(recognizer)
    }

    static func setEnabled(_ enabled: Bool, on webview: WKWebView) {
        let existing = objc_getAssociatedObject(webview, &associationKey) as? BackGesture
        if let existing {
            existing.recognizer.isEnabled = enabled
        } else if enabled {
            let controller = BackGesture(webview: webview)
            objc_setAssociatedObject(webview, &associationKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let webview, webview.window != nil else { return false }
        let movement = recognizer.translation(in: webview)
        let velocity = recognizer.velocity(in: webview)
        let direction = movement == .zero ? velocity : movement
        return direction.x > abs(direction.y)
    }

    private var gestureID = 0
    private var pendingProgress: CGFloat?
    private var progressInFlight = false

    private enum Phase: String {
        case began, changed, finished, cancelled
    }

    private func send(_ phase: Phase, progress: CGFloat, velocity: CGFloat = 0,
                      completion: ((Any?, Error?) -> Void)? = nil) {
        guard let webview else { return }
        webview.evaluateJavaScript("""
            window.dispatchEvent(new CustomEvent('plip:ios-back', { detail: {
                id: \(gestureID), phase: '\(phase.rawValue)', progress: \(progress), velocity: \(velocity)
            }}))
            """, completionHandler: completion)
    }

    private func flushProgress() {
        guard !progressInFlight, let progress = pendingProgress else { return }
        pendingProgress = nil
        progressInFlight = true
        send(.changed, progress: progress) { [weak self] _, _ in
            guard let self else { return }
            self.progressInFlight = false
            self.flushProgress()
        }
    }

    @objc private func didPan(_ gesture: UIScreenEdgePanGestureRecognizer) {
        guard let webview else { return }
        let movement = gesture.translation(in: webview)
        let width = max(webview.bounds.width, 1)
        let progress = min(1, max(0, movement.x / width))
        let velocity = gesture.velocity(in: webview).x
        switch gesture.state {
        case .began:
            gestureID += 1
            pendingProgress = nil
            send(.began, progress: progress)
        case .changed:
            pendingProgress = progress
            flushProgress()
        case .ended:
            pendingProgress = nil
            let isFlick = movement.x >= 24 && velocity >= 540
            let finish = movement.x > abs(movement.y) && velocity > -440 && (progress >= 0.35 || isFlick)
            send(finish ? .finished : .cancelled, progress: progress, velocity: velocity)
        case .cancelled, .failed:
            pendingProgress = nil
            send(.cancelled, progress: progress)
        default:
            break
        }
    }
}

@_cdecl("plip_set_ios_back_gesture")
public func plipSetIosBackGesture(_ webview: UnsafeMutableRawPointer, _ enabled: Int32) {
    // Tauri's with_webview callback is run on the UI thread and owns the view.
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        BackGesture.setEnabled(enabled != 0, on: view)
    }
}
