import os
import UIKit
import WebKit

/// Full-screen WKWebView host. Owns web view configuration, page loading,
/// keyboard reporting, appearance, and event dispatch into the page.
@MainActor
final class ShellViewController: UIViewController, EventDispatchTarget {
    private let shell: Shell
    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "web")
    private(set) var webView: WKWebView!
    private let schemeHandler: BundleSchemeHandler
    private let scrollPin = PinnedScrollDelegate()
    private var statusBarStyle: UIStatusBarStyle = .lightContent
    private(set) var keyboard: JSONValue = ["visible": false, "height": 0]

    init(shell: Shell) {
        self.shell = shell
        schemeHandler = BundleSchemeHandler(root: shell.updater.boot.root)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var preferredStatusBarStyle: UIStatusBarStyle { statusBarStyle }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    override func loadView() {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(schemeHandler, forURLScheme: BundleSchemeHandler.scheme)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.dataDetectorTypes = []
        configuration.suppressesIncrementalRendering = false
        configuration.ignoresViewportScaleLimits = false
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        let controller = configuration.userContentController
        controller.addScriptMessageHandler(BridgeMessageProxy(shell.bridge), contentWorld: .page, name: "exo")
        controller.add(ErrorMessageProxy(shell), contentWorld: .page, name: "exoError")
        controller.addUserScript(WKUserScript(source: Self.errorHookScript, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: .page))

        let webView = WKWebView(frame: UIScreen.main.bounds, configuration: configuration)
        let background = shell.appearance.backgroundColor
        // Non-opaque + theme colours: the first frame is the theme colour,
        // never white, before the page paints.
        webView.isOpaque = false
        webView.backgroundColor = background
        webView.underPageBackgroundColor = background
        webView.scrollView.backgroundColor = background
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.automaticallyAdjustsScrollIndicatorInsets = false
        webView.scrollView.minimumZoomScale = 1
        webView.scrollView.maximumZoomScale = 1
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.keyboardDismissMode = .none
        webView.scrollView.delegate = scrollPin
        webView.allowsLinkPreview = false
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = true
        webView.navigationDelegate = self
        webView.uiDelegate = self
        WebViewTweaks.removeInputAccessoryBar(from: webView)
        WebViewTweaks.detachKeyboardObservers(from: webView)
        self.webView = webView

        let root = UIView(frame: UIScreen.main.bounds)
        root.backgroundColor = background
        webView.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: root.topAnchor),
            webView.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
        ])
        view = root
        statusBarStyle = shell.appearance.statusBarStyle
        overrideUserInterfaceStyle = shell.appearance.interfaceStyle
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(keyboardWillChangeFrame(_:)),
                           name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        center.addObserver(self, selector: #selector(keyboardWillHide(_:)),
                           name: UIResponder.keyboardWillHideNotification, object: nil)
        shell.events.attach(self)
        loadBundle()
    }

    // MARK: Loading

    /// (Re)loads the page from the updater's current boot bundle.
    func loadBundle() {
        shell.pageWillLoad()
        let boot = shell.updater.boot
        schemeHandler.root = boot.root
        log.info("loading \(boot.version, privacy: .public) (\(boot.source.rawValue, privacy: .public))")
        let url = URL(string: "\(BundleSchemeHandler.scheme)://\(BundleSchemeHandler.host)/\(boot.entry)")!
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    // MARK: EventDispatchTarget

    func dispatchEvents(_ events: [Any], completion: @escaping @MainActor () -> Void) {
        webView.callAsyncJavaScript(
            "window.__exoNative.dispatch(events)",
            arguments: ["events": events],
            in: nil,
            in: .page
        ) { [log] result in
            if case .failure(let error) = result {
                log.error("dispatch failed: \(error.localizedDescription, privacy: .public)")
            }
            completion()
        }
    }

    // MARK: Appearance

    func applyAppearance(_ appearance: Appearance) {
        let color = appearance.backgroundColor
        view.backgroundColor = color
        view.window?.backgroundColor = color
        webView.backgroundColor = color
        webView.underPageBackgroundColor = color
        webView.scrollView.backgroundColor = color
        statusBarStyle = appearance.statusBarStyle
        overrideUserInterfaceStyle = appearance.interfaceStyle
        setNeedsStatusBarAppearanceUpdate()
    }

    func dismissKeyboard() {
        webView.evaluateJavaScript("document.activeElement && document.activeElement.blur && document.activeElement.blur()")
        view.endEditing(true)
    }

    var safeAreaJSON: JSONValue {
        let insets = view.safeAreaInsets
        return ["top": .double(insets.top), "bottom": .double(insets.bottom),
                "left": .double(insets.left), "right": .double(insets.right)]
    }

    // MARK: Keyboard

    @objc private func keyboardWillChangeFrame(_ notification: Notification) {
        guard let info = notification.userInfo,
              let endFrame = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
        let frame = view.convert(endFrame, from: view.window?.screen.coordinateSpace ?? UIScreen.main.coordinateSpace)
        let overlap = max(0, webView.frame.maxY - max(frame.minY, webView.frame.minY))
        let height = frame.width > 0 && frame.minY < webView.frame.maxY ? overlap : 0
        report(height: height, info: info)
    }

    @objc private func keyboardWillHide(_ notification: Notification) {
        report(height: 0, info: notification.userInfo ?? [:])
    }

    private func report(height: CGFloat, info: [AnyHashable: Any]) {
        let duration = info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0.25
        let curve = info[UIResponder.keyboardAnimationCurveUserInfoKey] as? Int ?? 7
        let next: JSONValue = ["visible": .bool(height > 0), "height": .double(Double(height.rounded()))]
        // willChangeFrame and willHide both fire on dismissal; report once.
        guard next != keyboard else { return }
        keyboard = next
        var event = next.objectValue ?? [:]
        event["duration"] = .double(duration)
        event["curve"] = .string(Self.cssCurve(curve))
        shell.events.emit("keyboard", event)
    }

    /// UIKit animation curve → CSS timing function. 7 is the private
    /// keyboard curve; this cubic is the standard close approximation.
    private static func cssCurve(_ curve: Int) -> String {
        switch curve {
        case 0: "cubic-bezier(0.42, 0, 0.58, 1)"
        case 1: "cubic-bezier(0.42, 0, 1, 1)"
        case 2: "cubic-bezier(0, 0, 0.58, 1)"
        case 3: "linear"
        default: "cubic-bezier(0.38, 0.7, 0.125, 1)"
        }
    }

    /// Reports uncaught errors / unhandled rejections (`js_error` reports).
    private static let errorHookScript = """
    (() => {
      const post = (message, data) => {
        try { window.webkit.messageHandlers.exoError.postMessage({ message: String(message), data }); } catch (_) {}
      };
      window.addEventListener('error', (e) => post(e.message || 'error', {
        source: e.filename, line: e.lineno, column: e.colno, stack: e.error && e.error.stack ? String(e.error.stack) : undefined
      }));
      window.addEventListener('unhandledrejection', (e) => {
        const r = e.reason;
        post('Unhandled rejection: ' + (r && r.message ? r.message : String(r)), { stack: r && r.stack ? String(r.stack) : undefined });
      });
    })();
    """
}

// MARK: - Navigation / UI delegate

extension ShellViewController: WKNavigationDelegate, WKUIDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.scheme == BundleSchemeHandler.scheme || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" {
            return .allow
        }
        // Subframes (embeds) may load the web; top-level navigations leave the app.
        if action.targetFrame?.isMainFrame == false, ["http", "https"].contains(url.scheme ?? "") {
            return .allow
        }
        await UIApplication.shared.open(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme != BundleSchemeHandler.scheme {
            UIApplication.shared.open(url)
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        log.error("web content process terminated")
        shell.updater.webContentProcessCrashed()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log.error("provisional navigation failed: \(error.localizedDescription, privacy: .public)")
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume() })
            topController.present(alert, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await withCheckedContinuation { continuation in
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume(returning: true) })
            topController.present(alert, animated: true)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await withCheckedContinuation { continuation in
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
                continuation.resume(returning: alert?.textFields?.first?.text ?? "")
            })
            topController.present(alert, animated: true)
        }
    }

    var topController: UIViewController {
        var controller: UIViewController = self
        while let presented = controller.presentedViewController { controller = presented }
        return controller
    }
}

/// Breaks the WKUserContentController → handler retain cycle.
private final class ErrorMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var shell: Shell?
    init(_ shell: Shell) { self.shell = shell }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = JSONValue(foundation: message.body)
        MainActor.assumeIsolated {
            shell?.updater.reporter.jsError(message: body["message"]?.stringValue ?? "error", data: body["data"])
        }
    }
}
