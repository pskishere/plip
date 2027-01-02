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

private func encodePcm16MonoWav(samples: [Int16], sampleRate: UInt32) -> Data {
    let dataSize = UInt32(samples.count * 2)
    let riffSize = 36 &+ dataSize
    let byteRate = sampleRate &* 2
    var data = Data(capacity: 44 + Int(dataSize))
    func appendLE32(_ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    func appendLE16(_ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
    appendLE32(riffSize)
    data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
    data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
    appendLE32(16) // PCM fmt chunk size
    appendLE16(1)  // AudioFormat = PCM
    appendLE16(1)  // NumChannels = Mono
    appendLE32(sampleRate)
    appendLE32(byteRate)
    appendLE16(2)  // BlockAlign
    appendLE16(16) // BitsPerSample
    data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
    appendLE32(dataSize)
    samples.withUnsafeBytes { raw in
        data.append(contentsOf: raw)
    }
    return data
}

/// Converts any iOS-supported audio file (wav/m4a/mp3/aac/flac/aiff/caf) into a
/// clean standard 44-byte RIFF/WAVE 24 kHz mono 16-bit PCM file without spawning subprocesses.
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
        let inputFormat = inputFile.processingFormat
        guard let outputFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24000.0,
            channels: 1,
            interleaved: false
        ) else {
            return 2
        }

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
        // Cap conversion at 25 seconds (600,000 samples @ 24kHz); Rust validates the 20s limit.
        let maxOutputFrames = 24000 * 25
        var pcmSamples: [Int16] = []
        pcmSamples.reserveCapacity(min(maxOutputFrames, 24000 * 10))

        while pcmSamples.count < maxOutputFrames {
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
            let n = Int(outputBuffer.frameLength)
            if n > 0, let channel = outputBuffer.floatChannelData?[0] {
                let take = min(n, maxOutputFrames - pcmSamples.count)
                for i in 0..<take {
                    let v = channel[i]
                    let clamped = v.isFinite ? max(-1.0, min(1.0, v)) : 0.0
                    let sample = Int16((clamped * 32767.0).rounded())
                    pcmSamples.append(sample.littleEndian)
                }
            }
            if status == .endOfStream || status == .error {
                break
            }
        }

        guard !pcmSamples.isEmpty else { return 6 }
        let wavData = encodePcm16MonoWav(samples: pcmSamples, sampleRate: 24000)
        try wavData.write(to: dstURL, options: .atomic)
        return 0
    } catch {
        try? FileManager.default.removeItem(at: dstURL)
        return 7
    }
}
