import CoreGraphics
import Foundation
import ImageIO
import Vision

private struct OcrLinePayload: Encodable {
    let text: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

private func resolveRecognitionLanguages(for hint: String?) -> [String]? {
    guard let raw = hint?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    let normalized = raw.lowercased().replacingOccurrences(of: "_", with: "-")
    if normalized == "zh-hant" || normalized == "zh-tw" || normalized == "zh-hk" || normalized == "zh-mo" {
        return ["zh-Hant", "zh-Hans", "en-US"]
    }
    if normalized == "zh" || normalized.hasPrefix("zh-") || normalized == "zho" || normalized == "cmn" || normalized == "yue" {
        return ["zh-Hans", "zh-Hant", "en-US"]
    }
    let primary = normalized.split(separator: "-").first.map(String.init) ?? normalized
    switch primary {
    case "en", "eng":
        return ["en-US"]
    case "ja", "jpn":
        return ["ja-JP", "en-US"]
    case "ko", "kor":
        return ["ko-KR", "en-US"]
    case "fr", "fra":
        return ["fr-FR", "en-US"]
    case "de", "deu":
        return ["de-DE", "en-US"]
    case "es", "spa":
        return ["es-ES", "en-US"]
    case "it", "ita":
        return ["it-IT", "en-US"]
    case "pt", "por":
        return ["pt-BR", "en-US"]
    case "ru", "rus":
        return ["ru-RU", "en-US"]
    case "uk", "ukr":
        return ["uk-UA", "en-US"]
    case "vi", "vie":
        return ["vi-VN", "en-US"]
    case "th", "tha":
        return ["th-TH", "en-US"]
    case "ar", "ara":
        return ["ar-SA", "en-US"]
    default:
        return nil
    }
}

private func runVisionOcr(imageData: Data, languageHint: String?) -> Result<String, Error> {
    guard let source = CGImageSourceCreateWithData(imageData as CFData, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
        return .failure(NSError(domain: "PlipVisionOCR", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid image data"]))
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if let hinted = resolveRecognitionLanguages(for: languageHint) {
        let supported = (try? request.supportedRecognitionLanguages()) ?? []
        let filtered = supported.isEmpty ? hinted : hinted.filter { supported.contains($0) }
        if !filtered.isEmpty {
            if #available(iOS 16.0, macOS 13.0, *) {
                request.automaticallyDetectsLanguage = false
            }
            request.recognitionLanguages = filtered
        } else if #available(iOS 16.0, macOS 13.0, *) {
            request.automaticallyDetectsLanguage = true
        } else {
            request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ja-JP", "ko-KR"]
        }
    } else if #available(iOS 16.0, macOS 13.0, *) {
        request.automaticallyDetectsLanguage = true
    } else {
        request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US", "ja-JP", "ko-KR"]
    }

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return .failure(error)
    }

    let observations = request.results ?? []
    var lines: [OcrLinePayload] = []
    lines.reserveCapacity(observations.count)
    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        let trimmed = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        let box = obs.boundingBox
        // Vision boundingBox uses bottom-left origin; flip Y to top-left web coordinates.
        let topY = max(0.0, min(1.0, 1.0 - box.origin.y - box.size.height))
        lines.append(
            OcrLinePayload(
                text: trimmed,
                x: max(0.0, min(1.0, box.origin.x)),
                y: topY,
                width: max(0.001, min(1.0, box.size.width)),
                height: max(0.001, min(1.0, box.size.height))
            )
        )
    }

    // Sort top-to-bottom, then left-to-right within the same visual line band.
    lines.sort { a, b in
        if abs(a.y - b.y) > max(a.height, b.height) * 0.55 {
            return a.y < b.y
        }
        return a.x < b.x
    }

    do {
        let encoded = try JSONEncoder().encode(lines)
        let json = String(data: encoded, encoding: .utf8) ?? "[]"
        return .success(json)
    } catch {
        return .failure(error)
    }
}

@_cdecl("plip_apple_vision_ocr")
public func plipAppleVisionOcr(
    _ bytesPtr: UnsafePointer<UInt8>?,
    _ length: Int,
    _ languageHintPtr: UnsafePointer<CChar>?,
    _ outJsonPtr: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?,
    _ outErrPtr: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?
) -> Int32 {
    guard let bytesPtr, length > 0 else {
        if let outErrPtr { outErrPtr.pointee = strdup("Empty image buffer") }
        return 1
    }
    let languageHint: String? = languageHintPtr.flatMap { ptr in
        let raw = String(cString: ptr).trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? nil : raw
    }
    let data = Data(bytes: bytesPtr, count: length)
    switch runVisionOcr(imageData: data, languageHint: languageHint) {
    case .success(let json):
        if let outJsonPtr { outJsonPtr.pointee = strdup(json) }
        return 0
    case .failure(let error):
        if let outErrPtr { outErrPtr.pointee = strdup(error.localizedDescription) }
        return 1
    }
}

@_cdecl("plip_apple_vision_free_string")
public func plipAppleVisionFreeString(_ ptr: UnsafeMutablePointer<CChar>?) {
    if let ptr {
        free(ptr)
    }
}
