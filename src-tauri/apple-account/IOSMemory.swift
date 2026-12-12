import Foundation
import Darwin

/// The memory the device can still hand to the app.
///
/// The system answers with nothing on the simulator, because the simulator
/// does not track memory pressure at all. There the system's own counters
/// are asked instead, so the simulator is not told that it has no memory.
@_cdecl("plip_ios_available_memory")
public func plipIOSAvailableMemory() -> UInt64 {
    let reported = UInt64(max(0, os_proc_available_memory()))
    if reported > 0 {
        return reported
    }
    return machAvailableMemory()
}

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
