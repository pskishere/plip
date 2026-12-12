import Foundation

private enum MacBackgroundActivityStore {
    static var tokens: [UInt64: NSObjectProtocol] = [:]

    static func begin(id: UInt64, reason: String) {
        if let existing = tokens.removeValue(forKey: id) {
            ProcessInfo.processInfo.endActivity(existing)
        }
        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: reason
        )
        tokens[id] = activity
    }

    static func end(id: UInt64) {
        if let activity = tokens.removeValue(forKey: id) {
            ProcessInfo.processInfo.endActivity(activity)
        }
    }
}

@_cdecl("plip_macos_background_activity_begin")
func plipMacosBackgroundActivityBegin(_ id: UInt64, _ reason: UnsafePointer<CChar>) {
    let text = String(cString: reason)
    DispatchQueue.main.async {
        MacBackgroundActivityStore.begin(id: id, reason: text)
    }
}

@_cdecl("plip_macos_background_activity_end")
func plipMacosBackgroundActivityEnd(_ id: UInt64) {
    DispatchQueue.main.async {
        MacBackgroundActivityStore.end(id: id)
    }
}
