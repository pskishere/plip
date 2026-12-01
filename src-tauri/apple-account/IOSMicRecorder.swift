import AVFoundation
import Foundation

private final class IOSMicRecorderSession {
    static let shared = IOSMicRecorderSession()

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

            let session = AVAudioSession.sharedInstance()
            do {
                try session.setCategory(
                    .playAndRecord,
                    mode: .default,
                    options: [.defaultToSpeaker, .allowBluetooth]
                )
                try session.setActive(true)
            } catch {
                reply(2)
                return
            }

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
                    try? session.setActive(false, options: .notifyOthersOnDeactivation)
                    reply(2)
                    return
                }
                self.recorder = rec
                self.outputURL = url
                self.startedAt = Date()
                reply(0)
            } catch {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                reply(2)
            }
        }

        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted:
            DispatchQueue.main.async { beginRecording() }
        case .undetermined:
            session.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    if granted {
                        beginRecording()
                    } else {
                        reply(1)
                    }
                }
            }
        case .denied:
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
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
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
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

private func resolveFileURL(_ raw: String) -> URL {
    if raw.hasPrefix("file://"), let url = URL(string: raw) {
        return url
    }
    return URL(fileURLWithPath: raw)
}

@_cdecl("plip_ios_mic_start")
public func plip_ios_mic_start(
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
    IOSMicRecorderSession.shared.start(path: path) { code in
        callback(context, code)
    }
}

@_cdecl("plip_ios_mic_stop")
public func plip_ios_mic_stop() -> Double {
    IOSMicRecorderSession.shared.stop()
}

@_cdecl("plip_ios_mic_cancel")
public func plip_ios_mic_cancel() {
    IOSMicRecorderSession.shared.cancel()
}

/// Converts any iOS-supported audio file (wav/m4a/mp3/aac/flac/aiff/caf) into
/// 24 kHz mono 16-bit signed linear PCM WAV without spawning subprocesses.
@_cdecl("plip_ios_convert_audio_to_wav")
public func plip_ios_convert_audio_to_wav(
    _ srcPtr: UnsafePointer<UInt8>?,
    _ srcLen: Int,
    _ dstPtr: UnsafePointer<UInt8>?,
    _ dstLen: Int
) -> Int32 {
    guard let srcPtr, srcLen > 0, let dstPtr, dstLen > 0 else { return 1 }
    guard let srcStr = String(data: Data(bytes: srcPtr, count: srcLen), encoding: .utf8),
          let dstStr = String(data: Data(bytes: dstPtr, count: dstLen), encoding: .utf8),
          !srcStr.isEmpty, !dstStr.isEmpty else {
        return 1
    }

    let srcURL = resolveFileURL(srcStr)
    let dstURL = URL(fileURLWithPath: dstStr)
    let didAccess = srcURL.startAccessingSecurityScopedResource()
    defer {
        if didAccess {
            srcURL.stopAccessingSecurityScopedResource()
        }
    }

    do {
        try? FileManager.default.removeItem(at: dstURL)
        let inputFile = try AVAudioFile(forReading: srcURL)
        let fileFmt = inputFile.fileFormat
        let asbd = fileFmt.streamDescription.pointee
        let isAlready24kMonoPcm16Wav =
            srcURL.pathExtension.lowercased() == "wav" &&
            asbd.mFormatID == kAudioFormatLinearPCM &&
            abs(fileFmt.sampleRate - 24000.0) < 1.0 &&
            fileFmt.channelCount == 1 &&
            asbd.mBitsPerChannel == 16 &&
            (asbd.mFormatFlags & kLinearPCMFormatFlagIsFloat) == 0 &&
            (asbd.mFormatFlags & kLinearPCMFormatFlagIsBigEndian) == 0
        if isAlready24kMonoPcm16Wav {
            try FileManager.default.copyItem(at: srcURL, to: dstURL)
            return 0
        }

        let inputFormat = inputFile.processingFormat
        guard let outputFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24000.0,
            channels: 1,
            interleaved: false
        ) else {
            return 2
        }

        let wavSettings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 24000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        let outputFile = try AVAudioFile(
            forWriting: dstURL,
            settings: wavSettings,
            commonFormat: .pcmFormatFloat32,
            interleaved: false
        )

        guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
            return 3
        }
        converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
        converter.sampleRateConverterAlgorithm = AVSampleRateConverterAlgorithm_Mastering

        let inputChunkFrames: AVAudioFrameCount = 4096
        let outputChunkFrames: AVAudioFrameCount = 4096
        guard let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: outputFormat,
            frameCapacity: outputChunkFrames
        ) else {
            return 4
        }

        var reachedEOF = false
        var totalOutputFrames: AVAudioFramePosition = 0
        // Cap conversion at 25 seconds (600,000 samples @ 24kHz); Rust validates the 20s limit.
        let maxOutputFrames: AVAudioFramePosition = 24000 * 25

        while totalOutputFrames < maxOutputFrames {
            outputBuffer.frameLength = 0
            var convertError: NSError?
            let status = converter.convert(to: outputBuffer, error: &convertError) { packetCount, outStatus in
                if reachedEOF {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                let framesToRead = min(inputChunkFrames, max(packetCount, 1024))
                guard let readBuf = AVAudioPCMBuffer(
                    pcmFormat: inputFormat,
                    frameCapacity: framesToRead
                ) else {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                do {
                    try inputFile.read(into: readBuf, frameCount: framesToRead)
                    if readBuf.frameLength == 0 {
                        reachedEOF = true
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    outStatus.pointee = .haveData
                    return readBuf
                } catch {
                    reachedEOF = true
                    outStatus.pointee = .endOfStream
                    return nil
                }
            }

            if convertError != nil {
                return 5
            }
            if outputBuffer.frameLength > 0 {
                try outputFile.write(from: outputBuffer)
                totalOutputFrames += AVAudioFramePosition(outputBuffer.frameLength)
            }
            if status == .endOfStream || status == .error {
                break
            }
        }

        return totalOutputFrames > 0 ? 0 : 6
    } catch {
        try? FileManager.default.removeItem(at: dstURL)
        return 7
    }
}
