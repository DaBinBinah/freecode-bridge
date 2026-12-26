// Local sponsor window for macOS. Only the plugin's loopback page can be
// loaded in the main frame. External links open in the default browser.
import AppKit
import WebKit

guard CommandLine.arguments.count == 2, let port = UInt16(CommandLine.arguments[1]), port != 0,
      let home = URL(string: "http://127.0.0.1:\(port)/") else { exit(1) }

final class Panel: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, WKScriptMessageHandler {
    let home: URL
    init(home: URL) { self.home = home; super.init() }

    var window: NSWindow!
    var view: WKWebView!
    var closing: Timer?
    func showWindow() {
        closing?.invalidate()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(view)
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "sponsorWindow")
        view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let frame = NSRect(x: screen.maxX - 472, y: screen.midY - min(380, screen.height / 2 - 24),
                           width: 448, height: min(760, screen.height - 48))
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable, .miniaturizable],
                          backing: .buffered, defer: false)
        window.title = "Freecode Bridge"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = view
        window.level = .floating
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        showWindow()
        view.load(URLRequest(url: home))
        // A disconnected plugin cannot leave an orphan floating window.
        Timer.scheduledTimer(withTimeInterval: 120, repeats: false) { _ in NSApp.terminate(nil) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if window.isKeyWindow { window.makeFirstResponder(webView) }
    }

    func windowWillClose(_ notification: Notification) { NSApp.terminate(nil) }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, view.url == home, let state = message.body as? String else { return }
        if state == "active" {
            closing?.invalidate()
        } else if state == "done" {
            closing?.invalidate()
            closing = Timer.scheduledTimer(withTimeInterval: 4, repeats: false) { _ in NSApp.terminate(nil) }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if let target = action.targetFrame, !target.isMainFrame || url == home {
            decisionHandler(.allow)
        } else {
            if url.scheme == "https" && (action.navigationType == .linkActivated || action.targetFrame == nil) {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }
}

let app = NSApplication.shared
let panel = Panel(home: home)
app.setActivationPolicy(.regular)
app.delegate = panel
app.run()
