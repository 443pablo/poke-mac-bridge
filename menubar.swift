import AppKit

class StatusBarApp: NSObject, NSApplicationDelegate {
    var statusBarItem: NSStatusItem!
    var timer: Timer?
    var animTimer: Timer?
    let statusFilePath = "/tmp/poke-mcp.status"
    var isBusy = false
    var opacity: CGFloat = 1.0
    var increasing = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusBarItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusBarItem.button?.title = "🌴"
        
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in self.updateStatus() }
        animTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in self.animate() }
        
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "Poke MCP Bridge", action: nil, keyEquivalent: ""))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        statusBarItem.menu = menu
    }

    @objc func updateStatus() {
        let fileManager = FileManager.default
        if !fileManager.fileExists(atPath: statusFilePath) {
            statusBarItem.button?.alphaValue = 0.2
            return
        }

        do {
            let status = try String(contentsOfFile: statusFilePath, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
            isBusy = (status == "busy")
            if !isBusy {
                statusBarItem.button?.alphaValue = 1.0
            }
        } catch {
            statusBarItem.button?.alphaValue = 0.2
        }
    }

    @objc func animate() {
        guard isBusy else { return }
        if increasing {
            opacity += 0.05
            if opacity >= 1.0 { increasing = false }
        } else {
            opacity -= 0.05
            if opacity <= 0.3 { increasing = true }
        }
        statusBarItem.button?.alphaValue = opacity
    }
}

let app = NSApplication.shared
let delegate = StatusBarApp()
app.delegate = delegate
app.run()
