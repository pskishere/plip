import AVFoundation
import CoreMedia
import Foundation

/// Query the duration of a media file in seconds via AVFoundation, or -1 if unavailable.
@_cdecl("plip_macos_audio_duration")
func plipMacosAudioDuration(
    _ path: UnsafePointer<CChar>,
    _ mime: UnsafePointer<CChar>
) -> Double {
    let url = URL(fileURLWithPath: String(cString: path))
    let type = String(cString: mime)
    let options: [String: Any] = type.isEmpty || type == "application/octet-stream"
        ? [:]
        : ["AVURLAssetOutOfBandMIMETypeKey": type]
    let asset = AVURLAsset(url: url, options: options)
    let seconds = CMTimeGetSeconds(asset.duration)
    return (seconds.isFinite && seconds > 0) ? seconds : -1.0
}

/// Stream mono 16-bit signed little-endian PCM at `sampleRate` Hz from `path` into `outFd`.
/// Returns 0 on success (including early cancellation when the reader closes the pipe),
/// 1 if the media has no readable audio track, or 2 if AVAssetReader cannot decode it.
@_cdecl("plip_macos_decode_pcm16_to_fd")
func plipMacosDecodePcm16ToFd(
    _ path: UnsafePointer<CChar>,
    _ mime: UnsafePointer<CChar>,
    _ sampleRate: Int32,
    _ outFd: Int32
) -> Int32 {
    let url = URL(fileURLWithPath: String(cString: path))
    let type = String(cString: mime)
    let options: [String: Any] = type.isEmpty || type == "application/octet-stream"
        ? [:]
        : ["AVURLAssetOutOfBandMIMETypeKey": type]
    let asset = AVURLAsset(url: url, options: options)
    let tracks = asset.tracks(withMediaType: .audio)
    guard !tracks.isEmpty else {
        return 1
    }
    guard let reader = try? AVAssetReader(asset: asset) else {
        return 2
    }
    let outputSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: Double(sampleRate),
        AVNumberOfChannelsKey: 1,
        AVLinearPCMBitDepthKey: 16,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsFloatKey: false,
        AVLinearPCMIsNonInterleaved: false,
    ]
    let output = AVAssetReaderAudioMixOutput(audioTracks: tracks, audioSettings: outputSettings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
        return 2
    }
    reader.add(output)
    guard reader.startReading() else {
        return 2
    }

    while reader.status == .reading {
        guard let sampleBuffer = output.copyNextSampleBuffer() else {
            break
        }
        guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else {
            CMSampleBufferInvalidate(sampleBuffer)
            continue
        }
        var totalLength: Int = 0
        var dataPointer: UnsafeMutablePointer<CChar>?
        let status = CMBlockBufferGetDataPointer(
            blockBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        )
        if status == kCMBlockBufferNoErr, let base = dataPointer, totalLength > 0 {
            var offset = 0
            while offset < totalLength {
                let written = Darwin.write(outFd, base.advanced(by: offset), totalLength - offset)
                if written > 0 {
                    offset += written
                } else if written < 0 && errno == EINTR {
                    continue
                } else {
                    CMSampleBufferInvalidate(sampleBuffer)
                    reader.cancelReading()
                    return 0
                }
            }
        }
        CMSampleBufferInvalidate(sampleBuffer)
    }

    return reader.status == .failed ? 2 : 0
}
