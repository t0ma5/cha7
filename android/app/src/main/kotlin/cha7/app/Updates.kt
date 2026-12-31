package cha7.app

import android.app.Activity
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.widget.Toast
import androidx.core.content.IntentCompat
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * This app's own new versions, from the releases on GitHub. (The chats' screens come from the server and need none.)
 * Looked for at most once a day, while the app is open. Android only takes a file signed with the same key.
 */
object Updates {
    private const val EVERY_MS = 24 * 60 * 60_000L
    /** The last number counts the builds and is the version code; the ones before it are only a name. */
    private val TAG = Regex("""android-(\d+\.\d+\.(\d+))""")
    private const val MAX_LIST = 2_000_000
    private const val MAX_APK = 100_000_000L

    private class Release(val code: Int, val name: String, val url: String)

    @Volatile
    private var busy = false

    fun look(activity: Activity) {
        if (BuildConfig.UPDATES.isEmpty() || busy) return
        val prefs = activity.getSharedPreferences("shell", Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val every = if (BuildConfig.DEBUG) 0L else EVERY_MS
        // (A clock that was set back doesn't stop it for ever)
        if (now - prefs.getLong("lookedForUpdate", 0) in 0 until every) return
        busy = true
        thread {
            val newest = newest()
            activity.runOnUiThread {
                busy = false
                if (newest == null) return@runOnUiThread
                prefs.edit { putLong("lookedForUpdate", now) }
                if (newest.code > BuildConfig.VERSION_CODE && Alerts.inFront && !activity.isFinishing && !activity.isDestroyed) offer(activity, newest)
            }
        }
    }

    private fun open(url: String): HttpURLConnection = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 15_000
        readTimeout = 30_000
        setRequestProperty("User-Agent", "cha7-android")
    }

    /** Null: it could not be found out. */
    private fun newest(): Release? = try {
        val http = open(BuildConfig.UPDATES)
        try {
            if (http.responseCode != 200) null else find(JSONArray(read(http.inputStream)))
        } finally {
            http.disconnect()
        }
    } catch (_: IOException) {
        null
    } catch (_: JSONException) {
        null
    }

    private fun read(stream: InputStream): String {
        val text = StringBuilder()
        stream.reader().use { reader ->
            val part = CharArray(8192)
            while (true) {
                val n = reader.read(part)
                if (n < 0) return text.toString()
                text.appendRange(part, 0, n)
                if (text.length > MAX_LIST) throw IOException("too long")
            }
        }
    }

    private fun find(releases: JSONArray): Release = (0 until releases.length())
        .map(releases::getJSONObject)
        .filter { !it.optBoolean("draft") && !it.optBoolean("prerelease") }
        .mapNotNull { release ->
            val (name, number) = TAG.matchEntire(release.optString("tag_name"))?.destructured ?: return@mapNotNull null
            val code = number.toIntOrNull() ?: return@mapNotNull null
            apk(release)?.let { Release(code, name, it) }
        }
        .maxByOrNull { it.code } ?: Release(0, "", "")

    private fun apk(release: JSONObject): String? {
        val assets = release.optJSONArray("assets") ?: return null
        return (0 until assets.length()).map { assets.getJSONObject(it).optString("browser_download_url") }
            .firstOrNull { it.startsWith("https://") && it.endsWith(".apk") }
    }

    private fun offer(activity: Activity, release: Release) {
        AlertDialog.Builder(activity)
            .setMessage(activity.getString(R.string.update_ready, release.name))
            .setPositiveButton(R.string.update_install) { _, _ -> install(activity.applicationContext, release) }
            .setNegativeButton(R.string.update_later, null)
            .show()
    }

    private fun install(context: Context, release: Release) {
        if (busy) return
        busy = true
        Toast.makeText(context, R.string.update_loading, Toast.LENGTH_LONG).show()
        thread {
            val installer = context.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(context.packageName)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
            }
            var id = 0
            try {
                id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    load(release.url, session)
                    val done = PendingIntent.getBroadcast(
                        context, 4, Intent(context, UpdateReceiver::class.java),
                        // Android writes the answer into it
                        PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0,
                    )
                    session.commit(done.intentSender)
                }
            } catch (_: Exception) {
                // No connection, no room, or Android doesn't let this app install anything
                try {
                    if (id != 0) installer.abandonSession(id)
                } catch (_: RuntimeException) {
                    // it is gone already
                }
                context.mainExecutor.execute { failed(context) }
            }
            busy = false
        }
    }

    private fun load(url: String, session: PackageInstaller.Session) {
        val http = open(url)
        try {
            if (http.responseCode != 200) throw IOException("${http.responseCode}")
            session.openWrite("cha7.apk", 0, -1).use { out ->
                http.inputStream.use { from ->
                    val part = ByteArray(65536)
                    var all = 0L
                    while (true) {
                        val n = from.read(part)
                        if (n < 0) break
                        all += n
                        if (all > MAX_APK) throw IOException("too big")
                        out.write(part, 0, n)
                    }
                }
                session.fsync(out)
            }
        } finally {
            http.disconnect()
        }
    }

    fun failed(context: Context) = Toast.makeText(context, R.string.update_failed, Toast.LENGTH_LONG).show()
}

/** What Android says about the new version. (If all goes well this app is ended and replaced.) */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> Unit
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val ask = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                if (ask != null && Alerts.inFront) context.startActivity(ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            else -> Updates.failed(context)
        }
    }
}
