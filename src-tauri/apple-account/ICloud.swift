import CloudKit
import Foundation
#if os(iOS)
import UIKit

private final class ICloudBackgroundWork: @unchecked Sendable {
    private let lock = NSLock()
    private var expired = false
    @MainActor private var task: UIBackgroundTaskIdentifier = .invalid

    @MainActor func begin() {
        task = UIApplication.shared.beginBackgroundTask(withName: "Finish iCloud library sync") { [weak self] in
            guard let self else { return }
            lock.lock()
            expired = true
            lock.unlock()
            finish()
        }
    }

    @MainActor func finish() {
        guard task != .invalid else { return }
        let completed = task
        task = .invalid
        UIApplication.shared.endBackgroundTask(completed)
    }

    func hasExpired() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return expired
    }
}

@_cdecl("plip_icloud_background_begin")
public func plipICloudBackgroundBegin() -> UnsafeMutableRawPointer {
    let work = ICloudBackgroundWork()
    if Thread.isMainThread {
        MainActor.assumeIsolated { work.begin() }
    } else {
        DispatchQueue.main.sync { work.begin() }
    }
    return Unmanaged.passRetained(work).toOpaque()
}

@_cdecl("plip_icloud_background_expired")
public func plipICloudBackgroundExpired(_ handle: UnsafeMutableRawPointer) -> Bool {
    Unmanaged<ICloudBackgroundWork>.fromOpaque(handle).takeUnretainedValue().hasExpired()
}

@_cdecl("plip_icloud_background_finish")
public func plipICloudBackgroundFinish(_ handle: UnsafeMutableRawPointer) {
    let work = Unmanaged<ICloudBackgroundWork>.fromOpaque(handle).takeRetainedValue()
    DispatchQueue.main.async { work.finish() }
}
#endif

private let containerID = "iCloud.com.pskishere.plip"
private let recordType = "PlipLibrary"
private let snapshotField = "snapshot"
private let maxAssetSize = 128 * 1024 * 1024

private struct CloudRequest: Decodable {
    let record: String?
    let account: String?
    let path: String?
    let version: String?
}

private enum SyncError: String, Error {
    case icloudUnavailable, icloudAccountChanged, icloudConflict, icloudInvalid, icloudTooLarge
}

func runICloud(_ operation: String, payload: String, reply: @escaping (Int32, String) -> Void) {
    guard let request = try? JSONDecoder().decode(CloudRequest.self, from: Data(payload.utf8)) else {
        reply(1, "icloudInvalid")
        return
    }
    let container = CKContainer(identifier: containerID)
    func fail(_ error: Error) {
        if let issue = error as? SyncError {
            reply(1, issue.rawValue)
            return
        }
        if let cloud = error as? CKError {
            switch cloud.code {
            case .partialFailure:
                if let nested = cloud.partialErrorsByItemID?.values.first {
                    fail(nested)
                    return
                }
            case .notAuthenticated, .accountTemporarilyUnavailable:
                reply(1, "icloudUnavailable")
                return
            case .serverRecordChanged:
                reply(1, "icloudConflict")
                return
            case .quotaExceeded:
                reply(1, "icloudQuota")
                return
            case .networkFailure, .networkUnavailable, .serviceUnavailable, .requestRateLimited:
                reply(1, "icloudOffline")
                return
            default: break
            }
        }
        reply(1, "icloudFailed")
    }

    container.fetchUserRecordID { userID, error in
        if let error { fail(error); return }
        guard let userID else { fail(SyncError.icloudUnavailable); return }
        if operation == "cloud:account" {
            reply(0, userID.recordName)
            return
        }
        guard userID.recordName == request.account else {
            fail(SyncError.icloudAccountChanged)
            return
        }
        guard let record = request.record, let path = request.path else {
            fail(SyncError.icloudInvalid)
            return
        }
        let id = CKRecord.ID(recordName: record)
        let url = URL(fileURLWithPath: path)
        let db = container.privateCloudDatabase
        let reading = operation == "cloud:fetch"
        db.fetch(withRecordIDs: [id], desiredKeys: reading ? [snapshotField] : []) { result in
            do {
                let existing: CKRecord?
                do {
                    guard let item = try result.get()[id] else { throw SyncError.icloudInvalid }
                    existing = try item.get()
                } catch let error as CKError where error.code == .unknownItem {
                    existing = nil
                }
                if operation == "cloud:version" {
                    reply(0, existing?.recordChangeTag ?? "")
                    return
                }
                if reading {
                    guard let existing else { reply(0, ""); return }
                    guard let version = existing.recordChangeTag,
                          let asset = existing[snapshotField] as? CKAsset,
                          let file = asset.fileURL else { throw SyncError.icloudInvalid }
                    let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize
                    guard let size, size <= maxAssetSize else { throw SyncError.icloudTooLarge }
                    try FileManager.default.copyItem(at: file, to: url)
                    reply(0, version)
                    return
                }

                guard existing?.recordChangeTag == request.version else { throw SyncError.icloudConflict }
                let outgoing = existing ?? CKRecord(recordType: recordType, recordID: id)
                outgoing[snapshotField] = CKAsset(fileURL: url)
                db.modifyRecords(saving: [outgoing], deleting: [], savePolicy: .ifServerRecordUnchanged) { result in
                    do {
                        guard let save = try result.get().saveResults[id] else { throw SyncError.icloudInvalid }
                        guard let version = try save.get().recordChangeTag else { throw SyncError.icloudInvalid }
                        reply(0, version)
                    } catch { fail(error) }
                }
            } catch { fail(error) }
        }
    }
}
