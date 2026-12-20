package dev.ocw.inbox

import android.content.Context
import android.content.pm.PackageManager
import android.util.AtomicFile
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID

class OCWInboxModule : Module() {
  private val context: Context
    get() = requireNotNull(appContext.reactContext).applicationContext

  private val origin: String by lazy {
    val info = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
    info.metaData?.getString("OCWOrigin").orEmpty()
  }
  private val client = InboxTransport()

  override fun definition() = ModuleDefinition {
    Name("OCWInbox")
    Constants {
      mapOf("origin" to origin, "appId" to context.packageName)
    }

    Function("cancel") { id: Int -> client.cancel(id) }
    AsyncFunction("discard") { -> client.discard() }
    OnDestroy { client.discard() }
    Function("reveal") { ->
      // The native Activity keeps its secure-window flag for its entire lifetime.
      Unit
    }

    AsyncFunction("insets") { promise: Promise ->
      val root = appContext.currentActivity?.window?.decorView
      val insets = root?.let { ViewCompat.getRootWindowInsets(it) }
      if (root == null || insets == null) {
        promise.reject("E_WINDOW", "Workspace unavailable", null)
      } else {
        val density = root.resources.displayMetrics.density
        val edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        promise.resolve(mapOf("top" to edges.top / density, "bottom" to edges.bottom / density,
          "left" to edges.left / density, "right" to edges.right / density))
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("generation") { promise: Promise ->
      try { promise.resolve(generation()) }
      catch (_: Exception) { promise.reject("E_STORAGE", "Installation unavailable", null) }
    }
    AsyncFunction("send") { id: Int, url: String, method: String, cookies: Boolean,
                           bearer: String, body: String, promise: Promise ->
      client.send(id, origin, url, method, cookies, bearer, body, promise)
    }
  }

  @Synchronized
  private fun generation(): String {
    val marker = AtomicFile(File(context.noBackupFilesDir, "ocw-generation"))
    if (marker.baseFile.exists()) {
      val raw = marker.readFully().decodeToString()
      require(raw.length == 36)
      return UUID.fromString(raw).toString()
    }
    val value = UUID.randomUUID().toString()
    val stream = marker.startWrite()
    try {
      stream.write(value.encodeToByteArray())
      marker.finishWrite(stream)
    } catch (error: Exception) {
      marker.failWrite(stream)
      throw error
    }
    return value
  }
}
