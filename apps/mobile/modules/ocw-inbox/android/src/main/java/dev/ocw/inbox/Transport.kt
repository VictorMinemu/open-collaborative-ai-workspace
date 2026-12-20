package dev.ocw.inbox

import expo.modules.kotlin.Promise
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

internal class InboxTransport {
  private val limit = 4L * 1024 * 1024
  private val cookies = mutableMapOf<String, Cookie>()
  private val pending = mutableMapOf<Int, Call>()
  private val client = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .cookieJar(CookieJar.NO_COOKIES)
    .cache(null)
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(15, TimeUnit.SECONDS)
    .callTimeout(22, TimeUnit.SECONDS)
    .build()

  private fun fail(promise: Promise) = promise.reject("E_REQUEST", "Workspace unavailable", null)

  @Synchronized
  fun send(id: Int, origin: String, raw: String, method: String, useJar: Boolean,
           bearer: String, body: String, promise: Promise) {
    // A failed enqueue can only retire this invocation's own call.
    if (id <= 0 || pending.containsKey(id)) return fail(promise)
    var owned: Call? = null
    try {
      val url = raw.toHttpUrl()
      val base = origin.toHttpUrl()
      require(url.scheme == "https" && url.host == base.host && url.port == base.port)
      require(raw.startsWith("$origin/") && raw == url.toString())
      require(url.username.isEmpty() && url.password.isEmpty() && url.fragment == null)
      require(url.encodedPath.startsWith(if (useJar) "/api/auth/" else "/api/v1/"))
      require(method in listOf("GET", "POST", "PATCH") && (method == "GET") == body.isEmpty())
      require(body.encodeToByteArray().size <= 262144)
      val anonymous = useJar || url.encodedPath == "/api/v1/native-notices/retire"
      require(if (anonymous) bearer.isEmpty() else bearer.startsWith("Bearer "))
      val content = if (body.isEmpty()) null else body.toRequestBody("application/json".toMediaType())
      val request = Request.Builder().url(url).method(method, content)
        .header("Origin", origin).header("X-OCW-Client", "mobile")
        .header("Cache-Control", "no-store").header("Accept", "application/json")
      if (bearer.isNotEmpty()) request.header("Authorization", bearer)
      if (useJar) {
        val header = cookies.values.filter { it.matches(url) && it.expiresAt > System.currentTimeMillis() }
          .joinToString("; ") { "${it.name}=${it.value}" }
        if (header.isNotEmpty()) request.header("Cookie", header)
      }
      val call = client.newCall(request.build())
      pending[id] = call
      owned = call
      call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
          remove(id, call)
          fail(promise)
        }

        override fun onResponse(call: Call, response: Response) {
          try {
            response.use {
              require(it.code !in 300..399 && it.request.url == url)
              val text = if (it.code >= 400 || it.code == 204) "" else {
                val stream = requireNotNull(it.body).source()
                require(!stream.request(limit + 1))
                stream.readUtf8()
              }
              synchronized(this@InboxTransport) {
                require(remove(id, call))
                // A discarded or cancelled response cannot repopulate the jar.
                if (useJar && it.isSuccessful) {
                  for (cookie in Cookie.parseAll(url, it.headers)) {
                    if (cookie.secure && cookie.domain == url.host) cookies[cookie.name] = cookie
                  }
                }
              }
              promise.resolve(mapOf("status" to it.code, "body" to text))
            }
          } catch (_: Exception) {
            remove(id, call)
            fail(promise)
          }
        }
      })
    } catch (_: Exception) {
      owned?.let { if (remove(id, it)) it.cancel() }
      fail(promise)
    }
  }

  @Synchronized private fun remove(id: Int, call: Call): Boolean {
    if (pending[id] !== call) return false
    pending.remove(id)
    return true
  }

  @Synchronized fun cancel(id: Int) { pending.remove(id)?.cancel() }

  @Synchronized fun discard() {
    val calls = pending.values.toList()
    pending.clear()
    cookies.clear()
    calls.forEach { it.cancel() }
  }
}
