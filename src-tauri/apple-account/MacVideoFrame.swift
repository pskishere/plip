import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

/// One JPEG of the picture at `seconds`. The web canvas cannot read a
/// `plipmedia` frame, so the system card was falling back to the app icon.
/// The caller frees the returned buffer.
@_cdecl("plip_macos_video_frame")
func plipMacosVideoFrame(
    _ path: UnsafePointer<CChar>,
    _ mime: UnsafePointer<CChar>,
    _ seconds: Double,
    _ outLength: UnsafeMutablePointer<Int>
) -> UnsafeMutablePointer<UInt8>? {
    outLength.pointee = 0
    let url = URL(fileURLWithPath: String(cString: path))
    let type = String(cString: mime)
    let asset = AVURLAsset(url: url, options: ["AVURLAssetOutOfBandMIMETypeKey": type])
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 512, height: 512)
    let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
    guard let image = try? generator.copyCGImage(at: time, actualTime: nil) else {
        return nil
    }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else {
        return nil
    }
    CGImageDestinationAddImage(
        destination,
        image,
        [kCGImageDestinationLossyCompressionQuality: 0.72] as CFDictionary
    )
    guard CGImageDestinationFinalize(destination), data.length > 0 else {
        return nil
    }
    let length = data.length
    guard let buffer = malloc(length)?.assumingMemoryBound(to: UInt8.self) else {
        return nil
    }
    data.getBytes(buffer, length: length)
    outLength.pointee = length
    return buffer
}
