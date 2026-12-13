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

    func install(_ callback: @escaping @convention(c) () -> Void) {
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
