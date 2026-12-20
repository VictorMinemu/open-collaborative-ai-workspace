import ExpoModulesCore
import Foundation

final class InboxTransport: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private let limit = 4 * 1024 * 1024
  private var cookies = [String: HTTPCookie]()
  private var pending = [Int: Pending]()
  private struct Pending {
    let task: URLSessionDataTask
    let promise: Promise
    let acceptsCookies: Bool
    var payload = Data()
  }

  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieStorage = nil
    config.urlCache = nil
    config.urlCredentialStorage = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = 15
    config.timeoutIntervalForResource = 22
    config.waitsForConnectivity = false
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  private func fail(_ promise: Promise) {
    promise.reject("E_REQUEST", "Workspace unavailable")
  }

  func send(_ id: Int, origin: String, url raw: String, method: String, cookies useJar: Bool,
            bearer: String, body: String, promise: Promise) {
    guard id > 0, let url = URL(string: raw), let base = URL(string: origin), url.scheme == "https",
          raw.hasPrefix(origin + "/"), url.host != nil, url.host == base.host, url.port == base.port,
          url.user == nil, url.password == nil, url.fragment == nil,
          url.path.hasPrefix(useJar ? "/api/auth/" : "/api/v1/"),
          ["GET", "POST", "PATCH"].contains(method), body.utf8.count <= 262144,
          (method == "GET") == body.isEmpty,
          useJar || url.path == "/api/v1/native-notices/retire" ? bearer.isEmpty : bearer.hasPrefix("Bearer "),
          !bearer.contains("\r"), !bearer.contains("\n") else {
      fail(promise)
      return
    }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    request.setValue(origin, forHTTPHeaderField: "Origin")
    request.setValue("mobile", forHTTPHeaderField: "X-OCW-Client")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    if !body.isEmpty {
      request.httpBody = Data(body.utf8)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    if !bearer.isEmpty { request.setValue(bearer, forHTTPHeaderField: "Authorization") }
    lock.lock()
    guard pending[id] == nil else { lock.unlock(); fail(promise); return }
    if useJar {
      let matches = cookies.values.filter { cookie in
        guard let expiry = cookie.expiresDate else { return url.path.hasPrefix(cookie.path) }
        return expiry > Date() && url.path.hasPrefix(cookie.path)
      }
      if !matches.isEmpty {
        for (key, value) in HTTPCookie.requestHeaderFields(with: matches) {
          request.setValue(value, forHTTPHeaderField: key)
        }
      }
    }
    let task = session.dataTask(with: request)
    pending[id] = Pending(task: task, promise: promise, acceptsCookies: useJar)
    lock.unlock()
    task.resume()
  }

  func cancel(_ id: Int) {
    lock.lock()
    let operation = pending.removeValue(forKey: id)
    lock.unlock()
    if let operation {
      operation.task.cancel()
      fail(operation.promise)
    }
  }

  func discard() {
    lock.lock()
    let all = Array(pending.values)
    pending.removeAll()
    cookies.removeAll()
    lock.unlock()
    for entry in all { entry.task.cancel(); fail(entry.promise) }
  }

  func close() {
    discard()
    session.invalidateAndCancel()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, dataTask task: URLSessionDataTask, didReceive data: Data) {
    lock.lock()
    guard let id = pending.first(where: { $0.value.task === task })?.key else { lock.unlock(); return }
    guard let count = pending[id]?.payload.count, data.count <= limit - count else {
      // Retire the exact task while we still own its slot. Another caller can
      // reuse the numeric ID as soon as we release the lock.
      let oversized = pending.removeValue(forKey: id)
      lock.unlock()
      task.cancel()
      if let oversized { fail(oversized.promise) }
      return
    }
    pending[id]?.payload.append(data)
    lock.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    guard let id = pending.first(where: { $0.value.task === task })?.key,
          let request = pending.removeValue(forKey: id) else { lock.unlock(); return }
    guard error == nil, let response = task.response as? HTTPURLResponse,
          let url = response.url, url == task.originalRequest?.url, let host = url.host,
          !(300..<400).contains(response.statusCode) else {
      lock.unlock()
      fail(request.promise)
      return
    }
    if request.acceptsCookies, response.statusCode < 300,
       let headers = response.allHeaderFields as? [String: String] {
      for cookie in HTTPCookie.cookies(withResponseHeaderFields: headers, for: url)
          where cookie.isSecure && cookie.domain.lowercased() == host.lowercased() {
        cookies[cookie.name] = cookie
      }
    }
    lock.unlock()
    let status = response.statusCode
    let text = status >= 400 ? "" : String(decoding: request.payload, as: UTF8.self)
    request.promise.resolve(["status": status, "body": text])
  }
}
