import ExpoModulesCore
import UIKit

// Keep windows covered while the OS takes an inactive snapshot. The app
// removes the cover only after it has committed a neutral or rechecked page.
public final class OCWPrivacySubscriber: ExpoAppDelegateSubscriber {
  private static var covers = [UIView]()

  static var visibleWorkspaceWindows: [UIWindow] {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }.filter { !$0.isHidden && $0.windowLevel == .normal }
  }

  public func applicationWillResignActive(_ application: UIApplication) {
    for window in Self.visibleWorkspaceWindows {
      if let cover = Self.covers.first(where: { $0.superview === window }) {
        window.bringSubviewToFront(cover)
        continue
      }
      let cover = UIView(frame: window.bounds)
      cover.autoresizingMask = [.flexibleHeight, .flexibleWidth]
      cover.backgroundColor = .systemBackground
      cover.isUserInteractionEnabled = true
      cover.isAccessibilityElement = true
      cover.accessibilityLabel = "Tandem"
      cover.accessibilityViewIsModal = true
      window.addSubview(cover)
      Self.covers.append(cover)
    }
  }

  static func reveal() {
    guard UIApplication.shared.applicationState == .active else { return }
    for cover in covers { cover.removeFromSuperview() }
    covers.removeAll()
  }
}
