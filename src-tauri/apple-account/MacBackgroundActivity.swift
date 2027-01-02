import Foundation

private enum MacBackgroundActivityStore {
    static var tokens: [UInt64: NSObjectProtocol] = [:]

    static func begin(id: UInt64, reason: String, allowIdleSleep: Bool) {
        if let existing = tokens.removeValue(forKey: id) {
            ProcessInfo.processInfo.endActivity(existing)
        }
        let options: ProcessInfo.ActivityOptions = allowIdleSleep
            ? [.userInitiatedAllowingIdleSystemSleep]
            : [.userInitiated, .latencyCritical]
        let activity = ProcessInfo.processInfo.beginActivity(
            options: options,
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
        MacBackgroundActivityStore.begin(id: id, reason: text, allowIdleSleep: false)
    }
}

@_cdecl("plip_macos_background_activity_begin_allowing_idle_sleep")
func plipMacosBackgroundActivityBeginAllowingIdleSleep(_ id: UInt64, _ reason: UnsafePointer<CChar>) {
    let text = String(cString: reason)
    DispatchQueue.main.async {
        MacBackgroundActivityStore.begin(id: id, reason: text, allowIdleSleep: true)
    }
}

@_cdecl("plip_macos_background_activity_end")
func plipMacosBackgroundActivityEnd(_ id: UInt64) {
    DispatchQueue.main.async {
        MacBackgroundActivityStore.end(id: id)
    }
}

/// Copies the user-assigned macOS Computer Name (System Settings -> General -> About -> Name)
/// into a caller-provided UTF-8 buffer, falling back to the local host name without `.local`.
@_cdecl("plip_macos_device_name")
func plipMacosDeviceName(_ buffer: UnsafeMutablePointer<CChar>?, _ capacity: Int) -> Int {
    guard let buffer, capacity > 1 else { return 0 }
    let localized = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let raw: String
    if !localized.isEmpty {
        raw = localized
    } else {
        let host = ProcessInfo.processInfo.hostName.trimmingCharacters(in: .whitespacesAndNewlines)
        raw = host.lowercased().hasSuffix(".local") ? String(host.dropLast(6)) : host
    }
    guard !raw.isEmpty else { return 0 }
    let bytes = Array(raw.utf8)
    var count = min(bytes.count, capacity - 1)
    while count > 0 && count < bytes.count && (bytes[count] & 0xC0) == 0x80 {
        count -= 1
    }
    for i in 0..<count {
        buffer[i] = CChar(bitPattern: bytes[i])
    }
    buffer[count] = 0
    return count
}
