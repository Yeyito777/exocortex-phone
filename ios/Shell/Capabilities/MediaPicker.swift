import AVFoundation
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Photos, camera, documents, pasteboard images, share sheet. Pickers are
/// presented from the shell's view controller one at a time; results are
/// normalised off the main thread.
@MainActor
final class MediaPicker: NSObject {
    /// The controller to present from (the web view host).
    var presenter: () -> UIViewController? = { nil }

    private var activeDelegate: AnyObject?

    private func presentingController() throws -> UIViewController {
        guard activeDelegate == nil else { throw BridgeError.failed("Another picker is already open") }
        guard var controller = presenter() else { throw BridgeError.unavailable("No window to present from") }
        while let presented = controller.presentedViewController { controller = presented }
        return controller
    }

    // MARK: Photos

    func pickPhotos(limit: Int) async throws -> JSONValue {
        let host = try presentingController()
        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = max(1, min(limit, 50))
        configuration.filter = .images
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        let picked: UncheckedSendable<[PHPickerResult]> = await withCheckedContinuation { continuation in
            let delegate = PhotoDelegate { results in continuation.resume(returning: UncheckedSendable(results)) }
            activeDelegate = delegate
            picker.delegate = delegate
            host.present(picker, animated: true)
        }
        activeDelegate = nil
        var files: [JSONValue] = []
        for (index, result) in picked.value.enumerated() {
            let provider = result.itemProvider
            let name = (provider.suggestedName ?? "photo-\(index + 1)")
            guard let data = await Self.loadImageData(provider) else { continue }
            let file = try await Task.detached(priority: .userInitiated) {
                try MediaNormalizer.image(data, name: name)
            }.value
            files.append(file)
        }
        return ["files": .array(files)]
    }

    private static func loadImageData(_ provider: NSItemProvider) async -> Data? {
        let type = provider.registeredTypeIdentifiers.first { UTType($0)?.conforms(to: .image) == true }
            ?? UTType.image.identifier
        return await withCheckedContinuation { continuation in
            provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
                continuation.resume(returning: data)
            }
        }
    }

    private final class PhotoDelegate: NSObject, PHPickerViewControllerDelegate {
        private var completion: (([PHPickerResult]) -> Void)?
        init(completion: @escaping ([PHPickerResult]) -> Void) { self.completion = completion }
        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            picker.dismiss(animated: true)
            completion?(results)
            completion = nil
        }
    }

    // MARK: Camera

    func takePhoto() async throws -> JSONValue {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            throw BridgeError.unavailable("No camera available")
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .denied, .restricted:
            throw BridgeError(.denied, "Camera access is denied")
        case .notDetermined:
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                throw BridgeError(.denied, "Camera access is denied")
            }
        default:
            break
        }
        let host = try presentingController()
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        let captured: UncheckedSendable<UIImage?> = await withCheckedContinuation { continuation in
            let delegate = CameraDelegate { image in continuation.resume(returning: UncheckedSendable(image)) }
            activeDelegate = delegate
            picker.delegate = delegate
            host.present(picker, animated: true)
        }
        activeDelegate = nil
        // jpegData keeps the capture orientation as EXIF, which the
        // normaliser then applies.
        guard let image = captured.value, let data = image.jpegData(compressionQuality: 0.92) else { return ["files": []] }
        let file = try await Task.detached(priority: .userInitiated) {
            try MediaNormalizer.image(data, name: "photo.jpg")
        }.value
        return ["files": [file]]
    }

    private final class CameraDelegate: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private var completion: ((UIImage?) -> Void)?
        init(completion: @escaping (UIImage?) -> Void) { self.completion = completion }
        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            picker.dismiss(animated: true)
            completion?(info[.originalImage] as? UIImage)
            completion = nil
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            picker.dismiss(animated: true)
            completion?(nil)
            completion = nil
        }
    }

    // MARK: Documents

    func pickDocuments(maxTextChars: Int) async throws -> JSONValue {
        let host = try presentingController()
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        let urls: [URL] = await withCheckedContinuation { continuation in
            let delegate = DocumentDelegate { urls in continuation.resume(returning: urls) }
            activeDelegate = delegate
            picker.delegate = delegate
            host.present(picker, animated: true)
        }
        activeDelegate = nil
        let limit = max(0, maxTextChars)
        let files = try await Task.detached(priority: .userInitiated) { () -> [JSONValue] in
            defer { urls.forEach { try? FileManager.default.removeItem(at: $0) } }
            return try urls.map { url in
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                return try MediaNormalizer.document(url: url, maxTextChars: limit)
            }
        }.value
        return ["files": .array(files)]
    }

    private final class DocumentDelegate: NSObject, UIDocumentPickerDelegate {
        private var completion: (([URL]) -> Void)?
        init(completion: @escaping ([URL]) -> Void) { self.completion = completion }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            completion?(urls)
            completion = nil
        }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            completion?([])
            completion = nil
        }
    }

    // MARK: Pasteboard

    func clipboardImage() async throws -> JSONValue {
        let pasteboard = UIPasteboard.general
        guard pasteboard.hasImages else { return ["files": []] }
        var data: Data?
        for type in [UTType.png, .jpeg, .heic, .gif, .webP, .tiff] {
            if let raw = pasteboard.data(forPasteboardType: type.identifier) { data = raw; break }
        }
        if data == nil { data = pasteboard.image?.pngData() }
        guard let data else { return ["files": []] }
        let file = try await Task.detached(priority: .userInitiated) {
            try MediaNormalizer.image(data, name: "pasted-image")
        }.value
        return ["files": [file]]
    }

    // MARK: Share / save

    /// Presents the share sheet; resolves with whether the user completed an activity.
    func share(text: String?, url: URL?, files: [(name: String, data: Data)]) async throws -> Bool {
        let host = try presentingController()
        var items: [Any] = []
        if let text { items.append(text) }
        if let url { items.append(url) }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("share-\(UUID().uuidString)")
        if !files.isEmpty {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            for file in files {
                let safeName = file.name.replacingOccurrences(of: "/", with: "_")
                let fileURL = directory.appendingPathComponent(safeName.isEmpty ? "file" : safeName)
                try file.data.write(to: fileURL)
                items.append(fileURL)
            }
        }
        guard !items.isEmpty else { throw BridgeError.badParams("nothing to share") }
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        controller.popoverPresentationController?.sourceView = host.view
        activeDelegate = controller
        let completed: Bool = await withCheckedContinuation { continuation in
            controller.completionWithItemsHandler = { _, completed, _, _ in
                continuation.resume(returning: completed)
            }
            host.present(controller, animated: true)
        }
        activeDelegate = nil
        try? FileManager.default.removeItem(at: directory)
        return completed
    }
}
