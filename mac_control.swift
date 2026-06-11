import Foundation
import CoreGraphics

struct WindowInfo: Codable {
    let title: String
    let owner: String
    let pid: Int32
    let bounds: [String: CGFloat]
}

enum Command {
    case move(x: CGFloat, y: CGFloat)
    case click(x: CGFloat, y: CGFloat)
    case drag(x: CGFloat, y: CGFloat)
    case type(text: String)
    case shortcut(keys: [String])
    case listWindows
    case screenInfo
}

func parseArgs() -> Command? {
    let args = CommandLine.arguments
    guard args.count > 1 else { return nil }
    
    switch args[1] {
    case "move":
        guard args.count == 4, let x = Double(args[2]), let y = Double(args[3]) else { return nil }
        return .move(x: CGFloat(x), y: CGFloat(y))
    case "click":
        guard args.count == 4, let x = Double(args[2]), let y = Double(args[3]) else { return nil }
        return .click(x: CGFloat(x), y: CGFloat(y))
    case "drag":
        guard args.count == 4, let x = Double(args[2]), let y = Double(args[3]) else { return nil }
        return .drag(x: CGFloat(x), y: CGFloat(y))
    case "type":
        guard args.count == 3 else { return nil }
        return .type(text: args[2])
    case "shortcut":
        guard args.count > 2 else { return nil }
        return .shortcut(keys: Array(args.dropFirst(2)))
    case "list-windows":
        return .listWindows
    case "screen-info":
        return .screenInfo
    default:
        return nil
    }
}

let keyMapping: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53, "command": 55, "shift": 56, "caps": 57, "option": 58, "control": 59, "left": 123, "right": 124, "down": 125, "up": 126
]

func getModifierFlags(_ keys: [String]) -> CGEventFlags {
    var flags = CGEventFlags()
    for key in keys {
        switch key.lowercased() {
        case "command", "cmd": flags.insert(.maskCommand)
        case "option", "alt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        case "control", "ctrl": flags.insert(.maskControl)
        default: break
        }
    }
    return flags
}

func main() {
    guard let command = parseArgs() else {
        print("Usage: mac_control <command> [args]")
        exit(1)
    }
    
    switch command {
    case .move(let x, let y):
        let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)
        move?.post(tap: .cghidEventTap)
        
    case .click(let x, let y):
        let pos = CGPoint(x: x, y: y)
        let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pos, mouseButton: .left)
        let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pos, mouseButton: .left)
        down?.post(tap: .cghidEventTap)
        usleep(10000)
        up?.post(tap: .cghidEventTap)
        
    case .drag(let x, let y):
        let pos = CGPoint(x: x, y: y)
        let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: pos, mouseButton: .left)
        drag?.post(tap: .cghidEventTap)
        
    case .type(let text):
        let source = CGEventSource(stateID: .hidSystemState)
        for char in text.utf16 {
            let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
            down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [char])
            down?.post(tap: .cghidEventTap)
            
            let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
            up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [char])
            up?.post(tap: .cghidEventTap)
        }
        
    case .shortcut(let keys):
        let flags = getModifierFlags(keys)
        let modifiers = ["command", "cmd", "option", "alt", "shift", "control", "ctrl"]
        if let mainKeyStr = keys.first(where: { !modifiers.contains($0.lowercased()) }),
           let keyCode = keyMapping[mainKeyStr.lowercased()] {
            let source = CGEventSource(stateID: .hidSystemState)
            let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true)
            down?.flags = flags
            down?.post(tap: .cghidEventTap)
            
            let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
            up?.flags = flags
            up?.post(tap: .cghidEventTap)
        }
        
    case .listWindows:
        let options = CGWindowListOption(arrayLiteral: .excludeDesktopElements, .optionOnScreenOnly)
        let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
        
        let info = windowList.map { w -> WindowInfo in
            let boundsDict = w[kCGWindowBounds as String] as? [String: CGFloat] ?? [:]
            return WindowInfo(
                title: w[kCGWindowName as String] as? String ?? "",
                owner: w[kCGWindowOwnerName as String] as? String ?? "",
                pid: w[kCGWindowOwnerPID as String] as? Int32 ?? 0,
                bounds: [
                    "x": boundsDict["X"] ?? 0,
                    "y": boundsDict["Y"] ?? 0,
                    "width": boundsDict["Width"] ?? 0,
                    "height": boundsDict["Height"] ?? 0
                ]
            )
        }
        if let data = try? JSONEncoder().encode(info), let str = String(data: data, encoding: .utf8) {
            print(str)
        }
        
    case .screenInfo:
        let mainDisplay = CGMainDisplayID()
        let width = CGDisplayPixelsWide(mainDisplay)
        let height = CGDisplayPixelsHigh(mainDisplay)
        let info: [String: Int] = ["width": width, "height": height]
        if let data = try? JSONEncoder().encode(info), let str = String(data: data, encoding: .utf8) {
            print(str)
        }
    }
}

main()
