import ObjectiveC
import UIKit
import WebKit

/// WebKit behaviours the shell must neutralise (docs/BRIDGE.md "Loading").
@MainActor
enum WebViewTweaks {
    /// Removes the prev/next/done form accessory bar by swapping WebKit's
    /// content view to a runtime subclass whose accessory view is nil.
    static func removeInputAccessoryBar(from webView: WKWebView) {
        guard let contentView = webView.scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }), let originalClass = object_getClass(contentView) else { return }
        let name = NSStringFromClass(originalClass) + "_ExoNoAccessory"
        if NSStringFromClass(originalClass).hasSuffix("_ExoNoAccessory") { return }
        var subclass: AnyClass? = NSClassFromString(name)
        if subclass == nil, let created = objc_allocateClassPair(originalClass, name, 0) {
            let nilView: @convention(block) (AnyObject) -> AnyObject? = { _ in nil }
            for selector in [#selector(getter: UIResponder.inputAccessoryView),
                             #selector(getter: UIResponder.inputAccessoryViewController)] {
                if let method = class_getInstanceMethod(UIResponder.self, selector) {
                    class_addMethod(created, selector, imp_implementationWithBlock(nilView), method_getTypeEncoding(method))
                }
            }
            objc_registerClassPair(created)
            subclass = created
        }
        if let subclass { object_setClass(contentView, subclass) }
    }

    /// WKWebView observes keyboard notifications to shrink its visible rect
    /// and scroll the focused input into view. The page lays itself out from
    /// `keyboard` events instead, so WebKit must not react at all.
    static func detachKeyboardObservers(from webView: WKWebView) {
        let center = NotificationCenter.default
        for name in [
            UIResponder.keyboardWillChangeFrameNotification,
            UIResponder.keyboardDidChangeFrameNotification,
            UIResponder.keyboardWillShowNotification,
            UIResponder.keyboardDidShowNotification,
            UIResponder.keyboardWillHideNotification,
            UIResponder.keyboardDidHideNotification,
        ] {
            center.removeObserver(webView, name: name, object: nil)
        }
    }
}

/// Keeps the (non-scrollable) root scroll view pinned at the origin: a
/// backstop for any WebKit path that still tries to reveal the focused
/// element by scrolling the page. (Zoom is left to WebKit's own delegate;
/// pinch is disabled and the page's viewport forbids scaling.)
final class PinnedScrollDelegate: NSObject, UIScrollViewDelegate {
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
    }
}
