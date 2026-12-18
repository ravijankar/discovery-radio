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

// MARK: - WJC3 mini player
// A small panel that stays on top on every desktop (Space) and over full-screen
// apps. It plays through the main window's page, so there is one audio engine:
// its buttons call window.discoveryPlayback (toggleWjc3, skip). It reads WJC3's
// now-playing from AzuraCast itself, so it shows what's on whether or not
// you're listening. Drag it anywhere; it remembers where. Right-click for its menu.

let amber = NSColor(srgbRed: 0.83, green: 0.51, blue: 0.04, alpha: 1)

final class MiniPanel: NSPanel {
    override var canBecomeKey: Bool { true }   // borderless panels can't otherwise
}

// Works on the first click, while another app is in front.
final class FirstClickButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class ProgressBar: NSView {
    var fraction: CGFloat = 0 { didSet { if fraction != oldValue { needsDisplay = true } } }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(white: 1, alpha: 0.12).setFill()
        bounds.fill()
        amber.setFill()
        NSRect(x: 0, y: 0, width: bounds.width * max(0, min(1, fraction)), height: bounds.height).fill()
    }
}

final class MiniPlayer: NSObject {
    let panel: MiniPanel
    private let art = NSImageView()
    private let status = NSTextField(labelWithString: "WJC3")
    private let title = NSTextField(labelWithString: "—")
    private let artist = NSTextField(labelWithString: "")
    private let playButton = FirstClickButton()
    private let skipButton = FirstClickButton()
    private let bar = ProgressBar()
    private let nowPlayingURL: URL
    private let rewrite: (String) -> String
    private var song = (elapsed: 0.0, duration: 0.0, at: Date())
    private var artURL: String?
    private var online: Bool?
    private var pollTimer: Timer?
    private var flashUntil = Date.distantPast
    private var lastStatus = "—"

    var onToggle: () -> Void = {}
    var onSkip: () -> Void = {}
    var onShowMain: () -> Void = {}
    var onHide: () -> Void = {}

    var isVisible: Bool { panel.isVisible }

    // rewrite: the page's homeUrl(), so a .home start address polls and loads art on the LAN.
    init(nowPlayingURL: URL, rewrite: @escaping (String) -> String) {
        self.nowPlayingURL = nowPlayingURL
        self.rewrite = rewrite
        let size = NSSize(width: 360, height: 84)
        panel = MiniPanel(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()

        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.title = "WJC3 Mini Player"

        let bg = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        bg.material = .hudWindow
        bg.blendingMode = .behindWindow
        bg.state = .active
        bg.wantsLayer = true
        bg.layer?.cornerRadius = 10
        bg.layer?.masksToBounds = true
        bg.layer?.borderWidth = 1
        bg.layer?.borderColor = NSColor(white: 1, alpha: 0.08).cgColor
        panel.contentView = bg

        art.frame = NSRect(x: 10, y: 10, width: 64, height: 64)
        art.imageScaling = .scaleProportionallyUpOrDown
        art.wantsLayer = true
        art.layer?.cornerRadius = 4
        art.layer?.masksToBounds = true
        art.layer?.backgroundColor = NSColor(white: 0, alpha: 0.35).cgColor
        art.contentTintColor = NSColor(white: 1, alpha: 0.3)
        art.toolTip = "Double-click to open Discovery Radio"
        let dbl = NSClickGestureRecognizer(target: self, action: #selector(showMain(_:)))
        dbl.numberOfClicksRequired = 2
        art.addGestureRecognizer(dbl)
        showPlaceholderArt()

        status.frame = NSRect(x: 84, y: 58, width: 190, height: 14)
        status.font = .monospacedSystemFont(ofSize: 9, weight: .medium)
        status.textColor = amber
        title.frame = NSRect(x: 84, y: 38, width: 190, height: 18)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .white
        artist.frame = NSRect(x: 84, y: 21, width: 190, height: 16)
        artist.font = .systemFont(ofSize: 11)
        artist.textColor = NSColor(white: 1, alpha: 0.6)
        for label in [status, title, artist] {
            label.lineBreakMode = .byTruncatingTail
            label.cell?.truncatesLastVisibleLine = true
        }

        for (button, frame, action) in [(playButton, NSRect(x: 280, y: 26, width: 34, height: 34), #selector(toggle(_:))),
                                        (skipButton, NSRect(x: 318, y: 28, width: 30, height: 30), #selector(skip(_:)))] {
            button.frame = frame
            button.isBordered = false
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
            button.contentTintColor = amber
            button.target = self
            button.action = action
        }
        playButton.image = symbol("play.fill", 20)
        skipButton.image = symbol("forward.end.fill", 15)
        skipButton.toolTip = "Skip this song (needs a login)"
        skipButton.isEnabled = false

        bar.frame = NSRect(x: 84, y: 10, width: 264, height: 2)

        [art, status, title, artist, playButton, skipButton, bar].forEach(bg.addSubview)

        let menu = NSMenu()
        let open = NSMenuItem(title: "Open Discovery Radio", action: #selector(showMain(_:)), keyEquivalent: "")
        open.target = self
        menu.addItem(open)
        let close = NSMenuItem(title: "Close Mini Player", action: #selector(close(_:)), keyEquivalent: "")
        close.target = self
        menu.addItem(close)
        bg.menu = menu

        // Top right of the screen the first time; after that wherever it was left.
        if let screen = NSScreen.main?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: screen.maxX - size.width - 20, y: screen.maxY - size.height - 20))
        }
        panel.setFrameAutosaveName("WJC3MiniPlayer")
    }

    private func symbol(_ name: String, _ size: CGFloat) -> NSImage? {
        NSImage(systemSymbolName: name, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: size, weight: .regular))
    }

    private func showPlaceholderArt() {
        artURL = nil
        art.image = symbol("music.note", 26)
    }

    func show() {
        panel.orderFrontRegardless()
        poll()
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in self?.poll() }
    }

    func hide() {
        panel.orderOut(nil)
        pollTimer?.invalidate()
        pollTimer = nil
    }

    @objc private func toggle(_ sender: Any?) { onToggle() }
    @objc private func skip(_ sender: Any?) { onSkip() }
    @objc private func showMain(_ sender: Any?) { onShowMain() }
    @objc private func close(_ sender: Any?) { onHide() }

    // From the page once a second: tuned to WJC3 (active) and receiving (locked).
    func update(active: Bool, locked: Bool) {
        playButton.image = symbol(active ? "stop.fill" : "play.fill", 20)
        playButton.toolTip = active ? "Stop WJC3" : "Play WJC3"
        skipButton.isEnabled = locked
        lastStatus = locked ? "RECEIVING" : active ? "ACQUIRING"
            : online == true ? "ON AIR" : online == false ? "OFF AIR" : "—"
        if Date() >= flashUntil { status.stringValue = "WJC3 · " + lastStatus }
        tick()
    }

    // A short message in the status line (SKIPPED, LOGIN NEEDED).
    func flash(_ text: String) {
        flashUntil = Date().addingTimeInterval(2.5)
        status.stringValue = "WJC3 · " + text
    }

    func pollSoon() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.poll() }
    }

    private func tick() {
        guard song.duration > 0 else { bar.fraction = 0; return }
        let t = min(song.duration, song.elapsed + Date().timeIntervalSince(song.at))
        bar.fraction = CGFloat(t / song.duration)
    }

    private func poll() {
        var req = URLRequest(url: nowPlayingURL)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 8
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            DispatchQueue.main.async { self?.render(json) }
        }.resume()
    }

    private func render(_ d: [String: Any]?) {
        guard let d = d else { online = nil; return }
        let isOnline = (d["is_online"] as? Bool) ?? true
        online = isOnline
        let np = d["now_playing"] as? [String: Any]
        let s = np?["song"] as? [String: Any]
        title.stringValue = isOnline ? ((s?["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "—") : "Station offline"
        artist.stringValue = isOnline ? (s?["artist"] as? String ?? "") : ""
        panel.title = "WJC3: " + title.stringValue
        song = (elapsed: (np?["elapsed"] as? NSNumber)?.doubleValue ?? 0,
                duration: isOnline ? ((np?["duration"] as? NSNumber)?.doubleValue ?? 0) : 0,
                at: Date())
        tick()
        let artString = isOnline ? (s?["art"] as? String).map(rewrite) : nil
        guard let a = artString, let url = URL(string: a) else { showPlaceholderArt(); return }
        guard a != artURL else { return }
        artURL = a
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            let image = data.flatMap(NSImage.init(data:))
            DispatchQueue.main.async {
                guard let self = self, self.artURL == a else { return }
                if let image = image { self.art.image = image } else { self.showPlaceholderArt() }
            }
        }.resume()
    }
}

class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    var mini: MiniPlayer!
    var miniMenuItem: NSMenuItem!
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
        window.isReleasedWhenClosed = false
        window.delegate = self

        // WJC3's AzuraCast; on a .home start address the LAN name, as the page's homeUrl() does.
        let home = startURL.host?.hasSuffix(".home") ?? false
        let publicPrefix = "https://radio.ravijankar.com/"
        let rewrite: (String) -> String = { s in
            home && s.hasPrefix(publicPrefix) ? "http://azuracast.home/" + s.dropFirst(publicPrefix.count) : s
        }
        mini = MiniPlayer(nowPlayingURL: URL(string: rewrite(publicPrefix + "api/nowplaying/jc3_radio"))!, rewrite: rewrite)
        mini.onToggle = { [weak self] in self?.toggleWjc3() }
        mini.onSkip = { [weak self] in self?.skipWjc3() }
        mini.onShowMain = { [weak self] in self?.showMain() }
        mini.onHide = { [weak self] in self?.setMini(false) }

        NSApp.mainMenu = buildMenu()

        // Reopen as it was at quit: the mini player, and the main window unless only the mini player was showing.
        let miniOnly = defaults.bool(forKey: "MiniPlayer") && defaults.bool(forKey: "MainHidden")
        if !miniOnly { window.makeKeyAndOrderFront(nil) }
        if defaults.bool(forKey: "MiniPlayer") { setMini(true) }

        // The Dock menu is built on the spot and can't wait for the page, so keep
        // the playback state fresh here.
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refreshPlayState() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let url = webView?.url, sameSite(url) {
            UserDefaults.standard.set(url.absoluteString, forKey: "LastURL")
        }
        UserDefaults.standard.set(mini.isVisible, forKey: "MiniPlayer")
        UserDefaults.standard.set(mini.isVisible && !window.isVisible, forKey: "MainHidden")
    }

    // Closing the main window quits, unless the mini player is up: then the window
    // only hides (the page, and so the audio, lives on) until the Dock icon or the
    // mini player brings it back.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === window, mini.isVisible else { return true }
        window.orderOut(nil)
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !window.isVisible { showMain() }
        return true
    }

    func showMain() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: WJC3 mini player (Window > Mini Player, Cmd-Shift-P; Dock menu)

    func setMini(_ on: Bool) {
        if on {
            mini.show()
            refreshPlayState()
        } else {
            mini.hide()
            if !window.isVisible { showMain() }   // never leave the app with no window
        }
        miniMenuItem?.state = on ? .on : .off
    }

    @objc func toggleMini(_ sender: Any?) { setMini(!mini.isVisible) }

    func toggleWjc3() {
        webView.evaluateJavaScript("window.discoveryPlayback && window.discoveryPlayback.toggleWjc3 && window.discoveryPlayback.toggleWjc3()") { [weak self] _, _ in
            self?.refreshPlayState()
        }
    }

    // A skip that needs a login opens the main window, where the login form is.
    func skipWjc3() {
        webView.callAsyncJavaScript("return window.discoveryPlayback && window.discoveryPlayback.skip ? await window.discoveryPlayback.skip() : 'failed'",
                                    arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self = self else { return }
            let r = (try? result.get()) as? String ?? "failed"
            switch r {
            case "ok": self.mini.flash("SKIPPED"); self.mini.pollSoon()
            case "login": self.mini.flash("LOGIN NEEDED"); self.showMain()
            default: self.mini.flash("SKIP FAILED")
            }
        }
    }

    // MARK: Play / Pause / Stop (Dock menu): the player's knob

    func refreshPlayState() {
        let js = """
        (() => { const p = window.discoveryPlayback; if (!p) return null;
          return JSON.stringify({ state: p.state(), wjc3: p.wjc3 ? p.wjc3() : null }); })()
        """
        webView.evaluateJavaScript(js) { [weak self] result, _ in
            guard let self = self else { return }
            let d = (result as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [String: Any]
            self.playState = d?["state"] as? String ?? "none"
            if self.mini.isVisible {
                let w = d?["wjc3"] as? [String: Any]
                self.mini.update(active: w?["active"] as? Bool ?? false, locked: w?["locked"] as? Bool ?? false)
            }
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
        menu.addItem(NSMenuItem.separator())
        let miniItem = NSMenuItem(title: mini.isVisible ? "Hide Mini Player" : "Show Mini Player", action: #selector(toggleMini(_:)), keyEquivalent: "")
        miniItem.target = self
        menu.addItem(miniItem)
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
        for (i, mode) in [("Stations", "stations"), ("WJC3", "wjc3"), ("Library", "library"), ("Shows", "shows")].enumerated() {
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
        win.addItem(NSMenuItem.separator())
        miniMenuItem = NSMenuItem(title: "Mini Player", action: #selector(toggleMini(_:)), keyEquivalent: "p")
        miniMenuItem.keyEquivalentModifierMask = [.command, .shift]
        miniMenuItem.target = self
        win.addItem(miniMenuItem)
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

    // The player keeps its mode in the address (#stations, #wjc3, #library, #shows); playback carries on.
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
