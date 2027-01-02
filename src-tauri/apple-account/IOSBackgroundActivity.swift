import Foundation
import UIKit

private enum IOSBackgroundActivityStore {
    // Accessed only on the main queue.
    static var activeReasons: [UInt64: String] = [:]
    static var tasks: [UInt64: UIBackgroundTaskIdentifier] = [:]
    static var observersInstalled = false

    static func installObserversIfNeeded() {
        guard !observersInstalled else { return }
        observersInstalled = true
        NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { _ in
            for (id, reason) in activeReasons {
                if tasks[id] == nil {
                    startTask(id: id, reason: reason)
                }
            }
        }
        NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { _ in
            // Release stale background task assertions on foreground return;
            // a fresh assertion will be created if the app backgrounds again.
            for id in Array(tasks.keys) {
                endTaskOnly(id: id)
            }
        }
    }

    static func startTask(id: UInt64, reason: String) {
        endTaskOnly(id: id)
        var taskId: UIBackgroundTaskIdentifier = .invalid
        taskId = UIApplication.shared.beginBackgroundTask(withName: reason) {
            endTaskOnly(id: id)
        }
        if taskId != .invalid {
            tasks[id] = taskId
        }
    }

    static func endTaskOnly(id: UInt64) {
        if let task = tasks.removeValue(forKey: id) {
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    static func begin(id: UInt64, reason: String) {
        installObserversIfNeeded()
        activeReasons[id] = reason
        // Acquire a UIBackgroundTask immediately only when already backgrounding/backgrounded.
        // While active in foreground, defer until didEnterBackgroundNotification so iOS grants
        // a full fresh background window each time the user leaves the app.
        if UIApplication.shared.applicationState != .active {
            startTask(id: id, reason: reason)
        }
    }

    static func end(id: UInt64) {
        activeReasons.removeValue(forKey: id)
        endTaskOnly(id: id)
    }
}

@_cdecl("plip_ios_background_activity_begin")
func plipIosBackgroundActivityBegin(_ id: UInt64, _ reason: UnsafePointer<CChar>) {
    let text = String(cString: reason)
    DispatchQueue.main.async {
        IOSBackgroundActivityStore.begin(id: id, reason: text)
    }
}

@_cdecl("plip_ios_background_activity_end")
func plipIosBackgroundActivityEnd(_ id: UInt64) {
    DispatchQueue.main.async {
        IOSBackgroundActivityStore.end(id: id)
    }
}
