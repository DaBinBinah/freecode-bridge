// Local sponsor window for macOS. Only the plugin's loopback page can be
// loaded in the main frame. External links open in the default browser.
import AppKit
import WebKit

guard CommandLine.arguments.count == 2, let port = UInt16(CommandLine.arguments[1]), port != 0,
      let home = URL(string: "http://127.0.0.1:\(port)/") else { exit(1) }

// Cut out the part hidden behind a higher window without counting overlaps twice.
func subtract(_ cover: CGRect, from rect: CGRect) -> [CGRect] {
    let cut = rect.intersection(cover)
    if cut.isNull || cut.isEmpty { return [rect] }
    return [
        CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: cut.minY - rect.minY),
        CGRect(x: rect.minX, y: cut.maxY, width: rect.width, height: rect.maxY - cut.maxY),
        CGRect(x: rect.minX, y: cut.minY, width: cut.minX - rect.minX, height: cut.height),
        CGRect(x: cut.maxX, y: cut.minY, width: rect.maxX - cut.maxX, height: cut.height)
    ].filter { !$0.isEmpty }
}

final class Panel: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    let home: URL
    init(home: URL) { self.home = home; super.init() }

    var window: NSWindow!
    var view: WKWebView!
    var closing: Timer?
    var lastContact = ProcessInfo.processInfo.systemUptime
    // Say why the card cannot be seen, in one word. Other windows are never named.
    func hiddenReason() -> String {
        if window.isMiniaturized { return "minimized" }
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        if session?["CGSSessionScreenIsLocked"] as? Bool == true || session?[kCGSessionOnConsoleKey] as? Bool != true { return "locked" }
        return window.isOnActiveSpace ? "covered" : "space"
    }

    // Only the result leaves this process. Never capture pixels or send window metadata.
    func visible(_ values: [Double]) -> Bool {
        guard values.count == 6, values.allSatisfy({ $0.isFinite }),
              !NSApp.isHidden, window.isVisible, !window.isMiniaturized, window.isOnActiveSpace,
              window.occlusionState.contains(.visible), window.alphaValue == 1,
              let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey] as? Bool == true,
              session["CGSSessionScreenIsLocked"] as? Bool != true,
              let main = NSScreen.screens.first, let display = window.screen,
              let id = display.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
              CGDisplayIsAsleep(id) == 0 else { return false }

        let bounds = window.convertToScreen(view.convert(view.bounds, to: nil))
        let viewport = CGRect(x: bounds.minX, y: main.frame.maxY - bounds.maxY,
                              width: bounds.width, height: bounds.height)
        guard abs(values[0] - viewport.width) <= 1, abs(values[1] - viewport.height) <= 1,
              values[4] > 0, values[5] > 0 else { return false }
        let target = CGRect(x: viewport.minX + values[2], y: viewport.minY + values[3],
                            width: values[4], height: values[5])
        let clipped = target.intersection(viewport).intersection(CGDisplayBounds(id))
        guard !clipped.isEmpty,
              let stack = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                      kCGNullWindowID) as? [[String: Any]] else { return false }
        var pieces = [clipped]
        for row in stack {
            if row[kCGWindowNumber as String] as? Int == window.windowNumber {
                let area = pieces.reduce(CGFloat.zero) { $0 + $1.width * $1.height }
                return area >= target.width * target.height * 0.5
            }
            if row[kCGWindowAlpha as String] as? Double == 0 { continue }
            guard let dict = row[kCGWindowBounds as String] as? NSDictionary,
                  let cover = CGRect(dictionaryRepresentation: dict) else { return false }
            // macOS also lists the Dock's transparent, display-sized desktop surface.
            // Count the actual Dock (and all other apps' overlays) as obstructions.
            if cover == CGDisplayBounds(id),
               row[kCGWindowLayer as String] as? Int == Int(CGWindowLevelForKey(.dockWindow)),
               let pid = row[kCGWindowOwnerPID as String] as? pid_t,
               NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.dock" { continue }
            pieces = pieces.flatMap { subtract(cover, from: $0) }
            if pieces.isEmpty || pieces.count > 256 { return false }
        }
        return false
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, view.url == home,
              let values = message.body as? [Double] else { replyHandler(false, nil); return }
        lastContact = ProcessInfo.processInfo.systemUptime
        if visible(values) { replyHandler(true, nil) } else { replyHandler(hiddenReason(), nil) }
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "sponsorWindow")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "sponsorVisible")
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
        // Requests can start in one Space and finish in another. Keep the card with the user.
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.orderFrontRegardless()
        view.load(URLRequest(url: home))
        // A disconnected plugin cannot leave an orphan floating window. Back-to-back
        // requests keep the page in contact, so an active card is never cut off.
        Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            guard let self, ProcessInfo.processInfo.systemUptime - self.lastContact > 210 else { return }
            NSApp.terminate(nil)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if window.isKeyWindow { window.makeFirstResponder(webView) }
    }

    func windowWillClose(_ notification: Notification) { NSApp.terminate(nil) }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, view.url == home, let state = message.body as? String else { return }
        lastContact = ProcessInfo.processInfo.systemUptime
        if state == "active" {
            closing?.invalidate()
            // Restore and raise the card without taking keyboard focus.
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.orderFrontRegardless()
        } else if state == "done" || state == "clientOnly" {
            closing?.invalidate()
            closing = Timer.scheduledTimer(withTimeInterval: state == "clientOnly" ? 20 : 4, repeats: false) { _ in NSApp.terminate(nil) }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if let target = action.targetFrame, !target.isMainFrame || url == home {
            decisionHandler(.allow)
        } else {
            // Only an explicit main-frame click can launch Desktop. Never pass chat or project data.
            if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame, webView.url == home,
               url.absoluteString == "https://freecode.sh/download#open-desktop",
               let desktop = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "sh.freecode.desktop") {
                NSWorkspace.shared.openApplication(at: desktop, configuration: .init()) { _, error in
                    if error != nil { NSWorkspace.shared.open(url) }
                }
            } else if url.scheme == "https" && (action.navigationType == .linkActivated || action.targetFrame == nil) {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }
}

let app = NSApplication.shared
let panel = Panel(home: home)
app.setActivationPolicy(.accessory)
app.delegate = panel
app.run()
