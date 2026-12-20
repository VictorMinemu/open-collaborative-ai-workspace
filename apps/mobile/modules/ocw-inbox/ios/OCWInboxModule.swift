import ExpoModulesCore
import Foundation
import UIKit

public final class OCWInboxModule: Module {
  private let client = InboxTransport()
  private let origin = Bundle.main.object(forInfoDictionaryKey: "OCWOrigin") as? String ?? ""

  public func definition() -> ModuleDefinition {
    Name("OCWInbox")
    Constants([
      "appId": Bundle.main.bundleIdentifier ?? "",
      "origin": origin,
    ])
    Function("cancel") { (id: Int) in self.client.cancel(id) }
    AsyncFunction("discard") { self.client.discard() }
    OnDestroy { self.client.close() }
    Function("reveal") {
      DispatchQueue.main.async { OCWPrivacySubscriber.reveal() }
    }
    AsyncFunction("generation") { (promise: Promise) in
      do { promise.resolve(try self.generation()) }
      catch { promise.reject("E_STORAGE", "Installation unavailable") }
    }
    AsyncFunction("insets") { (promise: Promise) in
      guard let window = OCWPrivacySubscriber.visibleWorkspaceWindows.first(where: { $0.isKeyWindow }) else {
        promise.reject("E_WINDOW", "Workspace unavailable")
        return
      }
      let inset = window.safeAreaInsets
      promise.resolve(["top": inset.top, "bottom": inset.bottom, "left": inset.left, "right": inset.right])
    }.runOnQueue(.main)
    AsyncFunction("send") {
      (id: Int, url: String, method: String, cookies: Bool, bearer: String, body: String, promise: Promise) in
      self.client.send(id, origin: self.origin, url: url, method: method, cookies: cookies,
                       bearer: bearer, body: body, promise: promise)
    }
  }

  // This non-secret marker vanishes on uninstall even if Keychain survives.
  // Exclude its parent too, including the instant between creation and rename.
  private func generation() throws -> String {
    let manager = FileManager.default
    let support = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                  appropriateFor: nil, create: true)
    var folder = support.appendingPathComponent("OCWInstallation", isDirectory: true)
    try manager.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    var marker = folder.appendingPathComponent("generation")
    if manager.fileExists(atPath: marker.path) {
      let raw = try Data(contentsOf: marker)
      guard raw.count == 36, let id = UUID(uuidString: String(decoding: raw, as: UTF8.self)) else {
        throw CocoaError(.fileReadCorruptFile)
      }
      return id.uuidString.lowercased()
    }
    let id = UUID().uuidString.lowercased()
    try Data(id.utf8).write(to: marker, options: [.atomic, .completeFileProtection])
    try marker.setResourceValues(values)
    return id
  }
}
