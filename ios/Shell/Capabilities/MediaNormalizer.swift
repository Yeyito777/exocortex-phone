import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers

/// Image/document normalisation for attachments (docs/BRIDGE.md "media"),
/// grown from the old app's ChatComposerAttachmentLoader. Pure and
/// thread-agnostic: callers run it off the main thread.
enum MediaNormalizer {
    // Limits proven by the old app (ChatComposerAttachmentLoader).
    static let maxImageDimension = 2_048
    static let maxImageBytes = 4 * 1_024 * 1_024
    static let maxDocumentBytes = 24 * 1_024 * 1_024
    static let defaultMaxTextChars = 120_000
    /// Bounded input (48 MP ProRAW/TIFF fit); ImageIO thumbnails never decode it all.
    static let maxSourceBytes = 160 * 1_024 * 1_024

    struct Failure: Error, LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    /// HEIC/HEIF/RAW/oversized/rotated → JPEG (PNG when it has alpha), long
    /// edge ≤ 2048 px, ≤ 4 MiB, EXIF orientation applied. Small upright
    /// PNG/JPEG/GIF/WebP pass through unchanged.
    static func image(_ data: Data, name: String) throws -> JSONValue {
        guard !data.isEmpty, data.count <= maxSourceBytes else { throw Failure("Image is too large") }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0 else {
            throw Failure("The image could not be decoded")
        }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
        let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
        let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
        let sourceType = CGImageSourceGetType(source) as String?
        let passthroughMime: String? = switch sourceType {
        case UTType.png.identifier: "image/png"
        case UTType.jpeg.identifier: "image/jpeg"
        case UTType.gif.identifier: "image/gif"
        case UTType.webP.identifier: "image/webp"
        default: nil
        }
        if let passthroughMime, orientation == 1, data.count <= maxImageBytes,
           max(width, height) <= maxImageDimension, width > 0 {
            return file(name: name, mimeType: passthroughMime, data: data, width: width, height: height)
        }

        let hasAlpha = (properties[kCGImagePropertyHasAlpha] as? Bool) ?? false
        var dimension = min(maxImageDimension, max(width, height) > 0 ? max(width, height) : maxImageDimension)
        var quality = 0.85
        while true {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: dimension,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                throw Failure("The image could not be decoded")
            }
            let alpha = hasAlpha && Self.imageHasAlpha(image)
            let type = alpha ? UTType.png : UTType.jpeg
            let output = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else {
                throw Failure("The image could not be encoded")
            }
            let encodeOptions: [CFString: Any] = alpha ? [:] : [kCGImageDestinationLossyCompressionQuality: quality]
            CGImageDestinationAddImage(destination, image, encodeOptions as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw Failure("The image could not be encoded") }
            if output.length <= maxImageBytes || dimension <= 256 {
                return file(name: replacingExtension(of: name, with: alpha ? "png" : "jpg"),
                            mimeType: alpha ? "image/png" : "image/jpeg",
                            data: output as Data, width: image.width, height: image.height)
            }
            // Too big: lower JPEG quality first, then dimensions.
            if !alpha && quality > 0.6 {
                quality -= 0.12
            } else {
                dimension = Int(Double(dimension) * 0.8)
            }
        }
    }

    private static func imageHasAlpha(_ image: CGImage) -> Bool {
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: false
        default: true
        }
    }

    /// Documents: raw bytes plus extracted text for PDFs and text types.
    /// Images picked as documents are normalised like photos.
    static func document(url: URL, maxTextChars: Int) throws -> JSONValue {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .nameKey])
        let name = values.name ?? url.lastPathComponent
        if let size = values.fileSize, size > maxDocumentBytes {
            throw Failure("\(name) is larger than 24 MB")
        }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        guard data.count <= maxDocumentBytes else { throw Failure("\(name) is larger than 24 MB") }
        let type = values.contentType ?? UTType(filenameExtension: url.pathExtension) ?? .data
        if type.conforms(to: .image), let normalized = try? image(data, name: name) {
            return normalized
        }
        var result: [String: JSONValue] = [
            "name": .string(name),
            "mimeType": .string(type.preferredMIMEType ?? "application/octet-stream"),
            "sizeBytes": .int(data.count),
            "base64": .string(data.base64EncodedString()),
        ]
        if type.conforms(to: .pdf) || url.pathExtension.lowercased() == "pdf" {
            result["mimeType"] = "application/pdf"
            if let document = PDFDocument(data: data) {
                result["pageCount"] = .int(document.pageCount)
                var text = ""
                var truncated = false
                for index in 0..<document.pageCount {
                    guard let pageText = document.page(at: index)?.string, !pageText.isEmpty else { continue }
                    if !text.isEmpty { text += "\n\n" }
                    text += "[Page \(index + 1)]\n\(pageText)"
                    if text.count > maxTextChars { truncated = true; break }
                }
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    result["text"] = .string(String(text.prefix(maxTextChars)))
                    result["textTruncated"] = .bool(truncated || text.count > maxTextChars)
                }
            }
        } else if type.conforms(to: .text) || type.conforms(to: .sourceCode) || isCommonTextExtension(url.pathExtension) {
            let decoded = String(data: data, encoding: .utf8)
                ?? String(data: data, encoding: .utf16)
                ?? String(data: data, encoding: .isoLatin1)
            if let decoded {
                result["text"] = .string(String(decoded.prefix(maxTextChars)))
                result["textTruncated"] = .bool(decoded.count > maxTextChars)
                if type.preferredMIMEType == nil { result["mimeType"] = "text/plain" }
            }
        }
        return .object(result)
    }

    static func file(name: String, mimeType: String, data: Data, width: Int?, height: Int?) -> JSONValue {
        var result: [String: JSONValue] = [
            "name": .string(name),
            "mimeType": .string(mimeType),
            "sizeBytes": .int(data.count),
            "base64": .string(data.base64EncodedString()),
        ]
        if let width { result["width"] = .int(width) }
        if let height { result["height"] = .int(height) }
        return .object(result)
    }

    private static func isCommonTextExtension(_ value: String) -> Bool {
        [
            "txt", "md", "markdown", "json", "jsonl", "yaml", "yml", "xml",
            "csv", "tsv", "swift", "ts", "tsx", "js", "jsx", "py", "rb",
            "rs", "go", "java", "kt", "c", "h", "cpp", "hpp", "sh", "zsh",
            "css", "html", "sql", "toml", "ini", "log",
        ].contains(value.lowercased())
    }

    static func replacingExtension(of name: String, with newExtension: String) -> String {
        let stem = (name as NSString).deletingPathExtension
        return "\(stem.isEmpty ? "image" : stem).\(newExtension)"
    }
}
