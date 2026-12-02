import AVFoundation
import Foundation

private final class MacMicRecorderSession {
    static let shared = MacMicRecorderSession()

    private let lock = NSLock()
    private var recorder: AVAudioRecorder?
    private var outputURL: URL?
    private var startedAt: Date?

    func start(path: String, reply: @escaping (Int32) -> Void) {
        let beginRecording = { [weak self] in
            guard let self else {
                reply(2)
                return
            }
            self.lock.lock()
            defer { self.lock.unlock() }

            self.recorder?.stop()
            self.recorder = nil
            self.outputURL = nil
            self.startedAt = nil

            let url = URL(fileURLWithPath: path)
            try? FileManager.default.removeItem(at: url)

            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 24000.0,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
            ]

            do {
                let rec = try AVAudioRecorder(url: url, settings: settings)
                guard rec.prepareToRecord(), rec.record() else {
                    reply(2)
                    return
                }
                self.recorder = rec
                self.outputURL = url
                self.startedAt = Date()
                reply(0)
            } catch {
                reply(2)
            }
        }

        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        switch status {
        case .authorized:
            DispatchQueue.main.async { beginRecording() }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async {
                    if granted {
                        beginRecording()
                    } else {
                        reply(1)
                    }
                }
            }
        case .denied, .restricted:
            reply(1)
        @unknown default:
            reply(1)
        }
    }

    func stop() -> Double {
        lock.lock()
        defer { lock.unlock() }
        guard let rec = recorder else { return -1.0 }
        let elapsed = max(rec.currentTime, startedAt.map { Date().timeIntervalSince($0) } ?? 0.0)
        rec.stop()
        recorder = nil
        startedAt = nil
        return elapsed
    }

    func cancel() {
        lock.lock()
        defer { lock.unlock() }
        recorder?.stop()
        recorder = nil
        startedAt = nil
        if let url = outputURL {
            try? FileManager.default.removeItem(at: url)
        }
        outputURL = nil
    }
}

@_cdecl("plip_mac_mic_start")
public func plip_mac_mic_start(
    _ pathPtr: UnsafePointer<UInt8>?,
    _ pathLen: Int,
    _ callback: @escaping @convention(c) (UnsafeMutableRawPointer?, Int32) -> Void,
    _ context: UnsafeMutableRawPointer?
) {
    guard let pathPtr, pathLen > 0 else {
        callback(context, 2)
        return
    }
    let data = Data(bytes: pathPtr, count: pathLen)
    guard let path = String(data: data, encoding: .utf8), !path.isEmpty else {
        callback(context, 2)
        return
    }
    MacMicRecorderSession.shared.start(path: path) { code in
        callback(context, code)
    }
}

@_cdecl("plip_mac_mic_stop")
public func plip_mac_mic_stop() -> Double {
    MacMicRecorderSession.shared.stop()
}

@_cdecl("plip_mac_mic_cancel")
public func plip_mac_mic_cancel() {
    MacMicRecorderSession.shared.cancel()
}
