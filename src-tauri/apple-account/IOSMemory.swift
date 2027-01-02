import Foundation
import Darwin
import UIKit

/// The memory the device can still hand to the app.
///
/// The system answers with nothing on the simulator, because the simulator
/// does not track memory pressure at all. Only on the simulator do we fall
/// back to host VM counters; on a real device a zero answer from
/// `os_proc_available_memory()` means the app is at the Jetsam ceiling.
@_cdecl("plip_ios_available_memory")
public func plipIOSAvailableMemory() -> UInt64 {
    #if targetEnvironment(simulator)
    let reported = UInt64(max(0, os_proc_available_memory()))
    return reported > 0 ? reported : machAvailableMemory()
    #else
    return UInt64(max(0, os_proc_available_memory()))
    #endif
}

/// Total physical RAM installed on this iOS device.
@_cdecl("plip_ios_physical_memory")
public func plipIOSPhysicalMemory() -> UInt64 {
    return ProcessInfo.processInfo.physicalMemory
}

private final class IOSMemoryWarningObserver {
    static let shared = IOSMemoryWarningObserver()
    private var token: NSObjectProtocol?
    private let nameLock = NSLock()
    private var cachedUserDeviceName: String = ""

    func captureDeviceNameOnMain() {
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        nameLock.lock()
        cachedUserDeviceName = name
        nameLock.unlock()
    }

    func readCachedDeviceName() -> String {
        if Thread.isMainThread {
            captureDeviceNameOnMain()
        }
        nameLock.lock()
        defer { nameLock.unlock() }
        return cachedUserDeviceName
    }

    func install(_ callback: @escaping @convention(c) () -> Void) {
        captureDeviceNameOnMain()
        if let token {
            NotificationCenter.default.removeObserver(token)
        }
        token = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { _ in
            callback()
        }
    }
}

private func iosHardwareMachineIdentifier() -> String {
    var systemInfo = utsname()
    uname(&systemInfo)
    return withUnsafePointer(to: &systemInfo.machine) {
        $0.withMemoryRebound(to: CChar.self, capacity: 1) {
            String(cString: $0)
        }
    }
}

private func friendlyAppleDeviceModel(_ identifier: String) -> String {
    switch identifier {
    // iPhone 17 / Air family
    case "iPhone18,1": return "iPhone 17 Pro"
    case "iPhone18,2": return "iPhone 17 Pro Max"
    case "iPhone18,3": return "iPhone 17"
    case "iPhone18,4": return "iPhone Air"
    // iPhone 16 family
    case "iPhone17,1": return "iPhone 16 Pro"
    case "iPhone17,2": return "iPhone 16 Pro Max"
    case "iPhone17,3": return "iPhone 16"
    case "iPhone17,4": return "iPhone 16 Plus"
    case "iPhone17,5": return "iPhone 16e"
    // iPhone 15 family
    case "iPhone16,1": return "iPhone 15 Pro"
    case "iPhone16,2": return "iPhone 15 Pro Max"
    case "iPhone15,4": return "iPhone 15"
    case "iPhone15,5": return "iPhone 15 Plus"
    // iPhone 14 family
    case "iPhone15,2": return "iPhone 14 Pro"
    case "iPhone15,3": return "iPhone 14 Pro Max"
    case "iPhone14,7": return "iPhone 14"
    case "iPhone14,8": return "iPhone 14 Plus"
    // iPhone 13 / SE 3
    case "iPhone14,2": return "iPhone 13 Pro"
    case "iPhone14,3": return "iPhone 13 Pro Max"
    case "iPhone14,4": return "iPhone 13 mini"
    case "iPhone14,5": return "iPhone 13"
    case "iPhone14,6": return "iPhone SE"
    // iPhone 12
    case "iPhone13,1": return "iPhone 12 mini"
    case "iPhone13,2": return "iPhone 12"
    case "iPhone13,3": return "iPhone 12 Pro"
    case "iPhone13,4": return "iPhone 12 Pro Max"
    // iPhone 11 / SE 2
    case "iPhone12,1": return "iPhone 11"
    case "iPhone12,3": return "iPhone 11 Pro"
    case "iPhone12,5": return "iPhone 11 Pro Max"
    case "iPhone12,8": return "iPhone SE"
    // iPad families
    case "iPad16,3", "iPad16,4", "iPad16,5", "iPad16,6",
         "iPad14,3", "iPad14,4", "iPad14,5", "iPad14,6",
         "iPad13,4", "iPad13,5", "iPad13,6", "iPad13,7",
         "iPad13,8", "iPad13,9", "iPad13,10", "iPad13,11":
        return "iPad Pro"
    case "iPad15,3", "iPad15,4", "iPad15,5", "iPad15,6",
         "iPad14,8", "iPad14,9", "iPad14,10", "iPad14,11",
         "iPad13,16", "iPad13,17", "iPad13,1", "iPad13,2":
        return "iPad Air"
    case "iPad16,1", "iPad16,2", "iPad14,1", "iPad14,2":
        return "iPad mini"
    default:
        if identifier.hasPrefix("iPad") { return "iPad" }
        if identifier.hasPrefix("iPhone") { return "iPhone" }
        return ""
    }
}

/// Copies the user-assigned iOS device name (when available) or the exact Apple hardware
/// model name (on iOS 16+ where `UIDevice.current.name` returns a generic class label).
@_cdecl("plip_ios_device_name")
public func plipIOSDeviceName(_ buffer: UnsafeMutablePointer<CChar>?, _ capacity: Int) -> Int {
    guard let buffer, capacity > 1 else { return 0 }
    let userAssigned = IOSMemoryWarningObserver.shared.readCachedDeviceName()
    let isGeneric = userAssigned.isEmpty
        || userAssigned.caseInsensitiveCompare("iPhone") == .orderedSame
        || userAssigned.caseInsensitiveCompare("iPad") == .orderedSame
        || userAssigned.caseInsensitiveCompare("iPod touch") == .orderedSame

    let resolved: String
    if !isGeneric {
        resolved = userAssigned
    } else {
        #if targetEnvironment(simulator)
        let simName = ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        resolved = !simName.isEmpty ? simName : userAssigned
        #else
        let model = friendlyAppleDeviceModel(iosHardwareMachineIdentifier())
        resolved = !model.isEmpty ? model : userAssigned
        #endif
    }
    guard !resolved.isEmpty else { return 0 }
    let bytes = Array(resolved.utf8)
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

/// Forward iOS memory-pressure warnings to Rust so idle native caches
/// (ZipVoice ONNX engine, SQLite read pool, Edge TTS cache) are dropped
/// proactively before Jetsam terminates the app.
@_cdecl("plip_ios_install_memory_warning_observer")
public func plipIOSInstallMemoryWarningObserver(
    _ callback: @escaping @convention(c) () -> Void
) {
    DispatchQueue.main.async {
        IOSMemoryWarningObserver.shared.install(callback)
    }
}

#if targetEnvironment(simulator)
/// The free and reclaimable memory, as the system's own counters report it.
private func machAvailableMemory() -> UInt64 {
    var stats = vm_statistics64()
    var count = mach_msg_type_number_t(
        MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size
    )
    let status = withUnsafeMutableBytes(of: &stats) { raw -> Int32 in
        guard let pointer = raw.bindMemory(to: integer_t.self).baseAddress else {
            return KERN_FAILURE
        }
        return host_statistics(
            mach_host_self(),
            HOST_VM_INFO,
            pointer,
            &count
        )
    }
    guard status == KERN_SUCCESS else { return 0 }
    // The memory that can be handed out is the free memory plus the
    // memory that is there but not in use: the inactive pages are what
    // the system reclaims first when something needs room.
    let pageSize = UInt64(vm_kernel_page_size)
    return UInt64(stats.free_count + stats.inactive_count) * pageSize
}
#endif
