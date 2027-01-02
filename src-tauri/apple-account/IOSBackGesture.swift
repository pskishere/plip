import UIKit
import WebKit

@MainActor
private final class BackGesture: NSObject, UIGestureRecognizerDelegate {
    private static var associationKey: UInt8 = 0
    private weak var webview: WKWebView?
    private var edgeWidth: CGFloat
    private lazy var recognizer: UIScreenEdgePanGestureRecognizer = {
        let gesture = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(didPan(_:)))
        gesture.edges = .left
        gesture.cancelsTouchesInView = true
        gesture.delegate = self
        return gesture
    }()
    private lazy var readerRecognizer: UIPanGestureRecognizer = {
        let gesture = UIPanGestureRecognizer(target: self, action: #selector(didPan(_:)))
        gesture.maximumNumberOfTouches = 1
        gesture.cancelsTouchesInView = true
        gesture.delegate = self
        return gesture
    }()

    private init(webview: WKWebView, edgeWidth: CGFloat) {
        self.webview = webview
        self.edgeWidth = edgeWidth
        super.init()
        configure(enabled: true, edgeWidth: edgeWidth)
        webview.addGestureRecognizer(recognizer)
        webview.addGestureRecognizer(readerRecognizer)
    }

    private func configure(enabled: Bool, edgeWidth: CGFloat) {
        self.edgeWidth = edgeWidth
        recognizer.isEnabled = enabled && edgeWidth <= 0
        readerRecognizer.isEnabled = enabled && edgeWidth > 0
    }

    static func setEnabled(_ enabled: Bool, edgeWidth: CGFloat, on webview: WKWebView) {
        let existing = objc_getAssociatedObject(webview, &associationKey) as? BackGesture
        if let existing {
            existing.configure(enabled: enabled, edgeWidth: edgeWidth)
        } else if enabled {
            let controller = BackGesture(webview: webview, edgeWidth: edgeWidth)
            objc_setAssociatedObject(webview, &associationKey, controller, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer === readerRecognizer else { return true }
        guard let webview else { return false }
        return touch.type == .direct && touch.location(in: webview).x - webview.bounds.minX < edgeWidth
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let webview,
              gestureRecognizer === recognizer || gestureRecognizer === readerRecognizer,
              otherGestureRecognizer !== recognizer,
              otherGestureRecognizer !== readerRecognizer else {
            return false
        }
        if otherGestureRecognizer === webview.scrollView.panGestureRecognizer {
            return true
        }
        guard otherGestureRecognizer is UIPanGestureRecognizer,
              let otherView = otherGestureRecognizer.view,
              otherView is UIScrollView else {
            return false
        }
        return otherView.isDescendant(of: webview)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let webview, webview.window != nil, let pan = gestureRecognizer as? UIPanGestureRecognizer else {
            return false
        }
        let movement = pan.translation(in: webview)
        let velocity = pan.velocity(in: webview)
        let direction = movement == .zero ? velocity : movement
        return direction.x > abs(direction.y) * 0.78
    }

    private var gestureID = 0
    private var inFlightGestureID = 0
    private var pendingProgress: CGFloat?
    private var progressInFlight = false

    private enum Phase: String {
        case began, changed, finished, cancelled
    }

    private func send(_ phase: Phase, progress: CGFloat, velocity: CGFloat = 0,
                      completion: ((Any?, Error?) -> Void)? = nil) {
        guard let webview else { return }
        let p = phase.rawValue
        webview.evaluateJavaScript(
            "window.__plipIosBack?window.__plipIosBack(\(gestureID),'\(p)',\(progress),\(velocity)):window.dispatchEvent(new CustomEvent('plip:ios-back',{detail:{id:\(gestureID),phase:'\(p)',progress:\(progress),velocity:\(velocity)}}));void 0",
            completionHandler: completion
        )
    }

    private func flushProgress() {
        guard !progressInFlight, let progress = pendingProgress else { return }
        let activeID = gestureID
        pendingProgress = nil
        progressInFlight = true
        inFlightGestureID = activeID
        send(.changed, progress: progress) { [weak self] _, _ in
            guard let self, self.inFlightGestureID == activeID else { return }
            self.progressInFlight = false
            self.flushProgress()
        }
    }

    @objc private func didPan(_ gesture: UIPanGestureRecognizer) {
        guard let webview else { return }
        let movement = gesture.translation(in: webview)
        let width = max(webview.bounds.width, 1)
        let progress = min(1, max(0, movement.x / width))
        let velocity = gesture.velocity(in: webview).x
        switch gesture.state {
        case .began:
            gestureID += 1
            inFlightGestureID = gestureID
            pendingProgress = nil
            progressInFlight = false
            send(.began, progress: progress)
        case .changed:
            pendingProgress = progress
            flushProgress()
        case .ended:
            pendingProgress = nil
            // gestureRecognizerShouldBegin already verified horizontal intent;
            // once dragging, judge commit by horizontal progress and velocity so
            // slight vertical thumb drift on release never snaps back a half-swiped screen.
            let isFlick = movement.x >= 18 && velocity >= 280
            let finish = velocity > -260 && (progress >= 0.28 || isFlick)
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
public func plipSetIosBackGesture(_ webview: UnsafeMutableRawPointer, _ enabled: Int32, _ edgeWidth: Double) {
    // Tauri's with_webview callback is run on the UI thread and owns the view.
    MainActor.assumeIsolated {
        let view = Unmanaged<WKWebView>.fromOpaque(webview).takeUnretainedValue()
        BackGesture.setEnabled(enabled != 0, edgeWidth: CGFloat(edgeWidth), on: view)
    }
}
