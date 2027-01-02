import Foundation
import UniformTypeIdentifiers
import WebKit

/// Serves `exo://app/<path>` from the active bundle directory. A stable
/// custom origin means bundle swaps never change the page's origin.
@MainActor
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "exo"
    static let host = "app"

    /// Directory of the bundle currently being served.
    var root: URL

    private var active = Set<ObjectIdentifier>()
    private let ioQueue = DispatchQueue(label: "dev.yeyito.exocortex.scheme", qos: .userInitiated, attributes: .concurrent)

    init(root: URL) {
        self.root = root
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        active.insert(id)
        guard let url = task.request.url, url.host == Self.host else {
            finish(task, id: id, status: 404, mime: "text/plain", data: Data("Not found".utf8), url: task.request.url)
            return
        }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let relative = String(path.dropFirst())
        let root = self.root
        guard BundlePath.isSafe(relative) else {
            finish(task, id: id, status: 404, mime: "text/plain", data: Data("Not found".utf8), url: url)
            return
        }
        let file = root.appendingPathComponent(relative)
        // Only passed through the queue: every use is back on the main actor.
        nonisolated(unsafe) let task = task
        ioQueue.async {
            let data = try? Data(contentsOf: file, options: .mappedIfSafe)
            let mime = Self.mimeType(for: file.pathExtension)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if let data {
                        self.finish(task, id: id, status: 200, mime: mime, data: data, url: url)
                    } else {
                        self.finish(task, id: id, status: 404, mime: "text/plain", data: Data("Not found: \(relative)".utf8), url: url)
                    }
                }
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        active.remove(ObjectIdentifier(task))
    }

    private func finish(_ task: any WKURLSchemeTask, id: ObjectIdentifier, status: Int, mime: String, data: Data, url: URL?) {
        // Calling into a stopped task raises an Objective-C exception.
        guard active.remove(id) != nil else { return }
        let headers = [
            "Content-Type": mime,
            "Content-Length": String(data.count),
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
        ]
        let response = HTTPURLResponse(url: url ?? URL(string: "exo://app/")!, statusCode: status,
                                       httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    nonisolated static func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "map": return "application/json; charset=utf-8"
        case "webmanifest": return "application/manifest+json"
        case "svg": return "image/svg+xml"
        case "wasm": return "application/wasm"
        case "txt": return "text/plain; charset=utf-8"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        default:
            return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}
