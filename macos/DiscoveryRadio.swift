import Cocoa
import WebKit

// Discovery Radio: one window on the web player (v2 Phase 2 step 6; it replaces
// the separate WJC3 Radio app, whose stream is now the player's WJC3 mode).
//
// Website data is persistent, so the household or admin login (a cookie of 30 or
// 180 days), edited stations and the library queue survive a restart.
// The start address can be changed with
//   defaults write com.ravijankar.discoveryradio StartURL http://discovery.home
// (defaults delete com.ravijankar.discoveryradio StartURL to go back).

let defaultStart = "https://discovery.ravijankar.com/"

// Mute (Dock menu): WKWebView has no public mute switch, so the page's audio
// elements are muted directly. This script, in every page load, remembers each
// element that plays (new Audio() ones are not in the DOM) and gives it the
// current setting, so a reconnect, the next track or the bulletin stay muted.
let muteScript = """
(() => {
  const els = new Set();
  window.__appMuted = window.__appMuted || false;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    els.add(this);
    this.muted = window.__appMuted;
    return play.apply(this, arguments);
  };
  window.__appSetMuted = (m) => {
    window.__appMuted = m;
    document.querySelectorAll('audio, video').forEach(e => els.add(e));
    els.forEach(e => { e.muted = m; });
  };
})();
"""

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var startURL: URL!
    var muted = false
    var muteMenuItem: NSMenuItem!
    var playState = "none"   // from the page's discoveryPlayback.state(), for the Dock menu

    func applicationDidFinishLaunching(_ notification: Notification) {
        let defaults = UserDefaults.standard
        startURL = URL(string: defaults.string(forKey: "StartURL") ?? defaultStart) ?? URL(string: defaultStart)!

        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore.default()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.userContentController.addUserScript(
            WKUserScript(source: muteScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        webView = WKWebView(frame: .zero, configuration: config)
        webView.allowsBackForwardNavigationGestures = true   // two-finger swipe = History > Back / Forward
        webView.navigationDelegate = self
        webView.uiDelegate = self

        // Reopen the mode (and library view) that was on screen at quit.
        var url = startURL!
        if let last = defaults.string(forKey: "LastURL"), let lastURL = URL(string: last), sameSite(lastURL) {
            url = lastURL
        }
        // Revalidate the page itself; the service worker and ?v= stamps keep the rest current.
        webView.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData))

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1400, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Discovery Radio"
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("DiscoveryRadioWindow")
        window.makeKeyAndOrderFront(nil)

        NSApp.mainMenu = buildMenu()

        // The Dock menu is built on the spot and can't wait for the page, so keep
        // the playback state fresh here.
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refreshPlayState() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let url = webView?.url, sameSite(url) {
            UserDefaults.standard.set(url.absoluteString, forKey: "LastURL")
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    // MARK: Play / Pause / Stop (Dock menu): the player's knob

    func refreshPlayState() {
        webView.evaluateJavaScript("window.discoveryPlayback ? window.discoveryPlayback.state() : 'none'") { [weak self] result, _ in
            self?.playState = (result as? String) ?? "none"
        }
    }

    @objc func togglePlay(_ sender: Any?) {
        webView.evaluateJavaScript("window.discoveryPlayback && window.discoveryPlayback.toggle()") { [weak self] _, _ in
            self?.refreshPlayState()
        }
    }

    // MARK: Mute / Unmute (Dock menu, View menu, Cmd-Shift-M)

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let title = ["live": "Stop", "playing": "Pause"][playState] ?? "Play"
        let play = NSMenuItem(title: title, action: #selector(togglePlay(_:)), keyEquivalent: "")
        play.target = self
        play.isEnabled = playState != "none"
        menu.addItem(play)
        let item = NSMenuItem(title: muted ? "Unmute" : "Mute", action: #selector(toggleMute(_:)), keyEquivalent: "")
        item.target = self
        menu.addItem(item)
        return menu
    }

    @objc func toggleMute(_ sender: Any?) {
        setMuted(!muted)
    }

    func setMuted(_ m: Bool) {
        muted = m
        webView.evaluateJavaScript("window.__appSetMuted && window.__appSetMuted(\(m))", completionHandler: nil)
        NSApp.dockTile.badgeLabel = m ? "MUTE" : nil
        muteMenuItem?.title = m ? "Unmute" : "Mute"
    }

    // A reload starts the page unmuted: carry the setting over.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if muted { setMuted(true) }
    }

    func sameSite(_ url: URL) -> Bool {
        return url.scheme == startURL.scheme && url.host == startURL.host && url.port == startURL.port
    }

    // MARK: menus

    func buildMenu() -> NSMenu {
        let menu = NSMenu()

        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "Hide Discovery Radio", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"))
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "Quit Discovery Radio", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        menu.addItem(submenu(appMenu, "Discovery Radio"))

        // Without an Edit menu, Cmd-C/V/A do nothing in the login and station editor fields.
        let edit = NSMenu(title: "Edit")
        edit.addItem(NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"))
        let redo = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(redo)
        edit.addItem(NSMenuItem.separator())
        edit.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        edit.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        edit.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        edit.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        menu.addItem(submenu(edit, "Edit"))

        let view = NSMenu(title: "View")
        for (i, mode) in [("Stations", "stations"), ("WJC3", "wjc3"), ("Library", "library")].enumerated() {
            let item = NSMenuItem(title: mode.0, action: #selector(showMode(_:)), keyEquivalent: "\(i + 1)")
            item.representedObject = mode.1
            item.target = self
            view.addItem(item)
        }
        view.addItem(NSMenuItem.separator())
        muteMenuItem = NSMenuItem(title: "Mute", action: #selector(toggleMute(_:)), keyEquivalent: "m")
        muteMenuItem.keyEquivalentModifierMask = [.command, .shift]
        muteMenuItem.target = self
        view.addItem(muteMenuItem)
        let reload = NSMenuItem(title: "Reload", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reload.target = self
        view.addItem(reload)
        let fullScreen = NSMenuItem(title: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        view.addItem(fullScreen)
        menu.addItem(submenu(view, "View"))

        // The player's pages (modes, library artists and albums) are history
        // entries in one document, so Back and Forward stay in the player.
        let history = NSMenu(title: "History")
        let back = NSMenuItem(title: "Back", action: #selector(goBack(_:)), keyEquivalent: "[")
        back.target = self
        history.addItem(back)
        let forward = NSMenuItem(title: "Forward", action: #selector(goForward(_:)), keyEquivalent: "]")
        forward.target = self
        history.addItem(forward)
        menu.addItem(submenu(history, "History"))

        let win = NSMenu(title: "Window")
        win.addItem(NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        win.addItem(NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        menu.addItem(submenu(win, "Window"))
        NSApp.windowsMenu = win

        return menu
    }

    func submenu(_ m: NSMenu, _ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        m.title = title
        item.submenu = m
        return item
    }

    // The player keeps its mode in the address (#stations, #wjc3, #library); playback carries on.
    @objc func showMode(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? String else { return }
        webView.evaluateJavaScript("location.hash = '#\(mode)'", completionHandler: nil)
    }

    @objc func goBack(_ sender: Any?) { webView.goBack() }
    @objc func goForward(_ sender: Any?) { webView.goForward() }

    // Back and Forward are greyed out when there's nowhere to go.
    @objc func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(goBack(_:)) { return webView.canGoBack }
        if item.action == #selector(goForward(_:)) { return webView.canGoForward }
        return true
    }

    @objc func reloadPage(_ sender: Any?) {
        webView.reload()
    }

    // MARK: links to other sites open in the default browser

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.navigationType == .linkActivated, let url = action.request.url, !sameSite(url) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
