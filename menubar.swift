import AppKit

class StatusBarApp: NSObject, NSApplicationDelegate {
    var statusBarItem: NSStatusItem!
    var statusMenuItem: NSMenuItem!
    var timer: Timer?
    var animTimer: Timer?
    let statusFilePath = "/tmp/poke-mcp.status"
    var isBusy = false
    var opacity: CGFloat = 1.0
    var increasing = false
    private let homeDirectory = FileManager.default.homeDirectoryForCurrentUser.path
    private var projectDirectory: String {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().path
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusBarItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusBarItem.button?.title = "🌴"
        
        let menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "Status: Idle", action: nil, keyEquivalent: "")
        menu.addItem(statusMenuItem)
        menu.addItem(NSMenuItem.separator())
        
        menu.addItem(NSMenuItem(title: "Restart Bridge", action: #selector(restartBridge), keyEquivalent: "r"))
        menu.addItem(NSMenuItem(title: "Open Project Folder", action: #selector(openProjectFolder), keyEquivalent: "o"))
        menu.addItem(NSMenuItem(title: "Tail Logs", action: #selector(tailLogs), keyEquivalent: "t"))
        menu.addItem(NSMenuItem(title: "Copy SSE URL", action: #selector(copySSEURL), keyEquivalent: "c"))
        
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        statusBarItem.menu = menu

        let t = Timer(timeInterval: 0.1, repeats: true) { _ in self.updateStatus() }
        RunLoop.main.add(t, forMode: .common)
        timer = t

        let at = Timer(timeInterval: 0.05, repeats: true) { _ in self.animate() }
        RunLoop.main.add(at, forMode: .common)
        animTimer = at
    }

    @objc func updateStatus() {
        let fileManager = FileManager.default
        if !fileManager.fileExists(atPath: statusFilePath) {
            statusBarItem.button?.alphaValue = 0.2
            statusMenuItem.title = "Status: Disconnected"
            return
        }

        do {
            let content = try String(contentsOfFile: statusFilePath, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
            if content.hasPrefix("busy:") {
                isBusy = true
                let tools = content.replacingOccurrences(of: "busy:", with: "")
                statusMenuItem.title = "Status: Busy (\\(tools))"
            } else if content == "busy" {
                isBusy = true
                statusMenuItem.title = "Status: Busy"
            } else {
                isBusy = false
                statusBarItem.button?.alphaValue = 1.0
                statusMenuItem.title = "Status: Idle"
            }
        } catch {
            statusBarItem.button?.alphaValue = 0.2
            statusMenuItem.title = "Status: Error"
        }
    }

    @objc func restartBridge() {
        shell("launchctl kickstart -k gui/\\(getuid())/com.poke.macbridge")
    }

    @objc func openProjectFolder() {
        shell("open \\\(projectDirectory)")
    }

    @objc func tailLogs() {
        let logPath = URL(fileURLWithPath: projectDirectory).appendingPathComponent("err.log").path
        let escapedLogPath = logPath.replacingOccurrences(of: "\\\\", with: "\\\\\\\\").replacingOccurrences(of: "\\\"", with: "\\\\\\\"")
        shell("osascript -e 'tell application \\\"Terminal\\\" to do script \\\"tail -f \\\(escapedLogPath)\\\"'")
    }

    @discardableResult
    func shell(_ command: String) -> Int32 {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/zsh")
        task.arguments = ["-c", command]
        try? task.run()
        task.waitUntilExit()
        return task.terminationStatus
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
