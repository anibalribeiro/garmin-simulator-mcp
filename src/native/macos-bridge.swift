import Cocoa
import CoreGraphics
import ApplicationServices
import Foundation
import Vision

// Each command answers once with printJSON. One-shot use prints that answer; `serve` sends it back.
var response: Any = ["ok": false, "error": "The command gave no answer"]

func printJSON(_ object: Any) { response = object }

func jsonData(_ object: Any) -> Data {
    return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
        ?? Data("{\"ok\":false,\"error\":\"Failed to serialize JSON\"}".utf8)
}

/// Waits while the run loop runs. Without it, AppKit's view of other apps never updates.
func pause(_ seconds: Double) {
    let end = Date().addingTimeInterval(seconds)
    while end.timeIntervalSinceNow > 0 {
        if CFRunLoopRunInMode(.defaultMode, end.timeIntervalSinceNow, false) == .finished { usleep(5_000) }
    }
}

func isAlive(_ pid: pid_t) -> Bool { return kill(pid, 0) == 0 || errno == EPERM }

func getPermissions() -> [String: Bool] {
    let screenRecording = CGPreflightScreenCaptureAccess()
    let accessibility = AXIsProcessTrusted()
    return [
        "screenRecording": screenRecording,
        "accessibility": accessibility
    ]
}

func findSimulatorApp() -> NSRunningApplication? {
    // The list can still hold an app that just ended.
    let running = NSWorkspace.shared.runningApplications.filter { isAlive($0.processIdentifier) }
    // 1. By bundle identifier
    for app in running {
        if app.bundleIdentifier == "com.garmin.connectiq.simulator" {
            return app
        }
    }
    // 2. By localized name or path
    for app in running {
        if let name = app.localizedName, (name == "Connect IQ Device Simulator" || name == "simulator") {
            if let path = app.bundleURL?.path ?? app.executableURL?.path, path.contains("ConnectIQ") || path.contains("connectiq") {
                return app
            }
            if name == "Connect IQ Device Simulator" {
                return app
            }
        }
    }
    // 3. By window owner name in window list
    if let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in windowList {
            let owner = w[kCGWindowOwnerName as String] as? String ?? ""
            if owner == "Connect IQ Device Simulator" {
                if let pid = w[kCGWindowOwnerPID as String] as? pid_t {
                    if let app = NSRunningApplication(processIdentifier: pid) {
                        return app
                    }
                }
            }
        }
    }
    return nil
}

func findSimulatorWindow(pid: pid_t?) -> [String: Any]? {
    guard let windowList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }

    var fallback: [String: Any]? = nil
    for w in windowList {
        let layer = w[kCGWindowLayer as String] as? Int ?? -1
        guard layer == 0 else { continue }

        let ownerPid = w[kCGWindowOwnerPID as String] as? pid_t
        let ownerName = w[kCGWindowOwnerName as String] as? String ?? ""

        let pidMatches: Bool
        if let targetPid = pid {
            pidMatches = (ownerPid == targetPid)
        } else {
            pidMatches = (ownerName == "Connect IQ Device Simulator")
        }

        guard pidMatches else { continue }

        if let boundsDict = w[kCGWindowBounds as String] as? [String: Any],
           let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) {
            guard bounds.width > 100 && bounds.height > 100 else { continue }
            let name = w[kCGWindowName as String] as? String ?? ""
            if name.hasPrefix("CIQ Simulator") { return w }
            if fallback == nil { fallback = w }
        }
    }
    return fallback
}

func handleWindowInfo() {
    let permissions = getPermissions()
    guard let app = findSimulatorApp() else {
        printJSON([
            "running": false,
            "permissions": permissions,
            "error": "Connect IQ simulator is not running"
        ])
        return
    }
    
    let pid = app.processIdentifier
    var response: [String: Any] = [
        "running": true,
        "pid": pid,
        "permissions": permissions,
        "contentOffset": ["x": 0, "y": 28]
    ]
    
    if let win = findSimulatorWindow(pid: pid),
       let windowId = win[kCGWindowNumber as String] as? CGWindowID,
       let boundsDict = win[kCGWindowBounds as String] as? [String: Any],
       let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) {
        response["windowId"] = windowId
        // Without Screen Recording permission the window list has no names; Accessibility does.
        if let title = win[kCGWindowName as String] as? String, !title.isEmpty { response["title"] = title }
        else if let window = findWindow(AXUIElementCreateApplication(pid), title: "CIQ Simulator") { response["title"] = getAXTitle(element: window) }
        response["bounds"] = [
            "x": bounds.origin.x,
            "y": bounds.origin.y,
            "width": bounds.size.width,
            "height": bounds.size.height
        ]
    } else {
        response["error"] = "Connect IQ simulator window not found"
    }
    
    printJSON(response)
}

func activateApp(_ app: NSRunningApplication) -> Bool {
    if #available(macOS 14.0, *) {
        return app.activate()
    } else {
        return app.activate(options: [.activateIgnoringOtherApps])
    }
}

func handleActivate() {
    guard let app = findSimulatorApp() else {
        printJSON(["ok": false, "error": "Connect IQ simulator is not running"])
        return
    }
    let success = activateApp(app)
    printJSON(["ok": success])
}

/// The app that would get a click at this point.
func ownerAt(_ point: CGPoint) -> pid_t? {
    var element: AXUIElement?
    var pid: pid_t = 0
    if AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &element) == .success,
       let element = element, AXUIElementGetPid(element, &pid) == .success { return pid }
    // Some windows hide their contents from Accessibility: take the frontmost normal window there.
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for window in windows where window[kCGWindowLayer as String] as? Int == 0 {
        if let dict = window[kCGWindowBounds as String] as? [String: Any], let bounds = CGRect(dictionaryRepresentation: dict as CFDictionary),
           bounds.contains(point) { return window[kCGWindowOwnerPID as String] as? pid_t }
    }
    return nil
}

/// Brings the simulator forward and makes sure it, and nothing on top of it, will get the input:
/// the mouse at every given point, or the keyboard if there are none. Returns why not, if so.
func inputBlocked(at points: [CGPoint]) -> String? {
    guard AXIsProcessTrusted() else { return "Accessibility permission not granted; no input was sent." }
    guard let app = findSimulatorApp() else { return "Connect IQ simulator is not running; no input was sent." }
    let simulator = app.processIdentifier
    _ = activateApp(app)
    pause(0.06)
    var other: pid_t?
    let end = Date().addingTimeInterval(1)
    repeat {
        let owners = points.isEmpty ? [NSWorkspace.shared.frontmostApplication?.processIdentifier] : points.map(ownerAt)
        guard let wrong = owners.first(where: { $0 != simulator }) else { return nil }
        other = wrong
        pause(0.05)
    } while end.timeIntervalSinceNow > 0
    let name = other.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName } ?? "another app"
    return "The simulator is covered by \(name); no input was sent."
}

func handleClick(args: [String]) {
    var x: Double? = nil
    var y: Double? = nil
    var holdMs: Int = 80
    
    var idx = 0
    while idx < args.count {
        let arg = args[idx]
        if arg == "--x" && idx + 1 < args.count {
            x = Double(args[idx + 1])
            idx += 2
        } else if arg == "--y" && idx + 1 < args.count {
            y = Double(args[idx + 1])
            idx += 2
        } else if (arg == "--hold-ms" || arg == "--hold") && idx + 1 < args.count {
            holdMs = Int(args[idx + 1]) ?? 80
            idx += 2
        } else {
            idx += 1
        }
    }
    
    guard let targetX = x, let targetY = y else {
        printJSON(["ok": false, "error": "Missing --x or --y"])
        return
    }
    
    let pt = CGPoint(x: targetX, y: targetY)
    if let reason = inputBlocked(at: [pt]) { printJSON(["ok": false, "error": reason]); return }
    
    let moveEvent = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
    moveEvent?.post(tap: .cghidEventTap)
    
    let downEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
    downEvent?.post(tap: .cghidEventTap)
    
    usleep(useconds_t(max(1, holdMs) * 1000))
    
    let upEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    upEvent?.post(tap: .cghidEventTap)
    
    printJSON(["ok": true, "x": targetX, "y": targetY, "holdMs": holdMs])
}

func handleDrag(args: [String]) {
    var x1: Double? = nil
    var y1: Double? = nil
    var x2: Double? = nil
    var y2: Double? = nil
    var durationMs: Int = 150
    
    var idx = 0
    while idx < args.count {
        let arg = args[idx]
        if arg == "--x1" && idx + 1 < args.count {
            x1 = Double(args[idx + 1])
            idx += 2
        } else if arg == "--y1" && idx + 1 < args.count {
            y1 = Double(args[idx + 1])
            idx += 2
        } else if arg == "--x2" && idx + 1 < args.count {
            x2 = Double(args[idx + 1])
            idx += 2
        } else if arg == "--y2" && idx + 1 < args.count {
            y2 = Double(args[idx + 1])
            idx += 2
        } else if (arg == "--duration-ms" || arg == "--duration") && idx + 1 < args.count {
            durationMs = Int(args[idx + 1]) ?? 150
            idx += 2
        } else {
            idx += 1
        }
    }
    
    guard let startX = x1, let startY = y1, let endX = x2, let endY = y2 else {
        printJSON(["ok": false, "error": "Missing --x1, --y1, --x2, or --y2"])
        return
    }
    
    let startPt = CGPoint(x: startX, y: startY)
    let endPt = CGPoint(x: endX, y: endY)
    if let reason = inputBlocked(at: [startPt, endPt]) { printJSON(["ok": false, "error": reason]); return }
    
    let moveEvent = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: startPt, mouseButton: .left)
    moveEvent?.post(tap: .cghidEventTap)
    
    let downEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: startPt, mouseButton: .left)
    downEvent?.post(tap: .cghidEventTap)
    
    let steps = 12
    let stepDelay = useconds_t(max(1, (durationMs * 1000) / steps))
    for i in 1...steps {
        usleep(stepDelay)
        let t = Double(i) / Double(steps)
        let curX = startX + (endX - startX) * t
        let curY = startY + (endY - startY) * t
        let dragPt = CGPoint(x: curX, y: curY)
        let dragEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: dragPt, mouseButton: .left)
        dragEvent?.post(tap: .cghidEventTap)
    }
    
    let upEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left)
    upEvent?.post(tap: .cghidEventTap)
    
    printJSON(["ok": true])
}

func handleKey(args: [String]) {
    var code: UInt16? = nil
    var holdMs: Int = 80
    
    var idx = 0
    while idx < args.count {
        let arg = args[idx]
        if (arg == "--code" || arg == "-c") && idx + 1 < args.count {
            code = UInt16(args[idx + 1])
            idx += 2
        } else if (arg == "--hold-ms" || arg == "--hold") && idx + 1 < args.count {
            holdMs = Int(args[idx + 1]) ?? 80
            idx += 2
        } else {
            idx += 1
        }
    }
    
    guard let keyCode = code else {
        printJSON(["ok": false, "error": "Missing --code"])
        return
    }
    
    if let reason = inputBlocked(at: []) { printJSON(["ok": false, "error": reason]); return }
    let downEvent = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(keyCode), keyDown: true)
    downEvent?.post(tap: .cghidEventTap)
    
    usleep(useconds_t(max(1, holdMs) * 1000))
    
    let upEvent = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(keyCode), keyDown: false)
    upEvent?.post(tap: .cghidEventTap)
    
    printJSON(["ok": true, "keyCode": keyCode])
}

// Menu handling via AXUIElement
func getAXChildren(element: AXUIElement) -> [AXUIElement] {
    var childrenVal: AnyObject?
    if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenVal) == .success,
       let children = childrenVal as? [AXUIElement] {
        return children
    }
    return []
}

func getAXTitle(element: AXUIElement) -> String? {
    var titleVal: AnyObject?
    if AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &titleVal) == .success,
       let title = titleVal as? String, !title.isEmpty {
        return title
    }
    return nil
}

func getSubmenuChildren(element: AXUIElement) -> [AXUIElement] {
    var submenuVal: AnyObject?
    if AXUIElementCopyAttributeValue(element, "AXSubmenu" as CFString, &submenuVal) == .success,
       let submenu = submenuVal {
        let subElement = submenu as! AXUIElement
        let subChildren = getAXChildren(element: subElement)
        if !subChildren.isEmpty {
            return subChildren
        }
    }
    
    let children = getAXChildren(element: element)
    if children.count == 1 {
        var roleVal: AnyObject?
        AXUIElementCopyAttributeValue(children[0], kAXRoleAttribute as CFString, &roleVal)
        if (roleVal as? String) == "AXMenu" {
            return getAXChildren(element: children[0])
        }
    }
    return children
}

func handleMenu(args: [String]) {
    var pathSegments: [String] = []
    var idx = 0
    while idx < args.count {
        let arg = args[idx]
        if arg == "--path" {
            idx += 1
            while idx < args.count && !args[idx].hasPrefix("--") {
                let segment = args[idx]
                if segment.contains(">") {
                    let parts = segment.components(separatedBy: ">").map { $0.trimmingCharacters(in: .whitespaces) }
                    pathSegments.append(contentsOf: parts.filter { !$0.isEmpty })
                } else {
                    let trimmed = segment.trimmingCharacters(in: .whitespaces)
                    if !trimmed.isEmpty {
                        pathSegments.append(trimmed)
                    }
                }
                idx += 1
            }
        } else {
            idx += 1
        }
    }
    
    guard !pathSegments.isEmpty else {
        printJSON(["ok": false, "error": "Missing --path <items...>"])
        return
    }
    
    guard let app = findSimulatorApp() else {
        printJSON(["ok": false, "error": "Connect IQ simulator is not running"])
        return
    }
    
    if !AXIsProcessTrusted() {
        printJSON(["ok": false, "error": "Accessibility permission not granted"])
        return
    }
    
    let pid = app.processIdentifier
    let appRef = AXUIElementCreateApplication(pid)
    
    var menuBarVal: AnyObject?
    let menuBarErr = AXUIElementCopyAttributeValue(appRef, kAXMenuBarAttribute as CFString, &menuBarVal)
    guard menuBarErr == .success, let menuBar = menuBarVal else {
        printJSON(["ok": false, "error": "Failed to access simulator menu bar (AXError: \(menuBarErr.rawValue))"])
        return
    }
    
    var currentCandidates = getAXChildren(element: menuBar as! AXUIElement)
    var matchedElement: AXUIElement? = nil
    
    for (segIdx, segment) in pathSegments.enumerated() {
        let isLeaf = (segIdx == pathSegments.count - 1)
        var found: AXUIElement? = nil
        
        for candidate in currentCandidates {
            let title = getAXTitle(element: candidate) ?? ""
            if title.caseInsensitiveCompare(segment) == .orderedSame ||
               title.localizedCaseInsensitiveContains(segment) {
                found = candidate
                break
            }
            let subChildren = getAXChildren(element: candidate)
            for sub in subChildren {
                let subTitle = getAXTitle(element: sub) ?? ""
                if subTitle.caseInsensitiveCompare(segment) == .orderedSame ||
                   subTitle.localizedCaseInsensitiveContains(segment) {
                    found = candidate
                    break
                }
            }
            if found != nil { break }
        }
        
        guard let currentMatch = found else {
            printJSON([
                "ok": false,
                "error": "Menu item '\(segment)' not found in path '\(pathSegments.joined(separator: " > "))'"
            ])
            return
        }
        
        if isLeaf {
            matchedElement = currentMatch
        } else {
            currentCandidates = getSubmenuChildren(element: currentMatch)
        }
    }
    
    guard let targetElement = matchedElement else {
        printJSON(["ok": false, "error": "Could not resolve menu target"])
        return
    }
    
    let pressErr = AXUIElementPerformAction(targetElement, kAXPressAction as CFString)
    if pressErr == .success {
        printJSON(["ok": true, "path": pathSegments])
    } else {
        printJSON([
            "ok": false,
            "error": "Failed to perform press action on menu item '\(pathSegments.last ?? "")' (AXError: \(pressErr.rawValue))"
        ])
    }
}

func findWindow(_ appRef: AXUIElement, title: String) -> AXUIElement? {
    var windowsValue: AnyObject?
    guard AXUIElementCopyAttributeValue(appRef, kAXWindowsAttribute as CFString, &windowsValue) == .success,
          let windows = windowsValue as? [AXUIElement] else { return nil }
    for window in windows {
        guard let name = getAXTitle(element: window) else { continue }
        if name == title || name.hasPrefix(title) { return window }
    }
    return nil
}

func findButton(_ element: AXUIElement, title: String, depth: Int = 0) -> AXUIElement? {
    if depth > 10 { return nil }
    if getAXTitle(element: element) == title && (axAttribute(element, kAXRoleAttribute as String) as? String ?? "") == "AXButton" { return element }
    for child in getAXChildren(element: element) { if let found = findButton(child, title: title, depth: depth + 1) { return found } }
    return nil
}

func handleStorageClose() {
    guard let app = findSimulatorApp(), AXIsProcessTrusted() else { printJSON(["ok": false, "error": "Simulator or Accessibility unavailable"]); return }
    let appRef = AXUIElementCreateApplication(app.processIdentifier)
    guard let window = findWindow(appRef, title: "Modify Object Store") else { printJSON(["ok": true, "alreadyClosed": true]); return }
    guard let cancel = findButton(window, title: "Cancel") else { printJSON(["ok": false, "error": "Cancel button not found"]); return }
    let error = AXUIElementPerformAction(cancel, kAXPressAction as CFString)
    for _ in 0..<20 {
        usleep(100_000)
        if findWindow(appRef, title: "Modify Object Store") == nil { printJSON(["ok": true, "closed": true, "AXError": error.rawValue]); return }
    }
    printJSON(["ok": false, "error": "Storage editor remained open"])
}

func handleRaise() {
    guard let app = findSimulatorApp(), AXIsProcessTrusted() else { printJSON(["ok": false, "error": "Simulator or Accessibility unavailable"]); return }
    _ = activateApp(app)
    let appRef = AXUIElementCreateApplication(app.processIdentifier)
    guard let window = findWindow(appRef, title: "CIQ Simulator") ?? {
        var value: AnyObject?
        guard AXUIElementCopyAttributeValue(appRef, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        return windows.first
    }() else { printJSON(["ok": false, "error": "Window not found"]); return }
    let raised = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    let focused = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    if raised == .success {
        printJSON(["ok": true, "raise": raised.rawValue, "focus": focused.rawValue])
    } else {
        printJSON(["ok": false, "error": "AXRaise failed (AXError: \(raised.rawValue))",
                   "raise": raised.rawValue, "focus": focused.rawValue])
    }
}

// Main dispatcher
func axAttribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    if AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success { return value }
    return nil
}

func handleUITree(args: [String]) {
    guard let app = findSimulatorApp(), AXIsProcessTrusted() else {
        printJSON(["ok": false, "error": "Simulator or Accessibility permission unavailable"]); return
    }
    let maxDepth = min(14, max(1, Int(args.first ?? "7") ?? 7))
    var count = 0
    func visit(_ element: AXUIElement, _ route: [Int], _ depth: Int) -> [String: Any] {
        count += 1
        var node: [String: Any] = ["path": route]
        for key in ["AXRole", "AXTitle", "AXDescription", "AXIdentifier", "AXValue", "AXEnabled"] {
            if let value = axAttribute(element, key) {
                if let text = value as? String { node[key] = text }
                else if let number = value as? NSNumber { node[key] = number }
            }
        }
        var actions: CFArray?
        if AXUIElementCopyActionNames(element, &actions) == .success, let names = actions { node["actions"] = names }
        let children = getAXChildren(element: element)
        node["childCount"] = children.count
        if depth < maxDepth {
            var mapped: [[String: Any]] = []
            for (offset, child) in children.enumerated() {
                if count >= 5000 { node["truncated"] = true; break }
                mapped.append(visit(child, route + [offset], depth + 1))
            }
            node["children"] = mapped
        } else if !children.isEmpty { node["truncated"] = true }
        return node
    }
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    var childValue: AnyObject?
    let childError = AXUIElementCopyAttributeValue(appElement, kAXChildrenAttribute as CFString, &childValue)
    let windows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []).filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == app.processIdentifier }
    printJSON(["ok": childError == .success, "AXError": childError.rawValue, "pid": app.processIdentifier, "windows": windows, "tree": visit(appElement, [], 0)])
}

func handleUIAction(args: [String]) {
    guard args.count >= 2, let app = findSimulatorApp(), AXIsProcessTrusted() else {
        printJSON(["ok": false, "error": "Missing path/action or simulator access"]); return
    }
    let parts = args[0].split(separator: ".").compactMap { Int($0) }
    guard !parts.isEmpty, parts.count == args[0].split(separator: ".").count else {
        printJSON(["ok": false, "error": "Invalid element path"]); return
    }
    var element = AXUIElementCreateApplication(app.processIdentifier)
    for part in parts {
        let children = getAXChildren(element: element)
        guard part >= 0 && part < children.count else { printJSON(["ok": false, "error": "Stale element path"]); return }
        element = children[part]
    }
    let result: AXError
    if args[1] == "select" {
        result = AXUIElementSetAttributeValue(element, kAXSelectedAttribute as CFString, kCFBooleanTrue)
    } else if args[1] == "focus" {
        result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    } else if args[1] == "set" && args.count == 3 {
        result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, args[2] as CFString)
    } else if ["AXPress", "AXConfirm", "AXIncrement", "AXDecrement"].contains(args[1]) {
        result = AXUIElementPerformAction(element, args[1] as CFString)
    } else { printJSON(["ok": false, "error": "Unsupported action"]); return }
    printJSON(["ok": result == .success, "AXError": result.rawValue])
}

/// Runs one command and returns its answer.
func run(_ args: [String]) -> Any {
    response = ["ok": false, "error": "The command gave no answer"]
    dispatch(args)
    return response
}

/// One request and one response per line, each the base64 of UTF-8 JSON. Ends with its input.
func serve() -> Never {
    Thread.detachNewThread {
        while let line = readLine() {
            // On the main queue, with the main run loop running, so AppKit stays up to date.
            DispatchQueue.main.async {
                autoreleasepool {
                    guard let data = Data(base64Encoded: line),
                          let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                          let id = request["id"], let args = request["args"] as? [String] else { return }
                    let answer = jsonData(["id": id, "result": run(args)]).base64EncodedString() + "\n"
                    FileHandle.standardOutput.write(Data(answer.utf8))
                }
            }
        }
        // Queued behind the last command, so a held button is released first.
        DispatchQueue.main.async { exit(0) }
    }
    while true { pause(3600) }
}

func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.first == "serve" { serve() }
    print(String(decoding: jsonData(run(args)), as: UTF8.self))
    if let answer = response as? [String: Any], answer["unknownCommand"] != nil { exit(1) }
}

func dispatch(_ args: [String]) {
    guard let cmd = args.first else {
        printJSON(["ok": false, "unknownCommand": true, "error": "No command specified. Usage: macos-bridge <serve|window-info|activate|raise|click|drag|key|menu|ui-tree|ui-action|storage-close|terminate|ocr> [options]"])
        return
    }
    
    let subArgs = Array(args.dropFirst())
    switch cmd {
    case "window-info":
        handleWindowInfo()
    case "activate":
        handleActivate()
    case "click":
        handleClick(args: subArgs)
    case "drag":
        handleDrag(args: subArgs)
    case "key":
        handleKey(args: subArgs)
    case "menu":
        handleMenu(args: subArgs)
    case "ui-tree":
        handleUITree(args: subArgs)
    case "ui-action":
        handleUIAction(args: subArgs)
    case "storage-close":
        handleStorageClose()
    case "raise":
        handleRaise()
    case "terminate":
        if let app = findSimulatorApp() {
            let pid = app.processIdentifier
            _ = subArgs.contains("--force") ? app.forceTerminate() : app.terminate()
            // Ask the system, not NSRunningApplication, whose state lags behind.
            let started = Date()
            while isAlive(pid) && Date().timeIntervalSince(started) < 8 { pause(0.05) }
            let ended = !isAlive(pid)
            var answer: [String: Any] = ["ok": ended, "pid": pid, "terminated": ended, "waitedMs": Int(Date().timeIntervalSince(started) * 1000)]
            if !ended { answer["error"] = "The simulator did not close within 8 seconds. A dialog may be open; force ends it without saving." }
            printJSON(answer)
        } else { printJSON(["ok": true, "alreadyStopped": true]) }
    case "ocr":
        guard let file = subArgs.first else { printJSON(["ok": false, "error": "Missing image path"]); return }
        do {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["en-US"]
            request.usesLanguageCorrection = false
            try VNImageRequestHandler(url: URL(fileURLWithPath: file)).perform([request])
            let lines = (request.results ?? []).compactMap { observation -> [String: Any]? in
                guard let candidate = observation.topCandidates(1).first else { return nil }
                let b = observation.boundingBox
                return ["text": candidate.string, "confidence": candidate.confidence,
                        "bounds": ["x": b.origin.x, "y": b.origin.y, "width": b.width, "height": b.height]]
            }
            printJSON(["ok": true, "lines": lines])
        } catch { printJSON(["ok": false, "error": String(describing: error)]) }
    default:
        printJSON(["ok": false, "unknownCommand": true, "error": "Unknown command: \(cmd)"])
    }
}

main()
