// river-ax — Native macOS Accessibility & background input helper for RIVER CUA.
// Build: swiftc -O -sdk /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk -o build/river-ax river-ax.swift
import Cocoa
import ApplicationServices
import ScreenCaptureKit
import Vision
import CoreMedia

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ wid: UnsafeMutablePointer<CGWindowID>) -> AXError

setvbuf(stdout, nil, _IOLBF, 0)
_ = NSApplication.shared
// Per-call AX IPC timeout (2s) so hung target apps fail fast instead of stalling macOS default timeouts.
_ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2.0)
var snaps: [Int32: [AXUIElement]] = [:]
// Each Accessibility tree read gets an incrementing generation (gen); keep the last 8 snapshots per app.
var snapGen: [Int32: Int] = [:]
var snapHist: [Int32: [(Int, [AXUIElement])]] = [:]
func keepSnap(_ pid: Int32, _ els: [AXUIElement]) -> Int {
  let g = (snapGen[pid] ?? 0) + 1
  snapGen[pid] = g; snaps[pid] = els
  var h = snapHist[pid] ?? []
  h.append((g, els)); if h.count > 24 { h.removeFirst(h.count - 24) }
  snapHist[pid] = h
  return g
}
func snapFor(_ pid: Int32, _ req: [String: Any]) -> [AXUIElement]? {
  if let g = (req["gen"] as? NSNumber)?.intValue { return snapHist[pid]?.first(where: { $0.0 == g })?.1 }
  return snaps[pid]
}

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func text(_ e: AXUIElement, _ name: String) -> String? {
  guard let v = attr(e, name) else { return nil }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}
func bool(_ e: AXUIElement, _ name: String) -> Bool? { (attr(e, name) as? NSNumber)?.boolValue }
func frame(_ e: AXUIElement) -> [String: Double]? {
  guard let p = attr(e, kAXPositionAttribute), let s = attr(e, kAXSizeAttribute),
        CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero, sz = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &pt); AXValueGetValue(s as! AXValue, .cgSize, &sz)
  return ["x": Double(pt.x), "y": Double(pt.y), "w": Double(sz.width), "h": Double(sz.height)]
}
func appEl(_ pid: Int32) -> AXUIElement {
  let a = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(a, 1.5)
  return a
}
func windows(_ pid: Int32) -> [AXUIElement] { (attr(appEl(pid), kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
func windowId(_ w: AXUIElement) -> Int { var id: CGWindowID = 0; return _AXUIElementGetWindow(w, &id) == .success ? Int(id) : 0 }
func findWindow(_ pid: Int32, _ wid: Int?, _ title: String?) -> AXUIElement? {
  let ws = windows(pid)
  if let wid = wid, wid > 0, let w = ws.first(where: { windowId($0) == wid }) { return w }
  if let t = title?.lowercased(), !t.isEmpty,
     let w = ws.first(where: { (text($0, kAXTitleAttribute) ?? "").lowercased().contains(t) }) { return w }
  return ws.first(where: { bool($0, kAXMinimizedAttribute) != true }) ?? ws.first
}
@_silgen_name("_AXUIElementCreateWithRemoteToken") func _AXUIElementCreateWithRemoteToken(_ data: CFData) -> Unmanaged<AXUIElement>?
var bruteCache: [Int32: (Date, [AXUIElement])] = [:]
func windowsAnySpace(_ pid: Int32) -> [AXUIElement] {
  if let c = bruteCache[pid], Date().timeIntervalSince(c.0) < 30, !c.1.isEmpty { return c.1 }
  var out: [AXUIElement] = []
  var token = Data(count: 20)
  var p = pid, z: Int32 = 0, magic: Int32 = 0x636f636f
  token.replaceSubrange(0..<4, with: Data(bytes: &p, count: 4))
  token.replaceSubrange(4..<8, with: Data(bytes: &z, count: 4))
  token.replaceSubrange(8..<12, with: Data(bytes: &magic, count: 4))
  for n in 0..<1000 {
    var id = UInt64(n)
    token.replaceSubrange(12..<20, with: Data(bytes: &id, count: 8))
    guard let el = _AXUIElementCreateWithRemoteToken(token as CFData)?.takeRetainedValue() else { continue }
    if let sr = text(el, kAXSubroleAttribute), sr == kAXStandardWindowSubrole as String || sr == kAXDialogSubrole as String { out.append(el) }
  }
  bruteCache[pid] = (Date(), out)
  return out
}
func findWindowAny(_ pid: Int32, _ wid: Int?, _ title: String?) -> AXUIElement? {
  if let wid = wid, wid > 0 {
    if let w = windows(pid).first(where: { windowId($0) == wid }) { return w }
    if let w = windowsAnySpace(pid).first(where: { windowId($0) == wid }) { return w }
    bruteCache[pid] = nil
    return windowsAnySpace(pid).first(where: { windowId($0) == wid })
  }
  if let w = findWindow(pid, nil, title) { return w }
  let ws = windowsAnySpace(pid)
  if let t = title?.lowercased(), !t.isEmpty, let w = ws.first(where: { (text($0, kAXTitleAttribute) ?? "").lowercased().contains(t) }) { return w }
  return ws.first(where: { bool($0, kAXMinimizedAttribute) != true }) ?? ws.first
}

// Electron apps may deny reading back AXManualAccessibility; cache enabled PIDs to avoid redundant IPC.
var axWoken: [pid_t: Double] = [:]
func wakeAX(_ app: AXUIElement) -> Bool {
  var pid: pid_t = 0
  AXUIElementGetPid(app, &pid)
  let now = Date().timeIntervalSince1970
  if pid > 0, let at = axWoken[pid], now - at < 600 { return false }
  if bool(app, "AXManualAccessibility") == true { if pid > 0 { axWoken[pid] = now }; return false }
  let ok = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
  if ok && pid > 0 { axWoken[pid] = now }
  return ok
}
var euiAsks: [pid_t: (n: Int, at: Double)] = [:]
func askEUI(_ app: AXUIElement, _ pid: pid_t) -> Bool {
  let now = Date().timeIntervalSince1970, last = euiAsks[pid] ?? (n: 0, at: 0)
  if last.n >= 8 || now - last.at < 2.5 { return false }
  euiAsks[pid] = (n: last.n + 1, at: now)
  _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
  return true
}
let INPUT_ROLES: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
func findInputs(_ w: AXUIElement, limit: Int) -> [AXUIElement] {
  var webs: [AXUIElement] = [], native: [AXUIElement] = []
  var queue: [(AXUIElement, Int)] = [(w, 0)], visited = 0
  while !queue.isEmpty && visited < 3000 {
    let (e, d) = queue.removeFirst(); visited += 1
    let role = text(e, kAXRoleAttribute) ?? ""
    if role.hasPrefix("AXMenu") { continue }
    if role == "AXWebArea" { webs.append(e); continue }
    if INPUT_ROLES.contains(role) { native.append(e); if native.count >= limit { break } }
    if d < 30, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] { for k in kids { queue.append((k, d + 1)) } }
  }
  var out = native
  for web in webs where out.count < limit {
    let pred: [String: Any] = ["AXSearchKey": "AXTextFieldSearchKey", "AXResultsLimit": limit, "AXDirection": "AXDirectionNext",
                               "AXImmediateDescendantsOnly": false, "AXVisibleOnly": false]
    var res: AnyObject?
    if AXUIElementCopyParameterizedAttributeValue(web, "AXUIElementsForSearchPredicate" as CFString, pred as CFDictionary, &res) == .success,
       let arr = res as? [AXUIElement] { out.append(contentsOf: arr.prefix(limit - out.count)) }
  }
  return out
}
func label(_ e: AXUIElement) -> String? {
  for n in [kAXTitleAttribute, kAXDescriptionAttribute, "AXLabel", kAXHelpAttribute] {
    if let s = text(e, n), !s.isEmpty { return String(s.prefix(80)) }
  }
  return nil
}
func webURL(_ e: AXUIElement) -> String? {
  var up: AXUIElement? = e
  for _ in 0..<60 {
    guard let cur = up else { return nil }
    if (text(cur, kAXRoleAttribute) ?? "") == "AXWebArea" {
      guard let u = attr(cur, "AXURL") else { return nil }
      if CFGetTypeID(u) == CFURLGetTypeID() { return (u as! URL).absoluteString }
      return u as? String
    }
    if let pv = attr(cur, kAXParentAttribute), CFGetTypeID(pv) == AXUIElementGetTypeID() { up = (pv as! AXUIElement) } else { up = nil }
  }
  return nil
}
func screenScaleForFrame(_ f: [String: Double]) -> Double {
  guard let x = f["x"], let y = f["y"], let w = f["w"], let h = f["h"] else { return Double(NSScreen.main?.backingScaleFactor ?? 2.0) }
  let cx = x + w * 0.5, cy = y + h * 0.5
  let primaryH = Double(NSScreen.screens.first?.frame.height ?? 900.0)
  let appKitPt = CGPoint(x: cx, y: primaryH - cy)
  for s in NSScreen.screens {
    if s.frame.contains(appKitPt) { return Double(s.backingScaleFactor) }
  }
  return Double(NSScreen.main?.backingScaleFactor ?? 2.0)
}
func winInfo(_ w: AXUIElement) -> [String: Any] {
  var o: [String: Any] = ["window_id": windowId(w), "title": text(w, kAXTitleAttribute) ?? "",
                          "minimized": bool(w, kAXMinimizedAttribute) ?? false, "fullscreen": bool(w, "AXFullScreen") ?? false]
  if let f = frame(w) {
    o["frame"] = f
    o["screen_scale"] = screenScaleForFrame(f)
  }
  return o
}

// route "pid": post directly to the target process in the background without moving the user's cursor.
let KEYCODES: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14,
  "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "equal": 24, "9": 25,
  "7": 26, "-": 27, "minus": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
  "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "comma": 43, "/": 44,
  "slash": 44, "n": 45, "m": 46, ".": 47, "period": 47, "tab": 48, "space": 49, "`": 50, "delete": 51,
  "backspace": 51, "escape": 53, "esc": 53, "f17": 64, "f18": 79, "f19": 80, "f20": 90, "f5": 96, "f6": 97,
  "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105, "f16": 106, "f14": 107, "f10": 109,
  "f12": 111, "f15": 113, "help": 114, "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119,
  "f2": 120, "pagedown": 121, "f1": 122, "left": 123, "right": 124, "down": 125, "up": 126,
]
let MODS: [String: CGEventFlags] = ["cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand,
  "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate, "opt": .maskAlternate,
  "ctrl": .maskControl, "control": .maskControl, "fn": .maskSecondaryFn]
let SRC = CGEventSource(stateID: .hidSystemState)

func post(_ e: CGEvent, _ pid: Int32, _ route: String) {
  if route == "hid" || pid <= 0 { e.post(tap: .cghidEventTap) } else { e.postToPid(pid) }
}
func pressKey(_ code: CGKeyCode, _ flags: CGEventFlags, _ pid: Int32, _ route: String) -> Bool {
  guard let d = CGEvent(keyboardEventSource: SRC, virtualKey: code, keyDown: true),
        let u = CGEvent(keyboardEventSource: SRC, virtualKey: code, keyDown: false) else { return false }
  d.flags = flags; u.flags = flags
  post(d, pid, route); usleep(6_000); post(u, pid, route); usleep(6_000)
  return true
}
func cursorNow() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }
func num(_ req: [String: Any], _ k: String) -> Double? { (req[k] as? NSNumber)?.doubleValue }
func mouseEvent(_ type: CGEventType, _ pt: CGPoint, _ btn: CGMouseButton, _ wid: Int, _ clickState: Int64, _ flags: CGEventFlags) -> CGEvent? {
  guard let e = CGEvent(mouseEventSource: SRC, mouseType: type, mouseCursorPosition: pt, mouseButton: btn) else { return nil }
  e.setIntegerValueField(.mouseEventClickState, value: clickState)
  if wid > 0 {
    e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
    e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
  }
  e.flags = flags
  return e
}


func children(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func parentOf(_ e: AXUIElement) -> AXUIElement? {
  guard let v = attr(e, kAXParentAttribute), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func vbar(_ area: AXUIElement) -> AXUIElement? {
  guard let v = attr(area, "AXVerticalScrollBar"), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func mainScrollArea(_ pid: Int32, _ w: AXUIElement) -> AXUIElement? {
  let wid = windowId(w)
  var fv: AnyObject?
  if AXUIElementCopyAttributeValue(appEl(pid), kAXFocusedUIElementAttribute as CFString, &fv) == .success, let fe = fv, CFGetTypeID(fe) == AXUIElementGetTypeID() {
    var e: AXUIElement? = (fe as! AXUIElement), hops = 0
    while let cur = e, hops < 40 {
      if text(cur, kAXRoleAttribute) == "AXScrollArea", vbar(cur) != nil {
        var top: AXUIElement? = cur, h2 = 0
        while let t = top, text(t, kAXRoleAttribute) != "AXWindow", h2 < 60 { top = parentOf(t); h2 += 1 }
        if let t = top, windowId(t) == wid { return cur }
        break
      }
      e = parentOf(cur); hops += 1
    }
  }
  var best: AXUIElement? = nil, bestA = 0.0
  var queue: [(AXUIElement, Int)] = [(w, 0)], visited = 0
  while !queue.isEmpty && visited < 2500 {
    let (e, d) = queue.removeFirst(); visited += 1
    let role = text(e, kAXRoleAttribute) ?? ""
    if role.hasPrefix("AXMenu") { continue }
    if role == "AXScrollArea", vbar(e) != nil, let f = frame(e) {
      let a = (f["w"] ?? 0) * (f["h"] ?? 0)
      if a > bestA { bestA = a; best = e }
    }
    if d < 25 { for k in children(e) { queue.append((k, d + 1)) } }
  }
  return best
}


var savedFocus: [Int32: AXUIElement] = [:]
var listSnaps: [Int32: [AXUIElement]] = [:]
let LIST_ROLES: Set<String> = ["AXTable", "AXOutline", "AXList", "AXGrid"]
func rowsOf(_ list: AXUIElement) -> [AXUIElement] {
  if let rs = attr(list, kAXRowsAttribute) as? [AXUIElement], !rs.isEmpty { return rs }
  let kids = children(list)
  let rs = kids.filter { let r = text($0, kAXRoleAttribute) ?? ""; return r == "AXRow" || r == "AXGroup" || r == "AXCell" || r == "AXStaticText" || r == "AXButton" || r == "AXLink" }
  return rs
}
func mainList(_ w: AXUIElement) -> AXUIElement? {
  var best: AXUIElement? = nil, bestScore = 0.0
  var queue: [(AXUIElement, Int)] = [(w, 0)], visited = 0
  while !queue.isEmpty && visited < 4000 {
    let (e, d) = queue.removeFirst(); visited += 1
    let role = text(e, kAXRoleAttribute) ?? ""
    if role.hasPrefix("AXMenu") { continue }
    if LIST_ROLES.contains(role), let f = frame(e) {
      let rs = rowsOf(e)
      if rs.count >= 2 {
        var score = (f["w"] ?? 0) * min(f["h"] ?? 0, 4000)
        if role == "AXTable" || role == "AXOutline" || role == "AXGrid" { score *= 1.5 }
        if let r0 = rs.first, attr(r0, "AXARIARowIndex") != nil { score *= 2 }
        if score > bestScore { bestScore = score; best = e }
      }
    }
    if d < 40 { for k in children(e) { queue.append((k, d + 1)) } }
  }
  return best
}
func intOf(_ v: AnyObject?) -> Int? { (v as? NSNumber)?.intValue }
func rowInfo(_ r: AXUIElement, _ k: Int) -> [String: Any] {
  var o: [String: Any] = ["k": k]
  if let a = intOf(attr(r, "AXARIARowIndex")) { o["ari"] = a }
  if let a = intOf(attr(r, "AXIndex")) { o["idx"] = a }
  if let l = label(r) { o["label"] = l }
  if let f = frame(r) { o["frame"] = f }
  if bool(r, kAXSelectedAttribute) == true { o["selected"] = true }
  var texts: [String] = [], play: String? = nil
  var stack: [(AXUIElement, Int)] = [(r, 0)], seen = 0
  while let (e, d) = stack.popLast(), seen < 80 {
    seen += 1
    let role = text(e, kAXRoleAttribute) ?? ""
    if role == "AXStaticText", let v = text(e, kAXValueAttribute) ?? label(e) {
      let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
      if !t.isEmpty && t != "•" && texts.count < 6 { texts.append(String(t.prefix(80))) }
    }
    if role == "AXButton", play == nil, let l = label(e), l.range(of: "^(Play|Phát|Phat|Pause|Tạm dừng)\\b", options: [.regularExpression, .caseInsensitive]) != nil { play = l }
    if d < 8 { for c in children(e).reversed() { stack.append((c, d + 1)) } }
  }
  if !texts.isEmpty { o["texts"] = texts }
  if let n = texts.first.flatMap({ Int($0) }), n > 0, n < 100000 { o["n"] = n }
  if let p = play { o["play"] = p }
  return o
}


var scContent: (at: Date, content: SCShareableContent)? = nil
func winSignature(_ wid: CGWindowID, _ side: Int, _ rect: CGRect? = nil, _ sw: Int? = nil, _ sh: Int? = nil) -> [String: Any] {
  let W = max(4, min(128, sw ?? side)), H = max(4, min(128, sh ?? side))
  let sem = DispatchSemaphore(value: 0)
  var out: [String: Any] = ["ok": false, "error": "timeout"]
  Task {
    do {
      var content: SCShareableContent
      if let c = scContent, Date().timeIntervalSince(c.at) < 3, c.content.windows.contains(where: { $0.windowID == wid }) { content = c.content }
      else { content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false); scContent = (Date(), content) }
      guard let w = content.windows.first(where: { $0.windowID == wid }) else { out = ["ok": false, "error": "window not capturable"]; sem.signal(); return }
      let cfg = SCStreamConfiguration(); cfg.width = W; cfg.height = H; cfg.showsCursor = false
      if let r = rect { cfg.sourceRect = r }
      let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: cfg)
      var px = [UInt8](repeating: 0, count: W * H)
      let ok: Bool = px.withUnsafeMutableBytes { buf in
        guard let ctx = CGContext(data: buf.baseAddress, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: W, height: H)); return true
      }
      out = ok ? ["ok": true, "side": side, "w": W, "h": H, "px": Data(px).base64EncodedString()] : ["ok": false, "error": "draw failed"]
    } catch { out = ["ok": false, "error": "capture failed: \(error.localizedDescription)".prefix(160).description] }
    sem.signal()
  }
  if sem.wait(timeout: .now() + 2.5) == .timedOut { return ["ok": false, "error": "capture timed out"] }
  return out
}

// Blast-Radius Guard #1 & #2: NEVER click through an occluding app or interact with OS security/auth/payment modals!
let OS_SECURITY_OWNERS: Set<String> = [
  "SecurityAgent", "CoreServicesUIAgent", "AuthHost", "LocalAuthenticationUIAgent",
  "LocalAuthenticationRemoteUI", "UserNotificationCenter", "PassKitUI", "com.apple.SecurityAgent"
]
let XPC_PANEL_OWNERS: Set<String> = [
  "com.apple.appkit.xpc.openAndSavePanelService", "openAndSavePanelService"
]
func activeSecurityDialogs() -> [[String: Any]] {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  var out: [[String: Any]] = []
  for w in list {
    let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
    let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    guard alpha > 0.05, OS_SECURITY_OWNERS.contains(ownerName),
          let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b as CFDictionary),
          r.width > 80 && r.height > 40 else { continue }
    out.append([
      "owner": ownerName,
      "pid": (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0,
      "window_id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
      "frame": ["x": Double(r.minX), "y": Double(r.minY), "w": Double(r.width), "h": Double(r.height)]
    ])
  }
  return out
}
func checkHidTargetSafety(_ pt: CGPoint, expectedPid: Int32) -> [String: Any]? {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let regular = Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map { Int($0.processIdentifier) })
  for w in list {
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
    let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
    guard alpha > 0.05,
          let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b as CFDictionary),
          r.contains(pt) else { continue }
    if OS_SECURITY_OWNERS.contains(ownerName) && r.width > 80 && r.height > 40 {
      return ["ok": false, "blocked": true, "security_dialog_detected": true, "needs_owner": true,
              "owner": ownerName, "error": "OS security/authentication dialog (\(ownerName)) is covering target point — hard-stopped for owner"]
    }
    if XPC_PANEL_OWNERS.contains(ownerName) { return nil }
    if layer < 20 && regular.contains(owner) {
      if expectedPid > 0 && Int32(owner) != expectedPid {
        return ["ok": false, "occluded": true, "occluded_by_pid": owner, "occluded_by_app": ownerName,
                "error": "click-through guard: point (\(Int(pt.x)),\(Int(pt.y))) is occluded by \(ownerName) (pid \(owner)), not expected pid \(expectedPid)"]
      }
      return nil
    }
  }
  return nil
}

// Skip transparent background overlay windows; only consider regular Dock applications.
func topWindowAt(_ pt: CGPoint) -> (pid: Int, wid: Int, layer: Int) {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let regular = Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map { Int($0.processIdentifier) })
  for w in list {
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
    let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
    guard layer < 20, alpha > 0.01, regular.contains(owner), let b = w[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.contains(pt) else { continue }
    return (owner, (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0, layer)
  }
  return (0, 0, 0)
}

typealias SkyPostFn = @convention(c) (pid_t, CGEvent) -> Void
typealias SkyLocFn = @convention(c) (CGEvent, CGPoint) -> Void
typealias SkyFieldFn = @convention(c) (CGEvent, UInt32, Int64) -> Void
let skyLib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
func skySym<T>(_ name: String, _ t: T.Type) -> T? { guard let s = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }; return unsafeBitCast(s, to: t) }
let skyPost: SkyPostFn? = skySym("SLEventPostToPid", SkyPostFn.self)
let skyWinLoc: SkyLocFn? = skySym("CGEventSetWindowLocation", SkyLocFn.self)
let skyField: SkyFieldFn? = skySym("SLEventSetIntegerValueField", SkyFieldFn.self)
func cgWindowFrame(_ wid: Int) -> CGRect? {
  guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]])?.first,
        let b = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
  return CGRect(dictionaryRepresentation: b as CFDictionary)
}
// Post a background mouse event directly to a target window without stealing focus or cursor.
func bgPointerPost(_ e: CGEvent, pid: Int32, wid: Int, at pt: CGPoint, frame f: CGRect) -> Bool {
  guard let post = skyPost, let loc = skyWinLoc, let field = skyField else { return false }
  e.location = pt
  loc(e, CGPoint(x: pt.x - f.minX, y: pt.y - f.minY))
  for k: UInt32 in [51, 91, 92] { field(e, k, Int64(wid)) }
  field(e, 40, Int64(pid))
  post(pid, e)
  return true
}


// ── Scroll via Accessibility without cursor events (independent of physical pointer) ──
// Accessibility reveal_scroll & remote Electron AX observer patterns adapted from cua-driver (MIT License, Copyright (c) 2026 Cua AI, Inc.).
func rectOf(_ e: AXUIElement) -> CGRect? {
  guard let f = frame(e), let x = f["x"], let y = f["y"], let w = f["w"], let h = f["h"] else { return nil }
  return CGRect(x: x, y: y, width: w, height: h)
}
func realSize(_ r: CGRect) -> Bool { r.width > 1.5 && r.height > 1.5 }
func pastEdge(_ f: CGRect, _ dir: String, _ r: CGRect) -> Bool {
  switch dir {
  case "down": return r.maxY > f.maxY + 1 || (r.height <= 1.5 && r.minY >= f.maxY - 2.5)
  case "up": return r.minY < f.minY - 1 || (r.height <= 1.5 && r.minY <= f.minY + 1.5)
  case "right": return r.maxX > f.maxX + 1 || (r.width <= 1.5 && r.minX >= f.maxX - 2.5)
  case "left": return r.minX < f.minX - 1 || (r.width <= 1.5 && r.minX <= f.minX + 1.5)
  default: return false
  }
}
func clipsPastEdge(_ e: AXUIElement, _ dir: String, deep: Bool = false) -> Bool {
  guard let f = rectOf(e), realSize(f) else { return false }
  if !deep { return children(e).contains { k in rectOf(k).map { pastEdge(f, dir, $0) } ?? false } }
  var level = children(e), seen = 0
  for _ in 0..<4 {
    var next: [AXUIElement] = []
    for k in level {
      seen += 1
      if let r = rectOf(k), pastEdge(f, dir, r) { return true }
      if seen < 400 { next += children(k) }
    }
    if next.isEmpty || seen >= 400 { break }
    level = next
  }
  return false
}
func revealCandidates(_ hit: AXUIElement, _ dir: String, _ minExtent: Double = 0) -> [(AXUIElement, String)] {
  var out: [(AXUIElement, String)] = []
  var cur: AXUIElement? = hit
  let vertical = dir == "up" || dir == "down"
  for _ in 0..<40 {
    guard let el = cur, let role = text(el, kAXRoleAttribute) else { break }
    if role == "AXScrollArea" || role == "AXWebArea" { out.append((el, role)); return out }
    if role == "AXWindow" || role == "AXApplication" { break }
    let big = rectOf(el).map { Double(vertical ? $0.height : $0.width) >= minExtent } ?? false
    if big && clipsPastEdge(el, dir, deep: minExtent > 0) { out.append((el, role)) }
    cur = parentOf(el)
  }
  return []
}
func pickReveal(_ v: CGRect, _ dir: String, _ dist: Double, _ rs: [CGRect], _ inCol: (CGRect) -> Bool = { _ in true }) -> Int? {
  var best: (Int, Double)? = nil
  for (i, r) in rs.enumerated() {
    if !realSize(r) || !inCol(r) { continue }
    let t: (Double, Double, Bool, Bool)
    switch dir {
    case "down": t = (Double(r.maxY), Double(v.maxY) + dist, r.maxY > v.maxY + 1, r.height <= v.height)
    case "up": t = (Double(r.minY), Double(v.minY) - dist, r.minY < v.minY - 1, r.height <= v.height)
    case "right": t = (Double(r.maxX), Double(v.maxX) + dist, r.maxX > v.maxX + 1, r.width <= v.width)
    default: t = (Double(r.minX), Double(v.minX) - dist, r.minX < v.minX - 1, r.width <= v.width)
    }
    let (edge, goal, beyond, fits) = t
    if !beyond || !fits { continue }
    let gap = abs(edge - goal)
    if best == nil || gap < best!.1 { best = (i, gap) }
  }
  return best?.0
}
func columnProbe(_ els: [AXUIElement], _ nodes: [(CGRect, Bool)], _ v: CGRect, _ hx: Double, _ hy: Double, _ vertical: Bool) -> [(AXUIElement, CGRect)] {
  var out: [(AXUIElement, CGRect, Double)] = []
  for (i, n) in nodes.enumerated() {
    let r = n.0
    if !n.1 || !realSize(r) || !v.contains(r) { continue }
    if vertical { if Double(r.minX) > hx || Double(r.maxX) < hx { continue } } else { if Double(r.minY) > hy || Double(r.maxY) < hy { continue } }
    out.append((els[i], r, vertical ? abs(Double(r.midY) - hy) : abs(Double(r.midX) - hx)))
  }
  return out.sorted { $0.2 < $1.2 }.prefix(16).map { ($0.0, $0.1) }
}
func measureShift(_ probe: [(AXUIElement, CGRect)], _ dir: String, _ v: CGRect) -> (Double, Int) {
  var ds: [Double] = []
  var gone = 0.0
  for (e, b) in probe {
    guard let a = rectOf(e), realSize(a) else {
      gone = max(gone, dir == "down" ? Double(b.maxY - v.minY) : dir == "up" ? Double(v.maxY - b.minY) : dir == "right" ? Double(b.maxX - v.minX) : Double(v.maxX - b.minX))
      continue
    }
    ds.append(dir == "down" ? Double(b.minY - a.minY) : dir == "up" ? Double(a.minY - b.minY) : dir == "right" ? Double(b.minX - a.minX) : Double(a.minX - b.minX))
  }
  if ds.isEmpty { return (gone, 0) }
  let m = ds.sorted()[ds.count / 2]
  return (max(m, ds.count * 2 < probe.count ? gone : 0), ds.count)
}
func revealIn(_ c: AXUIElement, _ role: String, _ win: CGRect?, _ dir: String, _ dist: Double, _ hx: Double = -1, _ hy: Double = -1, _ dry: Bool = false) -> [String: Any]? {
  guard let fr = rectOf(c) else { return nil }
  let v = win.map { fr.intersection($0) } ?? fr
  if v.isNull || v.isEmpty { return nil }
  var els: [AXUIElement] = [], nodes: [(CGRect, Bool)] = []
  var stack: [(AXUIElement, Int)] = children(c).reversed().map { ($0, 1) }
  var visited = 0
  while let (el, depth) = stack.popLast() {
    visited += 1
    let r = rectOf(el)
    let behind: Bool = r.map { r in
      switch dir { case "down": return r.maxY < v.minY; case "up": return r.minY > v.maxY; case "right": return r.maxX < v.minX; default: return r.minX > v.maxX }
    } ?? false
    var leaf = true
    if !behind && depth < 80 && visited < 4000 {
      let ks = children(el); leaf = ks.isEmpty
      for k in ks.reversed() { stack.append((k, depth + 1)) }
    }
    if let r = r, !behind { els.append(el); nodes.append((r, leaf)) }
    if visited >= 4000 { break }
  }
  let vertical = dir == "up" || dir == "down"
  let probe = hx >= 0 ? columnProbe(els, nodes, v, hx, hy, vertical) : []
  let box = { (r: CGRect) -> [Double] in [Double(r.minX), Double(r.minY), Double(r.width), Double(r.height)] }
  let inCol = { (r: CGRect) -> Bool in
    if hx < 0 { return true }
    return vertical ? Double(r.maxX) >= hx - 120 && Double(r.minX) <= hx + 120 : Double(r.maxY) >= hy - 120 && Double(r.minY) <= hy + 120
  }
  if let i = pickReveal(v, dir, dist, nodes.map { $0.0 }, inCol) {
    let b = nodes[i].0
    if dry { return ["dry": true, "role": role, "how": "real", "view": box(v), "pick": box(b), "pick_role": text(els[i], kAXRoleAttribute) ?? "", "probe": probe.count, "nodes": nodes.count] }
    AXUIElementPerformAction(els[i], "AXScrollToVisible" as CFString)
    usleep(150_000)
    let a = rectOf(els[i]) ?? b
    let own = Double(dir == "down" ? b.minY - a.minY : dir == "up" ? a.minY - b.minY : dir == "right" ? b.minX - a.minX : a.minX - b.minX)
    if probe.isEmpty { return own > 0.5 ? ["moved": own, "role": role, "how": "real", "measured": "self"] : nil }
    let (m, n) = measureShift(probe, dir, v)
    return m > 0.5 ? ["moved": m, "role": role, "how": "real", "measured": "column", "probe": n, "own": own] : ["moved": 0, "role": role, "how": "real", "measured": "column", "elsewhere": own > 0.5, "own": own]
  }
  let sliver = { (r: CGRect) -> Bool in vertical ? r.height <= 1.5 : r.width <= 1.5 }
  let atEdge = { (r: CGRect) -> Bool in
    switch dir { case "down": return r.minY >= v.maxY - 2.5; case "up": return r.minY <= v.minY + 1.5; case "right": return r.minX >= v.maxX - 2.5; default: return r.minX <= v.minX + 1.5 }
  }
  var clamped = nodes.indices.filter { nodes[$0].1 && sliver(nodes[$0].0) && atEdge(nodes[$0].0) && inCol(nodes[$0].0) }
  if clamped.isEmpty { return nil }
  if dir == "up" || dir == "left" { clamped.reverse() }
  var starts: [Double] = nodes.filter { $0.1 && !sliver($0.0) && v.contains($0.0) }.map { Double(vertical ? $0.0.minY : $0.0.minX) }.sorted()
  starts = starts.reduce(into: [Double]()) { acc, x in if acc.last.map({ abs($0 - x) >= 2 }) ?? true { acc.append(x) } }
  let gaps = zip(starts.dropFirst(), starts).map { $0 - $1 }.sorted()
  let pitch = max(8, gaps.isEmpty ? 40 : gaps[gaps.count / 2])
  let half = Double(vertical ? v.height : v.width) / 2
  let rows = min(clamped.count, max(1, Int(((dist - half) / pitch + 0.5).rounded())))
  let pick = clamped[rows - 1]
  if dry {
    let sl: [[Double]] = clamped.prefix(8).map { i -> [Double] in
      var a: AXUIElement? = parentOf(els[i]); var fr: CGRect? = nil
      for _ in 0..<12 { guard let e = a else { break }; if let r = rectOf(e), realSize(r) { fr = r; break }; a = parentOf(e) }
      return box(nodes[i].0) + (fr.map { box($0) } ?? [])
    }
    return ["dry": true, "role": role, "how": "sliver", "view": box(v), "rows": rows, "clamped": clamped.count, "pitch": pitch, "probe": probe.count, "nodes": nodes.count, "slivers": sl]
  }
  let refIdx = nodes.indices.first { nodes[$0].1 && realSize(nodes[$0].0) && v.contains(nodes[$0].0) }
  let refBefore = refIdx.map { nodes[$0].0 }
  AXUIElementPerformAction(els[pick], "AXScrollToVisible" as CFString)
  usleep(150_000)
  let after = rectOf(els[pick])
  let refAfter = refIdx.flatMap { rectOf(els[$0]) }
  let shown = after.map { realSize($0) && !$0.intersection(v).isNull && !$0.intersection(v).isEmpty } ?? false
  var refMoved = false
  if let rb = refBefore { refMoved = refAfter.map { !realSize($0) || abs($0.minY - rb.minY) > 0.5 || abs($0.minX - rb.minX) > 0.5 } ?? true }
  if !refMoved && !shown { return nil }
  if !probe.isEmpty {
    let (m, n) = measureShift(probe, dir, v)
    return ["moved": m > 0.5 ? m : 0, "role": role, "how": "sliver", "rows": rows, "measured": "column", "probe": n]
  }
  guard let a = after, realSize(a) else { return refMoved ? ["moved": 1.0, "role": role, "how": "sliver"] : nil }
  let past = Double(rows - 1) * pitch
  let moved: Double = dir == "down" ? Double(v.maxY) + past - Double(a.minY) : dir == "up" ? Double(a.maxY) - (Double(v.minY) - past) : dir == "right" ? Double(v.maxX) + past - Double(a.minX) : Double(a.maxX) - (Double(v.minX) - past)
  return ["moved": max(1, moved), "role": role, "how": "sliver", "rows": rows, "measured": "estimate"]
}


// ── Live Screen & AX Observer Mode ───────────────────────────────────────────
let EYE_ATTRS = [kAXRoleAttribute, kAXSubroleAttribute, kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                 kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute].map { $0 as CFString } as CFArray
func eyeAttrs(_ e: AXUIElement) -> [AnyObject?] {
  var out: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(e, EYE_ATTRS, AXCopyMultipleAttributeOptions(rawValue: 0), &out) == .success,
        let arr = out as? [AnyObject] else { return Array(repeating: nil, count: 8) }
  return arr.map { v in (CFGetTypeID(v) == AXValueGetTypeID() && AXValueGetType(v as! AXValue) == .axError) ? nil : v }
}
func eyeRect(_ p: AnyObject?, _ s: AnyObject?) -> CGRect? {
  guard let p = p, let s = s, CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero, sz = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &pt); AXValueGetValue(s as! AXValue, .cgSize, &sz)
  return CGRect(origin: pt, size: sz)
}
func eyeStr(_ v: AnyObject?) -> String {
  if let s = v as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
  if let a = v as? NSAttributedString { return a.string.trimmingCharacters(in: .whitespacesAndNewlines) }
  return ""
}
let EYE_LABEL_ROLES: Set<String> = ["AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXTab", "AXRadioButton", "AXCheckBox",
                                    "AXPopUpButton", "AXCell", "AXRow", "AXDisclosureTriangle", "AXImage", "AXHeading"]
let EYE_FIELD_ROLES: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
func eyeWindowText(_ w: AXUIElement, budgetMs: Double, maxNodes: Int, maxChars: Int) -> [String: Any] {
  let t0 = DispatchTime.now().uptimeNanoseconds
  let wf = rectOf(w) ?? .zero
  var items: [[String: Any]] = []
  var chars = 0, visited = 0, truncated = false, below = 0
  var stack: [(AXUIElement, Int)] = [(w, 0)]
  var later: [(AXUIElement, Int)] = []
  var deferred = Set<Int>()
  while true {
    if stack.isEmpty { if later.isEmpty { break }; stack = later.reversed(); later = []; deferred.insert(-1) }
    guard let (el, depth) = stack.popLast() else { break }
    visited += 1
    if visited > maxNodes || chars > maxChars || Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6 > budgetMs { truncated = true; break }
    let a = eyeAttrs(el)
    let role = eyeStr(a[0]), sub = eyeStr(a[1])
    if !deferred.contains(-1) && (role == "AXToolbar" || role == "AXTabGroup" || role == "AXMenuBar" || role == "AXScrollBar") { later.append((el, depth)); visited -= 1; continue }
    if sub == "AXSecureTextField" || role == "AXSecureTextField" { continue }
    let r = eyeRect(a[5], a[6])
    if let r = r, !wf.isEmpty, r.width > 0, r.height > 0, !r.intersects(wf) { continue }
    if let r = r, r.height <= 1.5, !wf.isEmpty, r.minY >= wf.maxY - 3 { below += 1 }
    let kids = (a[7] as? [AXUIElement]) ?? []
    var t = ""
    if role == "AXStaticText" { t = eyeStr(a[2]); if t.isEmpty { t = eyeStr(a[3]) } }
    else if EYE_FIELD_ROLES.contains(role) { let v = eyeStr(a[2]); t = v.isEmpty ? "" : "[ô: \(String(v.prefix(300)))]" }
    else if EYE_LABEL_ROLES.contains(role) && kids.isEmpty { t = eyeStr(a[3]); if t.isEmpty { t = eyeStr(a[4]) }; if role == "AXImage" && !t.isEmpty { t = "[ảnh: \(t)]" } }
    if !t.isEmpty, let r = r, r.height > 1.5, r.width > 1.5 {
      let tt = String(t.prefix(500))
      items.append(["t": tt, "x": Int(r.minX), "y": Int(r.minY), "w": Int(r.width), "h": Int(r.height), "r": role.replacingOccurrences(of: "AX", with: "")])
      chars += tt.count
    }
    if depth < 60 { for k in kids.reversed() { stack.append((k, depth + 1)) } }
  }
  let ms = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
  return ["ok": true, "items": items, "frame": ["x": Int(wf.minX), "y": Int(wf.minY), "w": Int(wf.width), "h": Int(wf.height)],
          "title": text(w, kAXTitleAttribute) ?? "", "nodes": visited, "chars": chars, "truncated": truncated, "more_below": below > 0, "walk_ms": ms]
}
func eyeOCR(_ wid: CGWindowID, rect: CGRect?, langs: [String], fast: Bool) -> [String: Any] {
  let sem = DispatchSemaphore(value: 0)
  var out: [String: Any] = ["ok": false, "error": "timeout"]
  Task {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      guard let w = content.windows.first(where: { $0.windowID == wid }) else { out = ["ok": false, "error": "window not capturable"]; sem.signal(); return }
      let wf = w.frame, src = rect ?? CGRect(origin: .zero, size: wf.size)
      let scale = 2.0
      let cfg = SCStreamConfiguration(); cfg.showsCursor = false
      cfg.sourceRect = src; cfg.width = max(32, Int(src.width * scale)); cfg.height = max(32, Int(src.height * scale))
      let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: cfg)
      let req = VNRecognizeTextRequest()
      req.recognitionLevel = fast ? .fast : .accurate
      req.usesLanguageCorrection = !fast
      let supported = (try? req.supportedRecognitionLanguages()) ?? []
      let want = langs.filter { l in supported.contains(where: { $0.lowercased().hasPrefix(l.lowercased()) }) }
      if !want.isEmpty { req.recognitionLanguages = want.map { l in supported.first(where: { $0.lowercased().hasPrefix(l.lowercased()) })! } }
      try VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
      var lines: [[String: Any]] = []
      for o in req.results ?? [] {
        guard let c = o.topCandidates(1).first else { continue }
        let b = o.boundingBox
        let x = wf.minX + src.minX + b.minX * src.width, y = wf.minY + src.minY + (1 - b.maxY) * src.height
        lines.append(["t": c.string, "x": Int(x), "y": Int(y), "w": Int(b.width * src.width), "h": Int(b.height * src.height), "c": Double(c.confidence)])
      }
      out = ["ok": true, "lines": lines, "langs": req.recognitionLanguages, "frame": ["x": Int(wf.minX), "y": Int(wf.minY), "w": Int(wf.width), "h": Int(wf.height)]]
    } catch { out = ["ok": false, "error": "ocr failed: \(error.localizedDescription)".prefix(160).description] }
    sem.signal()
  }
  if sem.wait(timeout: .now() + 6) == .timedOut { return ["ok": false, "error": "ocr timed out"] }
  return out
}

func eyeEmit(_ o: [String: Any]) {
  var o = o; o["t"] = Int(Date().timeIntervalSince1970 * 1000)
  if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) { print(s); fflush(stdout) }
}
typealias AXAddRemoteFn = @convention(c) (AXObserver, AXUIElement, CFString, UnsafeMutableRawPointer?) -> AXError
let axAddRemote: AXAddRemoteFn? = { guard let s = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXObserverAddNotificationAndCheckRemote") else { return nil }; return unsafeBitCast(s, to: AXAddRemoteFn.self) }()
let EYE_NOTES: [CFString] = [kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification, kAXTitleChangedNotification, kAXValueChangedNotification,
                 "AXLayoutChanged", kAXSelectedChildrenChangedNotification, kAXCreatedNotification, kAXWindowMovedNotification,
                 kAXWindowResizedNotification, kAXWindowMiniaturizedNotification, kAXFocusedUIElementChangedNotification].map { $0 as CFString }
var eyeObservers: [pid_t: AXObserver] = [:]
var eyeLastAx: [pid_t: Double] = [:]
var eyePendingAx: [pid_t: String] = [:]
func eyeWatch(_ pid: pid_t) {
  if eyeObservers[pid] != nil { return }
  var obs: AXObserver?
  let cb: AXObserverCallbackWithInfo = { _, el, note, _, _ in
    var p: pid_t = 0; AXUIElementGetPid(el, &p)
    let now = Date().timeIntervalSince1970
    let kind = (note as String).replacingOccurrences(of: "AX", with: "").replacingOccurrences(of: "Notification", with: "")
    eyePendingAx[p] = kind
    if now - (eyeLastAx[p] ?? 0) > 0.25 { eyeLastAx[p] = now; eyePendingAx[p] = nil; eyeEmit(["ev": "ax", "pid": Int(p), "kind": kind]) }
  }
  guard AXObserverCreateWithInfoCallback(pid, cb, &obs) == .success, let o = obs else { return }
  let app = AXUIElementCreateApplication(pid)
  _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  for n in EYE_NOTES {
    if let add = axAddRemote { _ = add(o, app, n, nil) } else { _ = AXObserverAddNotification(o, app, n, nil) }
  }
  CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode)
  eyeObservers[pid] = o
}
func eyeVisiblePids() -> Set<pid_t> {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let regular = Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map { $0.processIdentifier })
  var out = Set<pid_t>()
  for w in list {
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    let owner = pid_t((w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0)
    if layer == 0 && regular.contains(owner) { out.insert(owner) }
  }
  return out
}
final class EyeStream: NSObject, SCStreamOutput {
  let displayID: CGDirectDisplayID, frame: CGRect, outW: Int, outH: Int
  var stream: SCStream?
  var lastEmit = 0.0
  var acc: [CGRect] = []
  init(display: SCDisplay, outW: Int) {
    displayID = display.displayID; frame = display.frame
    self.outW = outW; outH = max(1, Int(Double(outW) * display.frame.height / max(1, display.frame.width)))
  }
  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen,
          let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let info = atts.first else { return }
    if let st = info[.status] as? Int, st != SCFrameStatus.complete.rawValue { return }
    let rects = (info[.dirtyRects] as? [NSDictionary] ?? []).compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) }
    if rects.isEmpty { return }
    let sx = frame.width / Double(outW), sy = frame.height / Double(outH)
    for r in rects { acc.append(CGRect(x: frame.minX + r.minX * sx, y: frame.minY + r.minY * sy, width: r.width * sx, height: r.height * sy)) }
    let now = Date().timeIntervalSince1970
    if now - lastEmit < 0.5 { return }
    lastEmit = now
    var rs = acc; acc = []
    if rs.count > 12 { rs = [rs.dropFirst().reduce(rs[0]) { $0.union($1) }] }
    eyeEmit(["ev": "dirty", "display": Int(displayID), "rects": rs.map { [Int($0.minX), Int($0.minY), Int($0.width), Int($0.height)] }])
  }
}
var eyeStreams: [EyeStream] = []
func eyeStartStreams() {
  Task {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
      let selfPrefix = ProcessInfo.processInfo.environment["RIVER_CUA_SELF_BUNDLE_PREFIX"] ?? ""
      let mine = content.applications.filter {
        (!selfPrefix.isEmpty && ($0.bundleIdentifier).hasPrefix(selfPrefix)) || $0.processID == getppid()
      }
      for d in content.displays {
        let es = EyeStream(display: d, outW: 640)
        let cfg = SCStreamConfiguration()
        cfg.width = es.outW; cfg.height = es.outH
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 2)
        cfg.queueDepth = 3; cfg.showsCursor = false
        let st = SCStream(filter: SCContentFilter(display: d, excludingApplications: mine, exceptingWindows: []), configuration: cfg, delegate: nil)
        try st.addStreamOutput(es, type: .screen, sampleHandlerQueue: DispatchQueue(label: "eyes.\(d.displayID)"))
        try await st.startCapture()
        es.stream = st
        eyeStreams.append(es)
      }
      eyeEmit(["ev": "streams", "n": eyeStreams.count])
    } catch { eyeEmit(["ev": "error", "where": "streams", "error": error.localizedDescription]) }
  }
}
func runEyes() -> Never {
  setvbuf(stdout, nil, _IOLBF, 0)
  eyeEmit(["ev": "hello", "remote_ax": axAddRemote != nil])
  NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { n in
    if let a = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
      eyeEmit(["ev": "front", "pid": Int(a.processIdentifier), "name": a.localizedName ?? ""])
      eyeWatch(a.processIdentifier)
    }
  }
  NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { _ in eyeEmit(["ev": "space"]) }
  let refresh = { for p in eyeVisiblePids() { eyeWatch(p) } }
  refresh()
  Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in
    refresh()
    let now = Date().timeIntervalSince1970
    for (p, k) in eyePendingAx where now - (eyeLastAx[p] ?? 0) > 0.25 { eyeLastAx[p] = now; eyeEmit(["ev": "ax", "pid": Int(p), "kind": k]) }
    eyePendingAx = eyePendingAx.filter { now - (eyeLastAx[$0.key] ?? 0) <= 0.25 }
  }
  if !CommandLine.arguments.contains("--no-stream") { eyeStartStreams() }
  DispatchQueue.global().async { while readLine() != nil {}; exit(0) }
  RunLoop.main.run()
  exit(0)
}

func handle(_ req: [String: Any]) -> [String: Any] {
  let cmd = req["cmd"] as? String ?? ""
  let pid = Int32((req["pid"] as? NSNumber)?.intValue ?? 0)
  switch cmd {
  case "trusted":
    if req["prompt"] as? Bool == true {
      let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      return ["ok": true, "trusted": AXIsProcessTrustedWithOptions(opts)]
    }
    return ["ok": true, "trusted": AXIsProcessTrusted()]

  case "windows":
    let ws0 = windows(pid)
    if ws0.isEmpty, req["any"] as? Bool == true { return ["ok": true, "windows": windowsAnySpace(pid).map(winInfo), "any_space": true] }
    return ["ok": true, "windows": ws0.map(winInfo)]

  case "tree":
    let app = appEl(pid)
    if wakeAX(app) { usleep(250_000) }
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else {
      return ["ok": false, "error": "no window"]
    }
    let maxN = (req["max"] as? NSNumber)?.intValue ?? 300
    let maxDepth = (req["depth"] as? NSNumber)?.intValue ?? 40
    var out: [[String: Any]] = [], els: [AXUIElement] = [], texts: [String] = []
    var stack: [(AXUIElement, Int)] = [(w, 0)]
    // Also attach active sheets / floating popovers / menus owned by the same app window so modals are never invisible!
    if let sheets = attr(w, "AXSheets") as? [AXUIElement] {
      for sh in sheets.reversed() { stack.append((sh, 1)) }
    }
    if req["include_popovers"] as? Bool != false {
      let mainWid = windowId(w)
      for extra in windows(pid) where windowId(extra) != mainWid {
        let sub = text(extra, kAXSubroleAttribute) ?? ""
        let role = text(extra, kAXRoleAttribute) ?? ""
        if ["AXDialog", "AXSystemDialog", "AXFloatingWindow", "AXSheet"].contains(sub) || role == "AXPopover" || role == "AXSheet" {
          stack.append((extra, 1))
        }
      }
    }
    var visited = 0
    while let (e, d) = stack.popLast(), els.count < maxN, visited < 4000 {
      visited += 1
      let role = text(e, kAXRoleAttribute) ?? ""
      if role.hasPrefix("AXMenuBar") { continue }
      let lab = label(e)
      let val = text(e, kAXValueAttribute)
      if role == "AXStaticText" || role == "AXHeading" {
        if let s = val ?? lab, !s.trimmingCharacters(in: .whitespaces).isEmpty, texts.count < 160 { texts.append(String(s.prefix(120))) }
      }
      var acts: CFArray?
      AXUIElementCopyActionNames(e, &acts)
      let actions = (acts as? [String]) ?? []
      let settable: Bool = { var s: DarwinBoolean = false; AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &s); return s.boolValue }()
      let useful = d == 0 || !actions.isEmpty || settable || ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXCell", "AXRow", "AXLink", "AXImage"].contains(role)
      if useful {
        var o: [String: Any] = ["i": els.count, "role": role]
        if let sr = text(e, kAXSubroleAttribute) { o["subrole"] = sr }
        if let lab = lab { o["label"] = lab }
        if let v = val, !v.isEmpty { o["value"] = String(v.prefix(80)) }
        if bool(e, kAXEnabledAttribute) == false { o["enabled"] = false }
        if settable { o["settable"] = true }
        if role == "AXPopUpButton" || role == "AXMenuButton" || bool(e, "AXHasPopup") == true { o["popup"] = true }
        if let f = frame(e) { o["frame"] = f }
        out.append(o); els.append(e)
      }
      if d < maxDepth, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] {
        for k in kids.reversed() { stack.append((k, d + 1)) }
      }
    }
    let gen = keepSnap(pid, els)
    return ["ok": true, "window": winInfo(w), "elements": out, "texts": texts, "visited": visited, "gen": gen]

  case "layout":
    // Compact semantic tree of a window for structured remote/UI clients.
    let app = appEl(pid)
    if wakeAX(app) { usleep(250_000) }
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else {
      return ["ok": false, "error": "no window"]
    }
    let maxN = (req["max"] as? NSNumber)?.intValue ?? 3000
    let maxDepth = (req["depth"] as? NSNumber)?.intValue ?? 80
    let names: [String] = [kAXRoleAttribute, kAXSubroleAttribute, kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                           kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute, "AXPlaceholderValue", "AXDOMClassList",
                           kAXFocusedAttribute, kAXSelectedAttribute, kAXEnabledAttribute, "AXDOMIdentifier", "AXMenuItemMarkChar", "AXHasPopup"]
    let keepRoles: Set<String> = ["AXStaticText", "AXHeading", "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXButton",
      "AXLink", "AXRow", "AXCell", "AXImage", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTabGroup",
      "AXScrollArea", "AXList", "AXOutline", "AXTable", "AXWebArea", "AXSplitGroup", "AXGroup", "AXToolbar", "AXDisclosureTriangle", "AXCode",
      "AXMenu", "AXMenuItem", "AXProgressIndicator", "AXBusyIndicator"]
    func unwrap(_ v: AnyObject?) -> AnyObject? {
      guard let v = v else { return nil }
      if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { return nil }
      return v
    }
    func str(_ v: AnyObject?) -> String? { if let s = unwrap(v) as? String { return s }; if let n = unwrap(v) as? NSNumber { return n.stringValue }; return nil }
    // Optional subtree read (roots: element indices from previous gen) for fast streaming updates.
    let t0 = Date()
    let prof = (req["prof"] as? Bool) == true
    var profT = 0.0, profSlow: [[String: Any]] = []
    func walk(_ start: AXUIElement, _ limit: Int, base: Int = 0, rootPar: Int = -1, forceRoot: Bool = true) -> ([[String: Any]], [AXUIElement], Int) {
    var out: [[String: Any]] = [], els: [AXUIElement] = []
    var stack: [(AXUIElement, Int, Int)] = [(start, 0, rootPar)]
    var visited = 0
    while let (e, d, par) = stack.popLast(), els.count < limit, visited < 15000 {
      visited += 1
      var arr: CFArray?
      let tq = prof ? Date() : t0
      AXUIElementCopyMultipleAttributeValues(e, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &arr)
      if prof { let dt = Date().timeIntervalSince(tq) * 1000; profT += dt; if dt > 3 { profSlow.append(["ms": Int(dt), "r": str((arr as? [AnyObject])?.first) ?? "", "d": d]) } }
      let v = (arr as? [AnyObject]) ?? []
      func at(_ k: Int) -> AnyObject? { k < v.count ? unwrap(v[k]) : nil }
      let role = str(at(0)) ?? ""
      if role.hasPrefix("AXMenuBar") { continue }
      var me = par
      if (d == 0 && forceRoot) || keepRoles.contains(role) {
        var o: [String: Any] = ["i": base + els.count, "r": role, "p": par]
        if let s = str(at(1)), !s.isEmpty, s != "AXUnknown" { o["s"] = s }
        var tx = ""
        if role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox" || role == "AXSearchField" || role == "AXHeading" || role == "AXCode" {
          tx = str(at(2)) ?? ""
        }
        let isInput = ["AXTextArea", "AXTextField", "AXComboBox", "AXSearchField"].contains(role)
        if isInput {
          let lb = str(at(3)) ?? str(at(4)) ?? ""
          if !lb.isEmpty { o["lb"] = String(lb.prefix(80)) }
        } else {
          if tx.isEmpty { tx = str(at(3)) ?? "" }
          if tx.isEmpty { tx = str(at(4)) ?? "" }
        }
        if !tx.isEmpty { o["t"] = String(tx.prefix(4000)) }
        if let ph = str(at(8)), !ph.isEmpty { o["ph"] = String(ph.prefix(80)) }
        if let cls = unwrap(at(9)) as? [String], !cls.isEmpty { o["c"] = String(cls.joined(separator: " ").prefix(400)) }
        if let id = str(at(13)), !id.isEmpty { o["id"] = String(id.prefix(60)) }
        if let p = at(5), let s = at(6), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() {
          var pt = CGPoint.zero, sz = CGSize.zero
          AXValueGetValue(p as! AXValue, .cgPoint, &pt); AXValueGetValue(s as! AXValue, .cgSize, &sz)
          o["f"] = [Int(pt.x.rounded()), Int(pt.y.rounded()), Int(sz.width.rounded()), Int(sz.height.rounded())]
        }
        if (unwrap(at(10)) as? NSNumber)?.boolValue == true { o["foc"] = true }
        if (unwrap(at(11)) as? NSNumber)?.boolValue == true { o["sel"] = true }
        if (unwrap(at(12)) as? NSNumber)?.boolValue == false { o["off"] = true }
        // Preserve AXURL on images/links for structured rich-media extraction.
        if role == "AXImage" || role == "AXLink" {
          if let u = attr(e, "AXURL") {
            let us = CFGetTypeID(u) == CFURLGetTypeID() ? (u as! URL).absoluteString : ((u as? String) ?? "")
            if us.hasPrefix("data:") {
              var h: UInt64 = 0xcbf29ce484222325
              for b in us.utf8 { h = (h ^ UInt64(b)) &* 0x100000001b3 }
              let head = us.prefix(while: { $0 != "," && $0 != ";" })
              o["u"] = "\(head)#\(us.utf8.count)-\(String(h, radix: 36))"
            } else if !us.isEmpty { o["u"] = String(us.prefix(1000)) }
          }
        }
        if role == "AXMenuItem" {
          if let mk = str(at(14)), !mk.isEmpty { o["chk"] = true } else if (unwrap(at(2)) as? NSNumber)?.intValue == 1 { o["chk"] = true }
          if (unwrap(at(15)) as? NSNumber)?.boolValue == true { o["sub"] = true }
        }
        if ["AXTextArea", "AXTextField", "AXComboBox", "AXSearchField"].contains(role) {
          var st: DarwinBoolean = false; AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &st)
          if st.boolValue { o["set"] = true }
        }
        me = base + els.count
        out.append(o); els.append(e)
      }
      if d < maxDepth, let kids = at(7) as? [AXUIElement] {
        for k in kids.reversed() { stack.append((k, d + 1, me)) }
      }
    }
    return (out, els, visited)
    }
    if let roots = req["roots"] as? [NSNumber] {
      guard let snap = snapFor(pid, req) else { return ["ok": false, "error": "stale gen"] }
      let anchors = (req["anchors"] as? [NSNumber])?.map { $0.intValue } ?? []
      var trees: [[String: Any]] = [], all = snap
      for (k, r) in roots.prefix(4).enumerated() {
        let ri = r.intValue, ai = k < anchors.count ? anchors[k] : -1
        guard ri >= 0, ri < snap.count, (text(snap[ri], kAXRoleAttribute) ?? "") != "" else { trees.append(["root": ri, "ok": false]); continue }
        if ai < 0 {
          let (o, es, _) = walk(snap[ri], maxN, base: all.count, rootPar: -1, forceRoot: true)
          all += es
          trees.append(["root": ri, "ok": true, "nodes": o])
          continue
        }
        let tk = Date()
        guard ai < snap.count, let kids = attr(snap[ri], kAXChildrenAttribute) as? [AXUIElement],
              let start = kids.firstIndex(where: { CFEqual($0, snap[ai]) }) else { trees.append(["root": ri, "anchor": ai, "ok": false, "moved": true]); continue }
        if prof { profSlow.append(["kids_ms": Int(Date().timeIntervalSince(tk) * 1000), "n": kids.count, "pre_ms": Int(tk.timeIntervalSince(t0) * 1000)]) }
        var o: [[String: Any]] = []
        for kid in kids[start...] {
          if all.count - snap.count >= maxN { break }
          let (ko, es, _) = walk(kid, maxN, base: all.count, rootPar: ri, forceRoot: false)
          o += ko; all += es
        }
        trees.append(["root": ri, "anchor": ai, "ok": true, "nodes": o])
      }
      let tw = Date()
      let gen = keepSnap(pid, all)
      let wi = winInfo(w)
      if prof { profSlow.append(["walk_end_ms": Int(tw.timeIntervalSince(t0) * 1000), "win_ms": Int(Date().timeIntervalSince(tw) * 1000)]) }
      var res: [String: Any] = ["ok": true, "window": wi, "trees": trees, "gen": gen, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
      if prof { res["prof"] = ["copy_ms": Int(profT), "slow": Array(profSlow.prefix(20))] }
      return res
    }
    let (out, els, visited) = walk(w, maxN)
    let gen = keepSnap(pid, els)
    var res: [String: Any] = ["ok": true, "window": winInfo(w), "nodes": out, "visited": visited, "gen": gen, "ms": Int(Date().timeIntervalSince(t0) * 1000), "capped": els.count >= maxN]
    if prof { res["prof"] = ["copy_ms": Int(profT), "slow": Array(profSlow.prefix(20))] }
    return res
  case "url":
    guard let ui = (req["i"] as? NSNumber)?.intValue, let snap = snapFor(pid, req), ui >= 0, ui < snap.count else {
      return ["ok": false, "stale_target": true, "error": "stale or unknown element index; read the tree again"]
    }
    guard let u = attr(snap[ui], "AXURL") else { return ["ok": false, "error": "no url"] }
    let us = CFGetTypeID(u) == CFURLGetTypeID() ? (u as! URL).absoluteString : ((u as? String) ?? "")
    return us.isEmpty ? ["ok": false, "error": "no url"] : ["ok": true, "url": String(us.prefix(40_000_000))]
  case "inputs":
    let app = appEl(pid)
    if wakeAX(app) { usleep(300_000) }
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else {
      return ["ok": false, "error": "no window"]
    }
    let found = findInputs(w, limit: (req["max"] as? NSNumber)?.intValue ?? 30)
    var out: [[String: Any]] = []
    for (k, e) in found.enumerated() {
      var o: [String: Any] = ["i": k, "role": text(e, kAXRoleAttribute) ?? ""]
      if let sr = text(e, kAXSubroleAttribute), !sr.isEmpty { o["subrole"] = sr }
      if let l = text(e, "AXPlaceholderValue") ?? label(e), !l.isEmpty { o["label"] = String(l.prefix(80)) }
      if bool(e, kAXFocusedAttribute) == true { o["focused"] = true }
      if bool(e, kAXEnabledAttribute) == false { o["enabled"] = false }
      if let f = frame(e) { o["frame"] = f }
      if let u = webURL(e), u.hasPrefix("http") { o["url"] = u }
      out.append(o)
    }
    let gen = keepSnap(pid, found)
    return ["ok": true, "window": winInfo(w), "elements": out, "gen": gen]
  case "press", "set", "insert":
    guard let i = (req["i"] as? NSNumber)?.intValue, let els = snapFor(pid, req), i >= 0, i < els.count else {
      return ["ok": false, "stale_target": true, "error": "stale or unknown element index; read the tree again"]
    }
    let e = els[i]
    if cmd == "press" {
      let action = (req["action"] as? String) ?? (kAXPressAction as String)
      if action == "focus" {
        let r = AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return r == .success ? ["ok": true] : ["ok": false, "error": "AXFocused not settable (\(r.rawValue))"]
      }
      if action == kAXPressAction as String {
        // v2.1: On NSOutlineView / NSTableView / SwiftUI sidebar rows (System Settings, Notes, Finder, Mail...),
        // AXPress on an inner AXStaticText returns .success as a NO-OP without selecting the row!
        // Check if this element or an enclosing AXRow/AXOutlineRow supports AXSelected and select it directly (0 focus steal).
        let er = text(e, kAXRoleAttribute) ?? ""
        if ["AXStaticText", "AXCell", "AXRow", "AXOutlineRow", "AXImage", "AXGroup"].contains(er) {
          var cur: AXUIElement? = e
          for step in 0..<4 {
            guard let node = cur else { break }
            let nr = text(node, kAXRoleAttribute) ?? ""
            if ["AXRow", "AXOutlineRow"].contains(nr) {
              var settable: DarwinBoolean = false
              if AXUIElementIsAttributeSettable(node, kAXSelectedAttribute as CFString, &settable) == .success && settable.boolValue {
                if AXUIElementSetAttributeValue(node, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
                  return ["ok": true, "via": "AXSelected(\(nr))"]
                }
              }
            }
            if step < 3, let pv = attr(node, kAXParentAttribute), CFGetTypeID(pv) == AXUIElementGetTypeID() {
              cur = (pv as! AXUIElement)
            } else { break }
          }
        }
      }
      var r = AXUIElementPerformAction(e, action as CFString)
      if r != .success && action == kAXPressAction as String { r = AXUIElementPerformAction(e, kAXConfirmAction as CFString) }
      if r != .success && action == kAXPressAction as String {
        var cur: AXUIElement? = e
        for _ in 0..<4 {
          if let pv = cur.flatMap({ attr($0, kAXParentAttribute) }), CFGetTypeID(pv) == AXUIElementGetTypeID() {
            let anc = pv as! AXUIElement
            let ar = text(anc, kAXRoleAttribute) ?? ""
            if ["AXButton", "AXCell", "AXRow", "AXLink", "AXMenuItem"].contains(ar) {
              if AXUIElementPerformAction(anc, kAXPressAction as CFString) == .success {
                return ["ok": true, "via": "AXPress(\(ar))"]
              }
            }
            cur = anc
          } else { break }
        }
      }
      return r == .success ? ["ok": true] : ["ok": false, "error": "AX action failed (\(r.rawValue))"]
    }
    let value = req["value"] as? String ?? ""
    if cmd == "set" {
      let r = AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, value as CFString)
      return r == .success ? ["ok": true, "value": text(e, kAXValueAttribute) ?? ""] : ["ok": false, "error": "AXValue not settable (\(r.rawValue))"]
    }
    AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let r = AXUIElementSetAttributeValue(e, kAXSelectedTextAttribute as CFString, value as CFString)
    return r == .success ? ["ok": true, "value": String((text(e, kAXValueAttribute) ?? "").suffix(200))] : ["ok": false, "error": "insert failed (\(r.rawValue))"]

  case "win":
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else {
      return ["ok": false, "error": "no window"]
    }
    let action = req["action"] as? String ?? ""
    var r: AXError = .success
    switch action {
    case "minimize": r = AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    case "unminimize": r = AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    case "raise": r = AXUIElementPerformAction(w, kAXRaiseAction as CFString)
    case "fullscreen_on": r = AXUIElementSetAttributeValue(w, "AXFullScreen" as CFString, kCFBooleanTrue)
    case "fullscreen_off": r = AXUIElementSetAttributeValue(w, "AXFullScreen" as CFString, kCFBooleanFalse)
    case "frame":
      var pt = CGPoint(x: (req["x"] as? NSNumber)?.doubleValue ?? 0, y: (req["y"] as? NSNumber)?.doubleValue ?? 0)
      var sz = CGSize(width: (req["width"] as? NSNumber)?.doubleValue ?? 800, height: (req["height"] as? NSNumber)?.doubleValue ?? 600)
      if let s = AXValueCreate(.cgSize, &sz) { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, s) }
      if let p = AXValueCreate(.cgPoint, &pt) { r = AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, p) }
      if let s = AXValueCreate(.cgSize, &sz) { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, s) }
    default: return ["ok": false, "error": "unknown window action \(action)"]
    }
    return r == .success ? ["ok": true, "window": winInfo(w)] : ["ok": false, "error": "AX \(action) failed (\(r.rawValue))", "window": winInfo(w)]

  case "xpc_panels":
    // Universal macOS XPC Open/Save file dialog & OS security prompt inspector (0 focus steal, read-only!)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var panels: [[String: Any]] = []
    var seenPids = Set<Int32>()
    for w in list {
      let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
      let ownerPid = Int32((w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0)
      let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
      guard ownerPid > 0, alpha > 0.05, !seenPids.contains(ownerPid),
            XPC_PANEL_OWNERS.contains(ownerName) || ownerName.lowercased().contains("openandsavepanel"),
            let b = w[kCGWindowBounds as String] as? NSDictionary,
            let r = CGRect(dictionaryRepresentation: b as CFDictionary),
            r.width > 120 && r.height > 80 else { continue }
      seenPids.insert(ownerPid)
      var pEls: [[String: Any]] = []
      var axEls: [AXUIElement] = []
      var pTexts: [String] = []
      if let pw = windows(ownerPid).first {
        var st: [(AXUIElement, Int)] = [(pw, 0)]
        var vis = 0
        while let (e, d) = st.popLast(), pEls.count < 160, vis < 1200 {
          vis += 1
          let role = text(e, kAXRoleAttribute) ?? ""
          if role.hasPrefix("AXMenuBar") { continue }
          let lab = label(e)
          let val = text(e, kAXValueAttribute)
          if (role == "AXStaticText" || role == "AXHeading"), let s = val ?? lab, !s.isEmpty, pTexts.count < 60 { pTexts.append(String(s.prefix(120))) }
          var acts: CFArray?; AXUIElementCopyActionNames(e, &acts)
          let actions = (acts as? [String]) ?? []
          let settable: Bool = { var s: DarwinBoolean = false; AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &s); return s.boolValue }()
          if d == 0 || !actions.isEmpty || settable || ["AXTextField", "AXComboBox", "AXButton", "AXOutline", "AXRow"].contains(role) {
            var o: [String: Any] = ["i": pEls.count, "role": role]
            if let lab = lab { o["label"] = lab }
            if let v = val, !v.isEmpty { o["value"] = String(v.prefix(80)) }
            if let f = frame(e) { o["frame"] = f }
            pEls.append(o); axEls.append(e)
          }
          if d < 24, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] {
            for k in kids.reversed() { st.append((k, d + 1)) }
          }
        }
      }
      let gen = axEls.isEmpty ? 0 : keepSnap(ownerPid, axEls)
      panels.append([
        "owner": ownerName,
        "pid": Int(ownerPid),
        "window_id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
        "frame": ["x": Double(r.minX), "y": Double(r.minY), "w": Double(r.width), "h": Double(r.height)],
        "elements": pEls,
        "texts": pTexts,
        "gen": gen
      ])
    }
    return ["ok": true, "panels": panels, "security_dialogs": activeSecurityDialogs()]

  case "key":
    let keys = (req["keys"] as? [String]) ?? [(req["key"] as? String) ?? ""]
    let route = req["route"] as? String ?? "pid"
    let holdMs = max(0, min((req["hold_ms"] as? NSNumber)?.intValue ?? 0, 5_000))
    var flags: CGEventFlags = [], main: String? = nil
    for k in keys { let l = k.lowercased().trimmingCharacters(in: .whitespaces); if let f = MODS[l] { flags.insert(f) } else if !l.isEmpty { main = l } }
    guard let m = main, let code = KEYCODES[m] else { return ["ok": false, "error": "unknown key \(main ?? "(none)")"] }
    let times = max(1, min((req["times"] as? NSNumber)?.intValue ?? 1, 50))
    for _ in 0..<times {
      if holdMs > 0 {
        guard let d = CGEvent(keyboardEventSource: SRC, virtualKey: code, keyDown: true),
              let u = CGEvent(keyboardEventSource: SRC, virtualKey: code, keyDown: false) else {
          return ["ok": false, "error": "could not create key event"]
        }
        d.flags = flags; u.flags = flags
        post(d, pid, route)
        usleep(useconds_t(holdMs * 1000))
        post(u, pid, route)
        usleep(6_000)
      } else {
        if !pressKey(code, flags, pid, route) { return ["ok": false, "error": "could not create key event"] }
      }
    }
    return ["ok": true, "route": route, "hold_ms": holdMs]
  case "text":
    let str = req["text"] as? String ?? ""
    let route = req["route"] as? String ?? "pid"
    // Line breaks inside typed text never emit bare Return (bare Return sends messages in chat apps).
    var nlFlags: CGEventFlags = [], nlCode: CGKeyCode = 36
    for k in (req["newline"] as? [String]) ?? ["shift", "return"] {
      let l = k.lowercased().trimmingCharacters(in: .whitespaces)
      if let f = MODS[l] { nlFlags.insert(f) } else if let c = KEYCODES[l] { nlCode = c }
    }
    if nlFlags.isEmpty { nlFlags.insert(.maskShift) }
    var n = 0
    for ch in str {
      if ch == "\n" || ch == "\r\n" || ch == "\r" { _ = pressKey(nlCode, nlFlags, pid, route); n += 1; continue }
      if ch == "\t" { _ = pressKey(48, [], pid, route); n += 1; continue }
      let units = Array(String(ch).utf16)
      guard let d = CGEvent(keyboardEventSource: SRC, virtualKey: 0, keyDown: true),
            let u = CGEvent(keyboardEventSource: SRC, virtualKey: 0, keyDown: false) else { return ["ok": false, "error": "could not create text event"] }
      d.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      u.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      post(d, pid, route); usleep(3_000); post(u, pid, route); usleep(3_000)
      n += 1
    }
    return ["ok": true, "route": route, "chars": n]
  case "mouse":
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    let pt = CGPoint(x: x, y: y)
    let right = (req["button"] as? String) == "right"
    let clicks = max(1, min((req["clicks"] as? NSNumber)?.intValue ?? 1, 3))
    let route = req["route"] as? String ?? "pid"
    let wid = (req["window_id"] as? NSNumber)?.intValue ?? 0
    let holdMs = max(0, min((req["hold_ms"] as? NSNumber)?.intValue ?? 0, 5_000))
    let expectedPid = Int32((req["expected_pid"] as? NSNumber)?.intValue ?? 0)
    if route == "hid", let guardErr = checkHidTargetSafety(pt, expectedPid: expectedPid) {
      return guardErr
    }
    var flags: CGEventFlags = []
    for k in (req["modifiers"] as? [String]) ?? [] { if let f = MODS[k.lowercased()] { flags.insert(f) } }
    let before = cursorNow()
    if route == "hid", let mv = mouseEvent(.mouseMoved, pt, .left, 0, 0, []) { mv.post(tap: .cghidEventTap); usleep(35_000) }
    if req["hover"] as? Bool == true { return ["ok": true, "route": route, "hover": true] }
    var interrupted = false
    for c in 1...clicks {
      guard let d = mouseEvent(right ? .rightMouseDown : .leftMouseDown, pt, right ? .right : .left, wid, Int64(c), flags),
            let u = mouseEvent(right ? .rightMouseUp : .leftMouseUp, pt, right ? .right : .left, wid, Int64(c), flags) else {
        return ["ok": false, "error": "could not create mouse event"]
      }
      post(d, pid, route)
      if holdMs > 0 {
        let slices = max(1, holdMs / 25)
        for _ in 0..<slices {
          usleep(25_000)
          if route == "hid" && hypot(cursorNow().x - pt.x, cursorNow().y - pt.y) > 38.0 {
            interrupted = true
            break
          }
        }
      } else {
        usleep(25_000)
      }
      post(u, pid, route)
      if interrupted { break }
      usleep(35_000)
    }
    if interrupted {
      return ["ok": false, "route": route, "user_interrupted": true, "error": "user moved mouse during hold — yielded cursor immediately"]
    }
    if route == "hid" && req["restore"] as? Bool != false {
      usleep(50_000)
      let cur = cursorNow()
      if hypot(cur.x - pt.x, cur.y - pt.y) > 38.0 {
        return ["ok": true, "route": route, "user_interrupted": true]
      }
      CGWarpMouseCursorPosition(before)
      CGAssociateMouseAndMouseCursorPosition(1)
    }
    var mOut: [String: Any] = ["ok": true, "route": route]
    if holdMs > 0 { mOut["hold_ms"] = holdMs }
    return mOut
  case "drag":
    guard let x1 = num(req, "x1"), let y1 = num(req, "y1"), let x2 = num(req, "x2"), let y2 = num(req, "y2") else {
      return ["ok": false, "error": "x1, y1, x2, y2 required"]
    }
    let route = req["route"] as? String ?? "hid"
    let wid = (req["window_id"] as? NSNumber)?.intValue ?? 0
    let expectedPid = Int32((req["expected_pid"] as? NSNumber)?.intValue ?? 0)
    let steps = max(4, min((req["steps"] as? NSNumber)?.intValue ?? 20, 80))
    let total = max(150.0, min(num(req, "duration_ms") ?? 400, 3000))
    var flags: CGEventFlags = []
    for k in (req["modifiers"] as? [String]) ?? [] { if let f = MODS[k.lowercased()] { flags.insert(f) } }
    let a = CGPoint(x: x1, y: y1), b = CGPoint(x: x2, y: y2)
    if route == "hid", let guardErr = checkHidTargetSafety(a, expectedPid: expectedPid) {
      return guardErr
    }
    let before = cursorNow()
    if route == "hid", let mv = mouseEvent(.mouseMoved, a, .left, 0, 0, []) { mv.post(tap: .cghidEventTap); usleep(40_000) }
    guard let down = mouseEvent(.leftMouseDown, a, .left, wid, 1, flags) else { return ["ok": false, "error": "could not create mouse event"] }
    post(down, pid, route); usleep(60_000)
    var lastPt = a
    var interrupted = false
    for i in 1...steps {
      if route == "hid" {
        let cur = cursorNow()
        if hypot(cur.x - lastPt.x, cur.y - lastPt.y) > 38.0 {
          interrupted = true
          break
        }
      }
      let t = Double(i) / Double(steps)
      let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
      if let e = mouseEvent(.leftMouseDragged, p, .left, wid, 1, flags) { post(e, pid, route) }
      lastPt = p
      usleep(useconds_t(total * 1000 / Double(steps)))
    }
    usleep(40_000)
    if let up = mouseEvent(.leftMouseUp, lastPt, .left, wid, 1, flags) { post(up, pid, route) }
    if route == "hid" && req["restore"] as? Bool != false && !interrupted {
      usleep(60_000)
      let cur = cursorNow()
      if hypot(cur.x - lastPt.x, cur.y - lastPt.y) <= 38.0 {
        CGWarpMouseCursorPosition(before)
        CGAssociateMouseAndMouseCursorPosition(1)
      }
    }
    if interrupted { return ["ok": false, "route": route, "user_interrupted": true, "error": "user moved mouse — yielded cursor immediately"] }
    return ["ok": true, "route": route]
  case "polyline":
    // Smooth multi-point stroke (1 continuous mouseDown -> mouseDragged* -> mouseUp) with real-time Human-Yield Kill-Switch!
    // If the user moves their mouse > 35px away from the last posted point, immediately releases mouseUp and returns user_interrupted:true!
    guard let rawPts = req["points"] as? [[Any]], rawPts.count >= 2 else {
      return ["ok": false, "error": "points array with >= 2 [x,y] pairs required"]
    }
    var pts: [CGPoint] = []
    for p in rawPts {
      if p.count >= 2, let px = (p[0] as? NSNumber)?.doubleValue, let py = (p[1] as? NSNumber)?.doubleValue {
        pts.append(CGPoint(x: px, y: py))
      }
    }
    guard pts.count >= 2 else { return ["ok": false, "error": "invalid points"] }
    let route = req["route"] as? String ?? "hid"
    let wid = (req["window_id"] as? NSNumber)?.intValue ?? 0
    let paceUs = useconds_t(max(2_000, min((req["pace_us"] as? NSNumber)?.intValue ?? 8_000, 40_000)))
    let restore = req["restore"] as? Bool ?? false
    let before = cursorNow()
    let p0 = pts[0]
    if route == "hid", let mv = mouseEvent(.mouseMoved, p0, .left, 0, 0, []) { mv.post(tap: .cghidEventTap); usleep(12_000) }
    guard let down = mouseEvent(.leftMouseDown, p0, .left, wid, 1, []) else { return ["ok": false, "error": "could not create mouseDown"] }
    post(down, pid, route); usleep(18_000)
    var lastPt = p0
    var interrupted = false
    for idx in 1..<pts.count {
      if route == "hid" {
        let cur = cursorNow()
        if hypot(cur.x - lastPt.x, cur.y - lastPt.y) > 38.0 {
          interrupted = true
          break
        }
      }
      let pt = pts[idx]
      if let e = mouseEvent(.leftMouseDragged, pt, .left, wid, 1, []) { post(e, pid, route) }
      lastPt = pt
      usleep(paceUs)
    }
    usleep(12_000)
    if let up = mouseEvent(.leftMouseUp, lastPt, .left, wid, 1, []) { post(up, pid, route) }
    if route == "hid" && restore && !interrupted { usleep(15_000); CGWarpMouseCursorPosition(before); CGAssociateMouseAndMouseCursorPosition(1) }
    if interrupted { return ["ok": false, "user_interrupted": true, "error": "user moved mouse — yielded cursor immediately"] }
    return ["ok": true, "route": route, "points": pts.count]
  case "scroll":
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    let dy = Int32(num(req, "dy") ?? 0), dx = Int32(num(req, "dx") ?? 0)
    let route = req["route"] as? String ?? "pid"
    let smooth = (req["smooth"] as? Bool) == true
    let wid = (req["window_id"] as? NSNumber)?.intValue ?? 0
    if smooth {
      let expectedPid = Int32((req["expected_pid"] as? NSNumber)?.intValue ?? 0)
      let steps = max(4, min((req["steps"] as? NSNumber)?.intValue ?? 12, 40))
      let totalMs = max(60.0, min(num(req, "duration_ms") ?? 240.0, 2000.0))
      let pt = CGPoint(x: x, y: y)
      if route == "hid", let guardErr = checkHidTargetSafety(pt, expectedPid: expectedPid) {
        return guardErr
      }
      let before = cursorNow()
      let evSrc: CGEventSource? = (route == "hid") ? nil : SRC
      if route == "hid", let mv = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        mv.post(tap: .cghidEventTap)
        usleep(25_000)
      }
      // Cosine bell-curve weights so scroll starts smoothly, peaks in middle, and decelerates cleanly
      var weights: [Double] = []
      var wSum = 0.0
      for i in 0..<steps {
        let u = (Double(i) + 0.5) / Double(steps)
        let w = 0.25 + 0.75 * sin(u * Double.pi)
        weights.append(w); wSum += w
      }
      var sentY: Int32 = 0, sentX: Int32 = 0
      var interrupted = false
      let stepUs = useconds_t((totalMs * 1000.0) / Double(steps))
      for i in 0..<steps {
        if route == "hid" {
          let cur = cursorNow()
          if hypot(cur.x - pt.x, cur.y - pt.y) > 38.0 {
            interrupted = true
            // Send clean scroll phase .ended (4) so remote/iOS view never hangs mid-gesture
            if let endEv = CGEvent(scrollWheelEvent2Source: evSrc, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: 0, wheel3: 0) {
              endEv.location = pt
              endEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
              endEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: 4)
              post(endEv, pid, route)
            }
            break
          }
        }
        let sdy: Int32 = (i == steps - 1) ? (dy - sentY) : Int32((Double(dy) * weights[i] / wSum).rounded())
        let sdx: Int32 = (i == steps - 1) ? (dx - sentX) : Int32((Double(dx) * weights[i] / wSum).rounded())
        sentY += sdy; sentX += sdx
        guard let e = CGEvent(scrollWheelEvent2Source: evSrc, units: .pixel, wheelCount: 2, wheel1: sdy, wheel2: sdx, wheel3: 0) else {
          return ["ok": false, "error": "could not create smooth scroll event"]
        }
        e.location = pt
        e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        let phase: Int64 = (i == 0) ? 1 : (i == steps - 1 ? 4 : 2) // 1=began, 2=changed, 4=ended
        e.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        // Only tag window-under-pointer on pid route; on real HID tap macOS WindowServer hit-tests natively
        // (forging fields 91/92 on HID tap can cause remote/Continuity surfaces to ignore smooth trackpad gestures!)
        if route != "hid" && wid > 0 {
          e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
          e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
        }
        post(e, pid, route)
        if i < steps - 1 { usleep(stepUs) }
      }
      if route == "hid" && req["restore"] as? Bool != false && !interrupted {
        usleep(25_000)
        let cur = cursorNow()
        if hypot(cur.x - pt.x, cur.y - pt.y) <= 38.0 {
          CGWarpMouseCursorPosition(before)
          CGAssociateMouseAndMouseCursorPosition(1)
        }
      }
      if interrupted { return ["ok": false, "route": route, "user_interrupted": true, "error": "user moved mouse — yielded cursor immediately"] }
      return ["ok": true, "route": route, "smooth": true, "pixels_y": Int(sentY), "pixels_x": Int(sentX), "steps": steps]
    }
    let units: CGScrollEventUnit = (req["units"] as? String) == "pixel" ? .pixel : .line
    guard let e = CGEvent(scrollWheelEvent2Source: SRC, units: units, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
      return ["ok": false, "error": "could not create scroll event"]
    }
    e.location = CGPoint(x: x, y: y)
    if wid > 0 {
      e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(wid))
      e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(wid))
    }
    post(e, pid, route)
    return ["ok": true, "route": route]
  case "setnum":
    guard let i = (req["i"] as? NSNumber)?.intValue, let els = snapFor(pid, req), i >= 0, i < els.count, let v = num(req, "value") else {
      return ["ok": false, "error": "i (from tree) and value required"]
    }
    let r = AXUIElementSetAttributeValue(els[i], kAXValueAttribute as CFString, NSNumber(value: v))
    return r == .success ? ["ok": true, "value": text(els[i], kAXValueAttribute) ?? ""] : ["ok": false, "error": "AXValue not settable (\(r.rawValue))"]
  case "getnum":
    guard let i = (req["i"] as? NSNumber)?.intValue, let els = snapFor(pid, req), i >= 0, i < els.count else { return ["ok": false, "stale_target": true, "error": "i (from tree) required; read the tree again"] }
    return ["ok": true, "value": (attr(els[i], kAXValueAttribute) as? NSNumber)?.doubleValue ?? -1]
  case "focused", "insertfocused":
    var fv: AnyObject?
    guard AXUIElementCopyAttributeValue(appEl(pid), kAXFocusedUIElementAttribute as CFString, &fv) == .success, let fe = fv,
          CFGetTypeID(fe) == AXUIElementGetTypeID() else { return ["ok": false, "error": "no focused field in this app"] }
    var f = fe as! AXUIElement
    if cmd == "focused", !["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"].contains(text(f, kAXRoleAttribute) ?? ""),
       let ea = attr(f, "AXHighestEditableAncestor") ?? attr(f, "AXEditableAncestor"), CFGetTypeID(ea) == AXUIElementGetTypeID() { f = ea as! AXUIElement }
    if cmd == "insertfocused" {
      let r = AXUIElementSetAttributeValue(f, kAXSelectedTextAttribute as CFString, (req["value"] as? String ?? "") as CFString)
      if r != .success { return ["ok": false, "error": "insert failed (\(r.rawValue))", "role": text(f, kAXRoleAttribute) ?? ""] }
    }
    let sub = text(f, kAXSubroleAttribute) ?? ""
    let secure = sub == "AXSecureTextField" || (text(f, kAXRoleAttribute) ?? "") == "AXSecureTextField"
    var fout: [String: Any] = ["ok": true, "role": text(f, kAXRoleAttribute) ?? "", "subrole": sub, "value": secure ? "" : String((text(f, kAXValueAttribute) ?? "").suffix(200))]
    if let fr = frame(f) { fout["frame"] = fr }   // Preserve focused element bounds for callers
    var up: AXUIElement? = f
    for _ in 0..<60 {
      guard let cur = up else { break }
      if (text(cur, kAXRoleAttribute) ?? "") == "AXWebArea" {
        if let u = attr(cur, "AXURL") {
          if CFGetTypeID(u) == CFURLGetTypeID() { fout["url"] = (u as! URL).absoluteString } else if let su = u as? String { fout["url"] = su }
        }
        break
      }
      if let pv = attr(cur, kAXParentAttribute), CFGetTypeID(pv) == AXUIElementGetTypeID() { up = (pv as! AXUIElement) } else { up = nil }
    }
    if let w = attr(f, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { fout["window_id"] = windowId(w as! AXUIElement) }
    return fout
  case "attention":
    // Inspect pending dialog/sheet and currently focused input control for the target app.
    let app = appEl(pid)
    if req["wake"] as? Bool == true, wakeAX(app) { usleep(200_000) }
    var o: [String: Any] = ["ok": true]
    var wv: AnyObject?
    if AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &wv) == .success, let we = wv,
       CFGetTypeID(we) == AXUIElementGetTypeID() {
      let w = we as! AXUIElement
      let kids = (attr(w, kAXChildrenAttribute) as? [AXUIElement]) ?? []
      o["window"] = ["window_id": windowId(w), "subrole": text(w, kAXSubroleAttribute) ?? "", "modal": bool(w, "AXModal") ?? false,
                     "sheet": kids.contains { text($0, kAXRoleAttribute) == "AXSheet" }] as [String: Any]
    }
    var fv: AnyObject?
    if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &fv) == .success, let fe = fv,
       CFGetTypeID(fe) == AXUIElementGetTypeID() {
      let f = fe as! AXUIElement
      var fo: [String: Any] = ["role": text(f, kAXRoleAttribute) ?? ""]
      if let sr = text(f, kAXSubroleAttribute), !sr.isEmpty {
        fo["subrole"] = sr
        if sr == "AXSecureTextField" { fo["len"] = (text(f, kAXValueAttribute) ?? "").count }
      }
      if let l = text(f, "AXPlaceholderValue") ?? label(f), !l.isEmpty { fo["label"] = String(l.prefix(80)) }
      if let n = (req["tail"] as? NSNumber)?.intValue, n > 0, let v = text(f, kAXValueAttribute) {
        var t = Substring(v)
        while let c = t.last, c.isWhitespace { t = t.dropLast() }
        fo["tail"] = String(t.suffix(min(n, 4000)))
      }
      o["focused"] = fo
    }
    return o
  case "shortcut":
    let keys = ((req["keys"] as? [String]) ?? []).map { $0.lowercased() }
    var cmdOn = false, mask = 0, main = ""
    for k in keys {
      switch k {
      case "cmd", "command", "meta": cmdOn = true
      case "shift": mask |= 1
      case "alt", "option", "opt": mask |= 2
      case "ctrl", "control": mask |= 4
      default: main = k
      }
    }
    if !cmdOn { mask |= 8 }
    guard !main.isEmpty else { return ["ok": false, "error": "no main key"] }
    let wantChar = main.count == 1 ? main.uppercased() : ""
    let wantCode = KEYCODES[main].map { Int($0) }
    var menuBarV: AnyObject?
    guard AXUIElementCopyAttributeValue(appEl(pid), kAXMenuBarAttribute as CFString, &menuBarV) == .success, let mbv = menuBarV,
          CFGetTypeID(mbv) == AXUIElementGetTypeID() else { return ["ok": false, "error": "this app has no menu bar to read"] }
    var queue: [(AXUIElement, Int, String)] = [(mbv as! AXUIElement, 0, "")]
    var seen = 0
    while !queue.isEmpty && seen < 3000 {
      let (e, d, path) = queue.removeFirst(); seen += 1
      let title = text(e, kAXTitleAttribute) ?? ""
      if d >= 2 && text(e, kAXRoleAttribute) == "AXMenuItem" {
        let ch = (text(e, "AXMenuItemCmdChar") ?? "").uppercased()
        let mods = (attr(e, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? -1
        let vk = (attr(e, "AXMenuItemCmdVirtualKey") as? NSNumber)?.intValue
        let hit = mods == mask && ((!wantChar.isEmpty && ch == wantChar) || (wantCode != nil && vk == wantCode && ch.isEmpty))
        if hit {
          let wasEnabled = bool(e, kAXEnabledAttribute) != false
          let r = AXUIElementPerformAction(e, kAXPressAction as CFString)
          return r == .success ? ["ok": true, "enabled": wasEnabled, "menu": path.isEmpty ? title : "\(path) › \(title)"] : ["ok": false, "error": "AX press failed (\(r.rawValue))"]
        }
      }
      if d < 6, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] {
        let p2 = d >= 1 && !title.isEmpty ? (path.isEmpty ? title : "\(path) › \(title)") : path
        for k in kids { queue.append((k, d + 1, p2)) }
      }
    }
    return ["ok": false, "error": "no menu item uses this shortcut", "not_found": true]
  case "menu":
    let path = ((req["path"] as? [String]) ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard !path.isEmpty else { return ["ok": false, "error": "path required"] }
    var menuBarV: AnyObject?
    guard AXUIElementCopyAttributeValue(appEl(pid), kAXMenuBarAttribute as CFString, &menuBarV) == .success, let mbv = menuBarV,
          CFGetTypeID(mbv) == AXUIElementGetTypeID() else { return ["ok": false, "error": "this app has no menu bar to read", "not_found": true] }
    func normMenu(_ s: String) -> String {
      s.replacingOccurrences(of: "…", with: "...").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
    func stripEllipsis(_ s: String) -> String {
      s.replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var container = mbv as! AXUIElement
    var matchedPath: [String] = []
    for (idx, seg) in path.enumerated() {
      let want = normMenu(seg)
      let wantBare = stripEllipsis(want)
      var kids = (attr(container, kAXChildrenAttribute) as? [AXUIElement]) ?? []
      if idx > 0 {
        if let sub = kids.first(where: { text($0, kAXRoleAttribute) == "AXMenu" }) {
          kids = (attr(sub, kAXChildrenAttribute) as? [AXUIElement]) ?? []
        }
      }
      var hit = kids.first(where: { normMenu(text($0, kAXTitleAttribute) ?? "") == want })
      if hit == nil {
        hit = kids.first(where: { stripEllipsis(normMenu(text($0, kAXTitleAttribute) ?? "")) == wantBare })
      }
      if hit == nil && !wantBare.isEmpty {
        hit = kids.first(where: { normMenu(text($0, kAXTitleAttribute) ?? "").hasPrefix(wantBare) })
      }
      guard let found = hit else {
        return ["ok": false, "error": "menu item not found: \(seg)", "not_found": true, "matched": matchedPath]
      }
      matchedPath.append(text(found, kAXTitleAttribute) ?? seg)
      container = found
    }
    let forceMenu = (req["force"] as? Bool) ?? false
    if !forceMenu && bool(container, kAXEnabledAttribute) == false {
      var res: [String: Any] = ["ok": false, "disabled": true, "menu": matchedPath.joined(separator: " › "), "error": "menu item disabled: \(matchedPath.joined(separator: " › "))"]
      if let ch = text(container, "AXMenuItemCmdChar"), !ch.isEmpty {
        let m = (attr(container, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0
        var ks: [String] = []
        if (m & 8) == 0 { ks.append("cmd") }
        if (m & 1) != 0 { ks.append("shift") }
        if (m & 2) != 0 { ks.append("alt") }
        if (m & 4) != 0 { ks.append("ctrl") }
        ks.append(ch.lowercased())
        res["shortcut"] = ks
      }
      return res
    }
    let r = AXUIElementPerformAction(container, kAXPressAction as CFString)
    return r == .success ? ["ok": true, "menu": matchedPath.joined(separator: " › ")] : ["ok": false, "error": "AX press failed (\(r.rawValue))"]
  case "wintext":
    let wid = (req["window_id"] as? NSNumber)?.intValue
    let app = appEl(pid)
    let woke = wakeAX(app)
    guard let w = findWindowAny(pid, wid, req["title"] as? String) else { return ["ok": false, "error": "window not found"] }
    var o = eyeWindowText(w, budgetMs: num(req, "budget_ms") ?? 400, maxNodes: Int(num(req, "max_nodes") ?? 3000), maxChars: Int(num(req, "max_chars") ?? 8000))
    if woke { o["waking"] = true }
    return o
  case "ocr":
    guard let owid = (req["window_id"] as? NSNumber)?.uint32Value, owid > 0 else { return ["ok": false, "error": "window_id required"] }
    var orect: CGRect? = nil
    if let r = req["rect"] as? [String: Any], let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
       let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue { orect = CGRect(x: x, y: y, width: w, height: h) }
    return eyeOCR(CGWindowID(owid), rect: orect, langs: (req["langs"] as? [String]) ?? ["vi", "en"], fast: req["fast"] as? Bool == true)
  case "winshot":
    guard let swid = (req["window_id"] as? NSNumber)?.uint32Value, swid > 0, let spath = req["path"] as? String else { return ["ok": false, "error": "window_id, path required"] }
    let smax = num(req, "max_px") ?? 1280
    var srect: CGRect? = nil
    if let r = req["rect"] as? [String: Any], let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
       let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue { srect = CGRect(x: x, y: y, width: w, height: h) }
    let ssem = DispatchSemaphore(value: 0)
    var sout: [String: Any] = ["ok": false, "error": "timeout"]
    Task {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let w = content.windows.first(where: { $0.windowID == swid }) else { sout = ["ok": false, "error": "window not capturable"]; ssem.signal(); return }
        let src = srect ?? CGRect(origin: .zero, size: w.frame.size)
        let k = min(2.0, smax / max(src.width, src.height))
        let cfg = SCStreamConfiguration(); cfg.showsCursor = false; cfg.sourceRect = src
        cfg.width = max(32, Int(src.width * k)); cfg.height = max(32, Int(src.height * k))
        let img = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: cfg)
        guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: spath) as CFURL, "public.jpeg" as CFString, 1, nil) else { sout = ["ok": false, "error": "cannot write"]; ssem.signal(); return }
        CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        sout = CGImageDestinationFinalize(dest) ? ["ok": true, "path": spath, "w": img.width, "h": img.height] : ["ok": false, "error": "jpeg failed"]
      } catch { sout = ["ok": false, "error": "capture failed: \(error.localizedDescription)".prefix(160).description] }
      ssem.signal()
    }
    if ssem.wait(timeout: .now() + 5) == .timedOut { return ["ok": false, "error": "capture timed out"] }
    return sout
  case "axreveal":
    guard let rx = num(req, "x"), let ry = num(req, "y") else { return ["ok": false, "error": "x, y required"] }
    let rdir = req["direction"] as? String ?? "down", rdist = num(req, "distance") ?? 400
    var rwin: CGRect? = nil
    if let wx = num(req, "wx"), let wy = num(req, "wy"), let ww = num(req, "ww"), let wh = num(req, "wh") { rwin = CGRect(x: wx, y: wy, width: ww, height: wh) }
    var rhv: AXUIElement?
    if AXUIElementCopyElementAtPosition(appEl(pid), Float(rx), Float(ry), &rhv) != .success || rhv == nil { return ["ok": false, "error": "nothing at that point"] }
    let rc = revealCandidates(rhv!, rdir, max(64, rdist * 0.25))
    if rc.isEmpty { return ["ok": false, "error": "no scroll container at that point"] }
    let rdry = req["dry"] as? Bool ?? false
    if rdry {
      var chain: [[String: Any]] = []
      var ce: AXUIElement? = rhv
      for _ in 0..<14 { guard let e = ce else { break }; var o: [String: Any] = ["role": text(e, kAXRoleAttribute) ?? ""]; if let r = rectOf(e) { o["frame"] = [Double(r.minX), Double(r.minY), Double(r.width), Double(r.height)] }; o["clips"] = clipsPastEdge(e, rdir, deep: true); var acts: CFArray?; AXUIElementCopyActionNames(e, &acts); o["actions"] = ((acts as? [String]) ?? []).filter { $0 != "AXShowMenu" && $0 != "AXPress" }; var ans: CFArray?; AXUIElementCopyAttributeNames(e, &ans); o["scroll_attrs"] = ((ans as? [String]) ?? []).filter { $0.lowercased().contains("scroll") || $0.contains("Visible") }; chain.append(o); ce = parentOf(e) }
      return ["ok": true, "dry": true, "chain": chain, "candidates": rc.map { c in [c.1, rectOf(c.0).map { [Double($0.minX), Double($0.minY), Double($0.width), Double($0.height)] } ?? []] as [Any] },
              "plans": rc.compactMap { revealIn($0.0, $0.1, rwin, rdir, rdist, rx, ry, true) }]
    }
    for (c, role) in rc {
      if var o = revealIn(c, role, rwin, rdir, rdist, rx, ry) {
        o["ok"] = true; o["via"] = "accessibility reveal"; o["tried"] = rc.count
        if (o["moved"] as? Double ?? 0) <= 0.5 { o["moved"] = 0; o["not_here"] = true }
        return o
      }
    }
    return ["ok": true, "moved": 0, "at_edge": true, "via": "accessibility reveal", "tried": rc.count]
  case "scrollat":
    guard let px = num(req, "x"), let py = num(req, "y") else { return ["ok": false, "error": "x, y required"] }
    let sto = req["to"] as? String ?? "down", spages = num(req, "pages") ?? 0.7
    var shv: AXUIElement?
    if AXUIElementCopyElementAtPosition(appEl(pid), Float(px), Float(py), &shv) != .success || shv == nil {
      _ = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(px), Float(py), &shv)
    }
    guard let shit = shv else { return ["ok": false, "error": "nothing at that point"] }
    var scur: AXUIElement? = shit
    var sdepth = 0
    while let el = scur, sdepth < 30 {
      sdepth += 1
      let role = text(el, kAXRoleAttribute) ?? ""
      if role == "AXWindow" || role == "AXApplication" { break }
      if role == "AXScrollArea", let bar = vbar(el), let before = (attr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue {
        let af = frame(el) ?? [:], ah = af["h"] ?? 0
        let contentH = children(el).filter { text($0, kAXRoleAttribute) != "AXScrollBar" }.compactMap { frame($0)?["h"] }.max() ?? 0
        let frac = contentH > ah + 1 ? (ah * spages) / (contentH - ah) : 0.1 * spages
        let target = sto == "top" ? 0.0 : sto == "bottom" ? 1.0 : min(1.0, max(0.0, before + (sto == "up" ? -frac : frac)))
        if AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: target)) == .success {
          usleep(20_000)
          let after = (attr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue ?? before
          return ["ok": true, "via": "scroll bar", "moved": abs(after - before) > 0.0001, "at_edge": abs(after - before) <= 0.0001, "depth": sdepth]
        }
      }
      if let f = frame(el), let fy = f["y"], let fh = f["h"], fh > 80 {
        let top = fy, bot = fy + fh
        let kf: [(AXUIElement, Double, Double)] = children(el).compactMap { k in guard let r = frame(k), let y = r["y"], let h = r["h"], h > 0 else { return nil }; return (k, y, h) }
        let below = kf.filter { $0.1 >= bot - 2 }, above = kf.filter { $0.1 + $0.2 <= top + 2 }
        if kf.count >= 3 && (!below.isEmpty || !above.isEmpty) {
          var pick: (AXUIElement, Double, Double)? = nil
          switch sto {
          case "bottom": pick = below.max(by: { $0.1 < $1.1 })
          case "top": pick = above.min(by: { $0.1 < $1.1 })
          case "up":
            let near = above.filter { $0.1 >= top - fh * spages }
            pick = near.min(by: { $0.1 < $1.1 }) ?? above.max(by: { $0.1 < $1.1 })
          default:
            let near = below.filter { $0.1 + $0.2 <= bot + fh * spages }
            pick = near.max(by: { $0.1 < $1.1 }) ?? below.min(by: { $0.1 < $1.1 })
          }
          if let p = pick {
            let mark = kf.first(where: { $0.1 >= top && $0.1 < bot })?.0 ?? p.0
            let y0 = frame(mark)?["y"] ?? 0
            AXUIElementPerformAction(p.0, "AXScrollToVisible" as CFString)
            usleep(120_000)
            let y1 = frame(mark)?["y"] ?? y0
            return ["ok": true, "via": "scroll to item", "moved": abs(y1 - y0) > 1, "depth": sdepth, "role": role]
          }
          if sto == "down" || sto == "bottom" ? below.isEmpty : above.isEmpty { return ["ok": true, "via": "scroll to item", "moved": false, "at_edge": true, "depth": sdepth] }
        }
      }
      scur = parentOf(el)
    }
    return ["ok": false, "error": "no scrollable area at that point"]
  case "menus", "menupress":
    var mbv2: AnyObject?
    guard AXUIElementCopyAttributeValue(appEl(pid), kAXMenuBarAttribute as CFString, &mbv2) == .success, let mb2 = mbv2,
          CFGetTypeID(mb2) == AXUIElementGetTypeID() else { return ["ok": false, "error": "this app has no menu bar to read"] }
    let want = ((req["path"] as? [String]) ?? []).map { $0.lowercased() }
    if cmd == "menupress" && want.isEmpty { return ["ok": false, "error": "path required"] }
    var items: [[String: Any]] = []
    var mq: [(AXUIElement, Int, [String])] = [(mb2 as! AXUIElement, 0, [])]
    var mseen = 0
    while !mq.isEmpty && mseen < 4000 {
      let (e, d, path) = mq.removeFirst(); mseen += 1
      let title = text(e, kAXTitleAttribute) ?? ""
      if d >= 2 && text(e, kAXRoleAttribute) == "AXMenuItem" && !title.isEmpty {
        let p = path + [title]
        if cmd == "menupress" {
          if p.map({ $0.lowercased() }) == want {
            let enabled = bool(e, kAXEnabledAttribute) != false
            if !enabled { return ["ok": false, "error": "this menu item is turned off right now", "disabled": true] }
            let r = AXUIElementPerformAction(e, kAXPressAction as CFString)
            return r == .success ? ["ok": true, "menu": p.joined(separator: " › ")] : ["ok": false, "error": "AX press failed (\(r.rawValue))"]
          }
        } else if items.count < 600 {
          var o: [String: Any] = ["path": p, "enabled": bool(e, kAXEnabledAttribute) != false]
          let ch = text(e, "AXMenuItemCmdChar") ?? ""
          if !ch.isEmpty { o["key"] = ch; o["mods"] = (attr(e, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0 }
          items.append(o)
        }
      }
      if d < 4, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] {
        let p2 = d >= 1 && !title.isEmpty ? path + [title] : path
        for k in kids { mq.append((k, d + 1, p2)) }
      }
    }
    return cmd == "menupress" ? ["ok": false, "error": "no such menu item", "not_found": true] : ["ok": true, "items": items]
  case "activate":
    // Activate target app (and raise window_id) for brief HID leases and snap-back restoration.
    guard let app = NSRunningApplication(processIdentifier: pid) else { return ["ok": false, "error": "no app with pid \(pid)"] }
    if app.isHidden { app.unhide() }
    var ok = app.activate(options: [.activateAllWindows])
    if let wid = (req["window_id"] as? NSNumber)?.intValue, wid > 0, let w = windows(pid).first(where: { windowId($0) == wid }) {
      AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
      AXUIElementPerformAction(w, kAXRaiseAction as CFString)
    }
    // v2.1: Set AXFrontmost immediately + tight 8ms poll (completes in ~20-35ms instead of blind 250ms usleep!)
    let ae = appEl(pid)
    AXUIElementSetAttributeValue(ae, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    ok = false
    for _ in 0..<12 {
      if bool(ae, kAXFrontmostAttribute) == true { ok = true; break }
      usleep(8_000)
    }
    return ["ok": ok]
  case "button":
    // Direct HID pointer event at a screen coordinate.
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    let pt = CGPoint(x: x, y: y)
    let right = (req["button"] as? String) == "right"
    let state = req["state"] as? String ?? "click"
    let cs = Int64(max(1, min((req["click_state"] as? NSNumber)?.intValue ?? 1, 3)))
    var flags: CGEventFlags = []
    for k in (req["modifiers"] as? [String]) ?? [] { if let f = MODS[k.lowercased()] { flags.insert(f) } }
    let btn: CGMouseButton = right ? .right : .left
    func send(_ t: CGEventType, _ f: CGEventFlags) -> Bool {
      guard let e = mouseEvent(t, pt, btn, 0, cs, f) else { return false }
      e.post(tap: .cghidEventTap)
      return true
    }
    var ok = true
    switch state {
    case "down":
      ok = send(.mouseMoved, [])
      usleep(10_000)
      ok = send(right ? .rightMouseDown : .leftMouseDown, flags) && ok
    case "drag":
      ok = send(right ? .rightMouseDragged : .leftMouseDragged, flags)
    case "up":
      ok = send(right ? .rightMouseUp : .leftMouseUp, flags)
    default:
      ok = send(.mouseMoved, [])
      usleep(15_000)
      ok = send(right ? .rightMouseDown : .leftMouseDown, flags) && ok
      usleep(25_000)
      ok = send(right ? .rightMouseUp : .leftMouseUp, flags) && ok
    }
    return ok ? ["ok": true] : ["ok": false, "error": "could not create mouse event"]
  case "move":
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    guard let mv = mouseEvent(.mouseMoved, CGPoint(x: x, y: y), .left, 0, 0, []) else { return ["ok": false, "error": "could not create move event"] }
    mv.post(tap: .cghidEventTap)
    return ["ok": true]
  case "zorder":
    let zl = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let zreg = Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map { Int($0.processIdentifier) })
    let zwant = Set(((req["pids"] as? [NSNumber]) ?? []).map { $0.intValue })
    var zout: [[String: Any]] = []
    var zi = 0
    for w in zl {
      let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
      let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
      let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
      guard layer == 0, alpha > 0.01, zreg.contains(owner), let b = w[kCGWindowBounds as String] as? NSDictionary,
            let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.width > 80, r.height > 80 else { continue }
      zi += 1
      if !zwant.isEmpty && !zwant.contains(owner) { continue }
      zout.append(["pid": owner, "window_id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0, "z": zi - 1,
                   "app": w[kCGWindowOwnerName as String] as? String ?? "", "title": String((w[kCGWindowName as String] as? String ?? "").prefix(80)),
                   "frame": ["x": Double(r.minX), "y": Double(r.minY), "w": Double(r.width), "h": Double(r.height)]])
    }
    return ["ok": true, "windows": zout]
  case "topat":
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    let top = topWindowAt(CGPoint(x: x, y: y))
    return ["ok": true, "pid": top.pid, "window_id": top.wid, "layer": top.layer]
  case "probe":
    guard let qx = num(req, "x"), let qy = num(req, "y") else { return ["ok": false, "error": "x, y required"] }
    var qv: AXUIElement?
    let qapp = appEl(pid); AXUIElementSetAttributeValue(qapp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    if AXUIElementCopyElementAtPosition(qapp, Float(qx), Float(qy), &qv) != .success || qv == nil || text(qv!, kAXRoleAttribute) == "AXMenuBar" {
      qv = nil; _ = AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(qx), Float(qy), &qv)
    }
    guard qv != nil else { return ["ok": false, "error": "nothing at that point"] }
    var qcur: AXUIElement? = qv
    var chain: [[String: Any]] = []
    var qd = 0
    while let el = qcur, qd < 40 {
      qd += 1
      var acts: CFArray?; AXUIElementCopyActionNames(el, &acts)
      let al = (acts as? [String]) ?? []
      var names: CFArray?; AXUIElementCopyAttributeNames(el, &names)
      let sn = ((names as? [String]) ?? []).filter { $0.lowercased().contains("scroll") }
      var o: [String: Any] = ["role": text(el, kAXRoleAttribute) ?? "", "sub": text(el, kAXSubroleAttribute) ?? "", "acts": al.filter { $0 != "AXShowMenu" }, "scrollattrs": sn]
      if let f = frame(el) { o["f"] = f }
      if let d = text(el, kAXDescriptionAttribute), !d.isEmpty { o["desc"] = String(d.prefix(30)) }
      if let dk = (req["dump"] as? NSNumber)?.intValue, dk == qd - 1 {
        var dq: [(AXUIElement, Int)] = [(el, 0)]; var items: [[String: Any]] = []
        while !dq.isEmpty && items.count < 400 {
          let (e, d) = dq.removeFirst()
          var it: [String: Any] = ["d": d, "r": text(e, kAXRoleAttribute) ?? ""]
          if let f = frame(e) { it["y"] = f["y"]; it["h"] = f["h"] }
          let t = text(e, kAXTitleAttribute) ?? text(e, kAXDescriptionAttribute) ?? text(e, kAXValueAttribute) ?? ""
          if !t.isEmpty { it["t"] = String(t.prefix(40)) }
          items.append(it)
          if d < 7 { for k in children(e) { dq.append((k, d + 1)) } }
        }
        return ["ok": true, "dump": items, "chain": chain]
      }
      chain.append(o)
      let role = o["role"] as? String ?? ""
      if role == "AXWindow" || role == "AXApplication" { break }
      qcur = parentOf(el)
    }
    return ["ok": true, "chain": chain]
  case "bgwheel":
    // Background wheel event via SkyLight without moving the user's cursor (works on Chromium/Electron).
    guard let x = num(req, "x"), let y = num(req, "y"), pid > 0, let bwid = (req["window_id"] as? NSNumber)?.intValue, bwid > 0 else {
      return ["ok": false, "error": "pid, window_id, x, y required"]
    }
    guard skyPost != nil, skyWinLoc != nil, skyField != nil else { return ["ok": false, "error": "this macOS has no per-app event posting", "unsupported": true] }
    guard let bf = cgWindowFrame(bwid) else { return ["ok": false, "error": "window not found"] }
    let bpt = CGPoint(x: x, y: y)
    if !bf.contains(bpt) { return ["ok": false, "error": "point is outside the window"] }
    let horiz = req["horizontal"] as? Bool == true
    let pxTotal = Int((num(req, "pixels") ?? (num(req, "lines") ?? 5) * 40).rounded())
    if pxTotal == 0 { return ["ok": false, "error": "pixels required"] }
    let pxSteps = max(1, min(80, (abs(pxTotal) + 59) / 60))
    // Isolated CGEventSource prevents interference with the user's physical trackpad gestures.
    let bsrc = CGEventSource(stateID: req["source"] as? String == "hid" ? .hidSystemState : .privateState)
    let home = cursorNow()
    if req["hover"] as? Bool != false {
      if let mv = CGEvent(mouseEventSource: bsrc, mouseType: .mouseMoved, mouseCursorPosition: bpt, mouseButton: .left) { _ = bgPointerPost(mv, pid: pid, wid: bwid, at: bpt, frame: bf) }
      usleep(UInt32(max(0, min(400, num(req, "hover_ms") ?? 150)) * 1000))
    }
    let units: CGScrollEventUnit = req["units"] as? String == "line" ? .line : .pixel
    var left = pxTotal
    for i in 0..<pxSteps {
      let per = Int32(left / (pxSteps - i)); left -= Int(per)
      // Normalize sign convention so positive pixels always scroll down consistently.
      let d: Int32 = -(units == .line ? (per > 0 ? 1 : -1) : per)
      guard let wh = CGEvent(scrollWheelEvent2Source: bsrc, units: units, wheelCount: 2, wheel1: horiz ? 0 : d, wheel2: horiz ? d : 0, wheel3: 0) else { continue }
      // Re-anchor window pointer position before each scroll tick so hover-only scroll containers respond.
      if req["hover"] as? Bool != false, let mv = CGEvent(mouseEventSource: bsrc, mouseType: .mouseMoved, mouseCursorPosition: bpt, mouseButton: .left) {
        _ = bgPointerPost(mv, pid: pid, wid: bwid, at: bpt, frame: bf)
      }
      _ = bgPointerPost(wh, pid: pid, wid: bwid, at: bpt, frame: bf)
      usleep(14_000)
    }
    let after = cursorNow()
    return ["ok": true, "pixels": pxTotal, "steps": pxSteps, "cursor_moved": abs(after.x - home.x) + abs(after.y - home.y) > 1,
            "cursor_before": [Int(home.x), Int(home.y)], "cursor_after": [Int(after.x), Int(after.y)], "at": [Int(bpt.x), Int(bpt.y)]]
  case "apps":
    let winPids = Set(((CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? [])
      .filter { ($0[kCGWindowLayer as String] as? Int ?? 1) == 0 }.compactMap { $0[kCGWindowOwnerPID as String] as? Int })
    return ["ok": true, "apps": NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular || ($0.activationPolicy == .accessory && winPids.contains(Int($0.processIdentifier))) }.map { a -> [String: Any] in
      ["name": a.localizedName ?? "", "bundle": a.bundleIdentifier ?? "", "pid": Int(a.processIdentifier), "active": a.isActive, "hidden": a.isHidden, "accessory": a.activationPolicy != .regular]
    }]
  case "front":
    guard let a = NSWorkspace.shared.frontmostApplication else { return ["ok": false, "error": "no front app"] }
    var o: [String: Any] = ["ok": true, "pid": Int(a.processIdentifier), "bundle": a.bundleIdentifier ?? "", "name": a.localizedName ?? ""]
    if let v = attr(appEl(a.processIdentifier), kAXFocusedWindowAttribute), CFGetTypeID(v) == AXUIElementGetTypeID() { o["window"] = winInfo(v as! AXUIElement) }
    return o
  case "screens":
    let ss = NSScreen.screens
    guard let H = ss.first?.frame.size.height else { return ["ok": false, "error": "no screens"] }
    return ["ok": true, "screens": ss.map { s -> [String: Any] in
      let f = s.frame, v = s.visibleFrame
      return ["name": s.localizedName, "x": Double(f.origin.x), "y": Double(H - f.origin.y - f.size.height), "w": Double(f.size.width), "h": Double(f.size.height),
              "vx": Double(v.origin.x), "vy": Double(H - v.origin.y - v.size.height), "vw": Double(v.size.width), "vh": Double(v.size.height)]
    }]
  case "axscroll":
    let wid = (req["window_id"] as? NSNumber)?.intValue
    guard let w = findWindowAny(pid, wid, req["title"] as? String) else { return ["ok": false, "error": "no window"] }
    guard let area = mainScrollArea(pid, w), let bar = vbar(area) else { return ["ok": false, "error": "no AX scroll bar in this window"] }
    guard let before = (attr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue else { return ["ok": false, "error": "scroll bar has no value"] }
    let to = req["to"] as? String ?? "down", pages = num(req, "pages") ?? 0.6
    let af = frame(area) ?? [:], ah = af["h"] ?? 0
    let contentH = children(area).filter { text($0, kAXRoleAttribute) != "AXScrollBar" }.compactMap { frame($0)?["h"] }.max() ?? 0
    let frac = contentH > ah + 1 ? (ah * pages) / (contentH - ah) : 0.1 * pages
    let target = to == "top" ? 0.0 : to == "bottom" ? 1.0 : to == "value" ? min(1.0, max(0.0, num(req, "value") ?? before)) : min(1.0, max(0.0, before + (to == "up" ? -frac : frac)))
    let r = AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: target))
    if r != .success { return ["ok": false, "error": "scroll bar not settable (\(r.rawValue))", "before": before] }
    usleep(15_000)
    let after = (attr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue ?? -1
    return ["ok": true, "before": before, "after": after, "moved": abs(after - before) > 0.0001, "content_h": contentH, "view_h": ah]
  case "place":
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else { return ["ok": false, "error": "no window"] }
    guard let tx = num(req, "x"), let ty = num(req, "y"), let tw = num(req, "width"), let th = num(req, "height") else {
      return ["ok": false, "error": "x, y, width, height required"]
    }
    let papp = appEl(pid)
    let eui = bool(papp, "AXEnhancedUserInterface") == true
    if eui { AXUIElementSetAttributeValue(papp, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse) }
    defer { if eui { AXUIElementSetAttributeValue(papp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) } }
    func cur() -> CGRect { let f = frame(w) ?? [:]; return CGRect(x: f["x"] ?? 0, y: f["y"] ?? 0, width: f["w"] ?? 0, height: f["h"] ?? 0) }
    func setPos(_ x: Double, _ y: Double) { var p = CGPoint(x: x, y: y); if let v = AXValueCreate(.cgPoint, &p) { AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, v) } }
    func setSize(_ a: Double, _ b: Double) { var z = CGSize(width: a, height: b); if let v = AXValueCreate(.cgSize, &z) { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, v) } }
    func settle(_ ms: Int, _ good: (CGRect) -> Bool) -> CGRect {
      var last = cur(), still = 0, waited = 0
      while waited < ms {
        if good(last) { return last }
        usleep(15_000); waited += 15
        let f = cur(); if f == last { still += 1; if still >= 3 { return f } } else { still = 0 }; last = f
      }
      return last
    }
    let near: (CGRect) -> Bool = { abs($0.origin.x - tx) < 40 && abs($0.origin.y - ty) < 60 }
    let sized: (CGRect) -> Bool = { abs($0.width - tw) < 4 && abs($0.height - th) < 4 }
    var steps: [String] = []
    let f0 = cur()
    if f0.width > tw + 1 || f0.height > th + 1 {
      let sw = min(f0.width, tw), sh = min(f0.height, th)
      setSize(sw, sh); _ = settle(400) { abs($0.width - sw) < 4 && abs($0.height - sh) < 4 }; steps.append("shrink")
    }
    setPos(tx, ty); var f = settle(400, near); steps.append("move")
    if !near(f) { setPos(tx, ty); f = settle(400, near); steps.append("move2") }
    if !sized(f) { setSize(tw, th); f = settle(400, sized); steps.append("size") }
    if !sized(f) {
      let ah = min(th, ty + th - Double(f.origin.y))
      if ah > 100 && abs(Double(f.height) - ah) >= 4 { setSize(tw, ah); f = settle(300) { abs($0.width - tw) < 4 && abs(Double($0.height) - ah) < 4 }; steps.append("size2") }
    }
    if !near(f) { setPos(tx, ty); f = settle(300, near); steps.append("move3") }
    let fr: [String: Double] = ["x": Double(f.origin.x), "y": Double(f.origin.y), "w": Double(f.width), "h": Double(f.height)]
    return ["ok": true, "landed": near(f), "sized": sized(f), "frame": fr,
            "from": ["x": Double(f0.origin.x), "y": Double(f0.origin.y), "w": Double(f0.width), "h": Double(f0.height)], "steps": steps]
  case "rows":
    let lapp = appEl(pid)
    if wakeAX(lapp) { usleep(250_000) }
    guard let w = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) else { return ["ok": false, "error": "no window"] }
    var listFound = mainList(w)
    if listFound == nil, askEUI(lapp, pid) {
      usleep(1_200_000)
      if let w2 = findWindowAny(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) { listFound = mainList(w2) }
    }
    guard let list = listFound else { return ["ok": false, "error": "no list in this window", "window": winInfo(w)] }
    let rs = rowsOf(list)
    listSnaps[pid] = rs
    var lo: [String: Any] = ["role": text(list, kAXRoleAttribute) ?? ""]
    if let l = label(list) { lo["label"] = l }
    if let f = frame(list) { lo["frame"] = f }
    if let c = intOf(attr(list, "AXARIARowCount")) { lo["ari_count"] = c }
    let maxN = (req["max"] as? NSNumber)?.intValue ?? 200
    return ["ok": true, "window": winInfo(w), "list": lo, "rows": rs.prefix(maxN).enumerated().map { rowInfo($0.element, $0.offset) }, "count": rs.count]
  case "rowgo", "rowpress":
    guard let i = (req["i"] as? NSNumber)?.intValue, let rs = listSnaps[pid], i >= 0, i < rs.count else {
      return ["ok": false, "error": "stale or unknown row; read rows again"]
    }
    let r = rs[i]
    if cmd == "rowgo" {
      let a = AXUIElementPerformAction(r, "AXScrollToVisible" as CFString)
      if req["select"] as? Bool == true { AXUIElementSetAttributeValue(r, kAXSelectedAttribute as CFString, kCFBooleanTrue) }
      usleep(30_000)
      var o = rowInfo(r, i); o["ok"] = a == .success; if a != .success { o["error"] = "scroll to visible failed (\(a.rawValue))" }
      return o
    }
    var btn: AXUIElement? = nil
    var stack: [(AXUIElement, Int)] = [(r, 0)], seen = 0
    while let (e, d) = stack.popLast(), seen < 80, btn == nil {
      seen += 1
      if text(e, kAXRoleAttribute) == "AXButton", let l = label(e), l.range(of: "^(Play|Phát|Phat)\\b", options: [.regularExpression, .caseInsensitive]) != nil { btn = e }
      if d < 8 { for c in children(e).reversed() { stack.append((c, d + 1)) } }
    }
    let target = btn ?? r
    AXUIElementPerformAction(r, "AXScrollToVisible" as CFString)
    let pr = AXUIElementPerformAction(target, kAXPressAction as CFString)
    return pr == .success ? ["ok": true, "pressed": btn != nil ? (label(btn!) ?? "play") : "row"] : ["ok": false, "error": "press failed (\(pr.rawValue))"]
  case "attrs":
    var e: AXUIElement? = nil
    if let i = (req["i"] as? NSNumber)?.intValue, let rs = listSnaps[pid], i >= 0, i < rs.count { e = rs[i] }
    else { e = findWindow(pid, (req["window_id"] as? NSNumber)?.intValue, req["title"] as? String) }
    guard let el = e else { return ["ok": false, "error": "no element"] }
    var names: CFArray?
    AXUIElementCopyAttributeNames(el, &names)
    var out: [String: String] = [:]
    for n in (names as? [String]) ?? [] {
      if let v = attr(el, n) { out[n] = String(String(describing: v).prefix(60)) } else { out[n] = "-" }
    }
    var acts: CFArray?
    AXUIElementCopyActionNames(el, &acts)
    return ["ok": true, "attrs": out, "actions": (acts as? [String]) ?? []]
  case "winsig":
    guard let wid = (req["window_id"] as? NSNumber)?.intValue, wid > 0 else { return ["ok": false, "error": "window_id required"] }
    var srect: CGRect? = nil
    if let r = req["rect"] as? [String: Any], let rx = num(r, "x"), let ry = num(r, "y"), let rw = num(r, "w"), let rh = num(r, "h"), rw > 4, rh > 4 { srect = CGRect(x: rx, y: ry, width: rw, height: rh) }
    return winSignature(CGWindowID(wid), max(8, min(64, (req["side"] as? NSNumber)?.intValue ?? 32)), srect, (req["sw"] as? NSNumber)?.intValue, (req["sh"] as? NSNumber)?.intValue)
  case "hitat":
    guard let x = num(req, "x"), let y = num(req, "y") else { return ["ok": false, "error": "x and y required"] }
    var hv: AXUIElement?
    let sysEl = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sysEl, 1.0)
    guard AXUIElementCopyElementAtPosition(sysEl, Float(x), Float(y), &hv) == .success, let hEl = hv else { return ["ok": true, "pid": 0, "field": NSNull()] }
    var hp: pid_t = 0
    AXUIElementGetPid(hEl, &hp)
    let INPUTS: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]
    var cur: AXUIElement? = hEl
    var found: AXUIElement? = nil
    for _ in 0..<12 {
      guard let c = cur else { break }
      if INPUTS.contains(text(c, kAXRoleAttribute) ?? "") { found = c; break }
      if let ea = attr(c, "AXHighestEditableAncestor") ?? attr(c, "AXEditableAncestor"), CFGetTypeID(ea) == AXUIElementGetTypeID() { found = (ea as! AXUIElement); break }
      guard let p = attr(c, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
      cur = (p as! AXUIElement)
    }
    if found == nil {
      func contains(_ e: AXUIElement) -> Bool { guard let fr = frame(e) else { return false }; return x >= fr["x"]! && x < fr["x"]! + fr["w"]! && y >= fr["y"]! && y < fr["y"]! + fr["h"]! }
      var anc: AXUIElement? = hEl
      var seen = 0
      for _ in 0..<4 {
        guard let a0 = anc, let p = attr(a0, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
        anc = (p as! AXUIElement)
        var queue: [(AXUIElement, Int)] = [(anc!, 0)]
        while !queue.isEmpty && found == nil && seen < 300 {
          let (e, d) = queue.removeFirst(); seen += 1
          if INPUTS.contains(text(e, kAXRoleAttribute) ?? "") && contains(e) { found = e; break }
          if d < 5, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] { for k in kids.prefix(40) where contains(k) || d < 2 { queue.append((k, d + 1)) } }
        }
        if found != nil { break }
      }
    }
    guard let fEl = found else { return ["ok": true, "pid": Int(hp), "field": NSNull(), "role": text(hEl, kAXRoleAttribute) ?? ""] }
    let fRole = text(fEl, kAXRoleAttribute) ?? "", fSub = text(fEl, kAXSubroleAttribute) ?? ""
    let fLabel = text(fEl, kAXDescriptionAttribute) ?? text(fEl, kAXTitleAttribute) ?? text(fEl, "AXPlaceholderValue") ?? ""
    var fo: [String: Any] = ["role": fRole, "subrole": fSub, "label": String(fLabel.prefix(60)),
                             "secure": fSub == "AXSecureTextField" || fRole == "AXSecureTextField"]
    if let fr = frame(fEl) { fo["frame"] = fr }
    var fWid = 0
    if let w = attr(fEl, kAXWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() { fWid = windowId(w as! AXUIElement) }
    fo["window_id"] = fWid
    return ["ok": true, "pid": Int(hp), "field": fo]
  case "pastetext":
    let pasteStr = req["text"] as? String ?? ""
    let pb = NSPasteboard.general
    let savedItems: [[(NSPasteboard.PasteboardType, Data)]] = (pb.pasteboardItems ?? []).map { it in
      it.types.compactMap { t in it.data(forType: t).map { (t, $0) } }
    }
    pb.clearContents()
    pb.setString(pasteStr, forType: .string)
    pb.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    let mark = pb.changeCount
    guard let vKey = KEYCODES["v"], pressKey(vKey, .maskCommand, 0, "hid") else { return ["ok": false, "error": "cannot press cmd+v"] }
    usleep(400_000)
    if pb.changeCount == mark {
      pb.clearContents()
      let back = savedItems.map { pairs -> NSPasteboardItem in let it = NSPasteboardItem(); for (t, d) in pairs { it.setData(d, forType: t) }; return it }
      if !back.isEmpty { pb.writeObjects(back) }
    }
    return ["ok": true]
  case "pastefiles":
    // Paste file attachment into active composer via NSPasteboard file URLs.
    let fpaths = (req["paths"] as? [String]) ?? []
    let furls = fpaths.map { URL(fileURLWithPath: $0) }.filter { FileManager.default.fileExists(atPath: $0.path) }
    if furls.isEmpty { return ["ok": false, "error": "no file"] }
    let fpb = NSPasteboard.general
    let fsaved: [[(NSPasteboard.PasteboardType, Data)]] = (fpb.pasteboardItems ?? []).map { it in
      it.types.compactMap { t in it.data(forType: t).map { (t, $0) } }
    }
    fpb.clearContents()
    let IMG_EXT: Set<String> = ["png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "tiff", "tif", "bmp"]
    var fobjs: [NSPasteboardWriting] = []
    for u in furls {
      let it = NSPasteboardItem()
      it.setString(u.absoluteString, forType: .fileURL)
      if IMG_EXT.contains(u.pathExtension.lowercased()), let img = NSImage(contentsOf: u), let tiff = img.tiffRepresentation,
         let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) { it.setData(png, forType: .png) }
      fobjs.append(it)
    }
    fpb.writeObjects(fobjs)
    let fmark = fpb.changeCount
    let froute = req["route"] as? String ?? "pid"
    guard let fvKey = KEYCODES["v"], pressKey(fvKey, .maskCommand, froute == "pid" ? pid : 0, froute) else { return ["ok": false, "error": "cannot press cmd+v"] }
    usleep(UInt32(max(200, min(3000, num(req, "hold_ms") ?? 700)) * 1000))
    if fpb.changeCount == fmark {
      fpb.clearContents()
      let back = fsaved.map { pairs -> NSPasteboardItem in let it = NSPasteboardItem(); for (t, d) in pairs { it.setData(d, forType: t) }; return it }
      if !back.isEmpty { fpb.writeObjects(back) }
    }
    return ["ok": true, "n": furls.count]
  case "onscreen":
    guard let wid = (req["window_id"] as? NSNumber)?.uint32Value, wid > 0 else { return ["ok": false, "error": "window_id required"] }
    let winfo = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]] ?? []
    return ["ok": true, "found": !winfo.isEmpty, "onscreen": (winfo.first?[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false]
  case "focusat":
    guard let fx = num(req, "x"), let fy = num(req, "y") else { return ["ok": false, "error": "x, y required"] }
    var fhv: AXUIElement?
    guard AXUIElementCopyElementAtPosition(appEl(pid), Float(fx), Float(fy), &fhv) == .success, let fhit = fhv else { return ["ok": false, "error": "nothing at that point"] }
    var fcur: AXUIElement? = fhit
    var ftgt: AXUIElement? = nil
    for _ in 0..<12 {
      guard let e = fcur else { break }
      let role = text(e, kAXRoleAttribute) ?? ""
      if ["AXWebArea", "AXWindow", "AXApplication", "AXTextArea", "AXTextField", "AXComboBox", "AXSearchField"].contains(role) { break }
      var st: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(e, kAXFocusedAttribute as CFString, &st) == .success, st.boolValue { ftgt = e; break }
      fcur = parentOf(e)
    }
    guard let fel = ftgt else { return ["ok": false, "error": "nothing focusable at that point"] }
    if savedFocus[pid] == nil, let pf = attr(appEl(pid), kAXFocusedUIElementAttribute), CFGetTypeID(pf) == AXUIElementGetTypeID() { savedFocus[pid] = (pf as! AXUIElement) }
    let fres = AXUIElementSetAttributeValue(fel, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(80_000)
    let fnow = (attr(fel, kAXFocusedAttribute) as? Bool) ?? false
    var fo: [String: Any] = ["ok": fres == .success && fnow, "focused": fnow, "role": text(fel, kAXRoleAttribute) ?? ""]
    if let r = rectOf(fel) { fo["frame"] = [Double(r.minX), Double(r.minY), Double(r.width), Double(r.height)] }
    if !(fres == .success && fnow) { fo["error"] = "that part did not take keyboard focus" }
    return fo
  case "focusrestore":
    guard let fe = savedFocus[pid] else { return ["ok": true, "restored": false] }
    savedFocus[pid] = nil
    let rr = AXUIElementSetAttributeValue(fe, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    return ["ok": true, "restored": rr == .success]
  case "cursor":
    let c = cursorNow()
    return ["ok": true, "x": Double(c.x), "y": Double(c.y)]
  case "idle":
    func since(_ t: CGEventType) -> Double { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: t) }
    let move = min(since(.mouseMoved), since(.leftMouseDragged)), key = since(.keyDown)
    let click = min(since(.leftMouseDown), since(.rightMouseDown)), wheel = since(.scrollWheel)
    return ["ok": true, "seconds": min(move, key, click, wheel), "move": move, "key": key, "click": click, "scroll": wheel]
  default:
    return ["ok": false, "error": "unknown cmd \(cmd)"]
  }
}

if CommandLine.arguments.contains("--eyes") { runEyes() }

while let line = readLine(strippingNewline: true) {
  guard let data = line.data(using: .utf8), let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
    print("{\"ok\":false,\"error\":\"bad json\"}"); continue
  }
  _ = CFRunLoopRunInMode(CFRunLoopMode.defaultMode, 0, false)
  let t0 = DispatchTime.now().uptimeNanoseconds
  var res = handle(req)
  res["id"] = req["id"] ?? NSNull()
  res["ms"] = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
  if let out = try? JSONSerialization.data(withJSONObject: res), let s = String(data: out, encoding: .utf8) { print(s) }
  else { print("{\"ok\":false,\"error\":\"encode failed\"}") }
}
