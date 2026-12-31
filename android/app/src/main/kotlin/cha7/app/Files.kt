package cha7.app

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.WebResourceResponse
import android.widget.Toast
import androidx.core.content.IntentCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.Executors

/**
 * "Save" in the page: the file comes over the port in pieces and goes to Download/cha7. One at a time. It only shows up
 * there once it is complete.
 */
class Saver(private val context: Context) {
    private val work = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    // Only on `work`
    private var uri: Uri? = null
    private var out: OutputStream? = null
    private var left = 0L

    /** `done`: is it ready for the first piece? */
    fun begin(name: String, type: String, size: Long, done: (Boolean) -> Unit) = run(done) {
        drop()
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, cleanName(name))
            put(MediaStore.MediaColumns.MIME_TYPE, type.substringBefore(';').trim().ifEmpty { "application/octet-stream" })
            put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/cha7")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val made = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException("no place")
        uri = made
        out = context.contentResolver.openOutputStream(made) ?: throw IOException("can't write")
        left = size
        if (size == 0L) finish()
    }

    /** `done`: was it written? */
    fun piece(bytes: ByteArray, done: (Boolean) -> Unit) = run(done) {
        val to = out ?: throw IOException("nothing begun")
        if (bytes.size > left) throw IOException("more than announced")
        to.write(bytes)
        left -= bytes.size
        if (left == 0L) finish()
    }

    /** The page is gone: half a file is no file. */
    fun cancel() = work.execute(::drop)

    private fun finish() {
        out?.close()
        out = null
        uri?.let { context.contentResolver.update(it, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null) }
        uri = null
        main.post { Toast.makeText(context, R.string.saved, Toast.LENGTH_SHORT).show() }
    }

    private fun drop() {
        try {
            out?.close()
        } catch (_: IOException) {
            // it goes anyway
        }
        out = null
        uri?.let { context.contentResolver.delete(it, null, null) }
        uri = null
    }

    private fun run(done: (Boolean) -> Unit, what: () -> Unit) = work.execute {
        val ok = try {
            what()
            true
        } catch (_: Exception) {
            // No room, no such storage, a type Android refuses there: whatever it was, it isn't saved
            drop()
            false
        }
        main.post { done(ok) }
    }

    private fun cleanName(name: String): String {
        val clean = name.map { if (it.isISOControl() || it in "/\\:*?\"<>|") '_' else it }.joinToString("").trim().trimStart('.')
        // The end stays: that is where the kind of file is
        return clean.ifEmpty { "file" }.takeLast(120)
    }
}

/**
 * What another app shared into this one. The page is told the names, and fetches each file from an address only it
 * knows ([PATH]); that never leaves the phone.
 */
class Shared private constructor(private val files: List<Uri>, private val title: String, private val text: String, private val more: Int) {
    private val key = UUID.randomUUID().toString()
    private val at = SystemClock.elapsedRealtime()

    /** Shared and never picked up (the app stayed locked): not offered any more. */
    val stale get() = SystemClock.elapsedRealtime() - at > KEEP_MS

    fun offer(resolver: ContentResolver): JSONObject {
        val list = JSONArray()
        files.forEachIndexed { i, uri ->
            list.put(JSONObject().put("name", nameOf(resolver, uri)).put("type", resolver.getType(uri).orEmpty()).put("url", "$PATH$key/$i"))
        }
        return JSONObject().put("t", "shared").put("files", list).put("title", title).put("text", text).put("more", more)
    }

    fun answer(resolver: ContentResolver, path: String): WebResourceResponse {
        val part = path.removePrefix(PATH).split('/')
        val uri = if (part.size == 2 && part[0] == key && !stale) part[1].toIntOrNull()?.let(files::getOrNull) else null
        val stream = try {
            uri?.let(resolver::openInputStream)
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        } ?: return none()
        return WebResourceResponse("application/octet-stream", null, 200, "OK", mapOf("Cache-Control" to "no-store"), stream)
    }

    private fun nameOf(resolver: ContentResolver, uri: Uri): String = try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
    } catch (_: RuntimeException) {
        // The other app's fault, whatever it is
        null
    } ?: uri.lastPathSegment?.substringAfterLast('/') ?: "file"

    companion object {
        const val PATH = "/shell-shared/"
        private const val KEEP_MS = 15 * 60_000L

        /** As many as the web app takes at once (SHARE_MAX_FILES in web/public/sw.js). */
        private const val MAX_FILES = 20
        private const val MAX_TEXT = 20_000

        fun none() = WebResourceResponse("text/plain", null, 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

        /** Null: nothing was shared with this intent. */
        fun from(context: Context, intent: Intent): Shared? {
            val uris = when (intent.action) {
                Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                Intent.ACTION_SEND_MULTIPLE ->
                    IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty().filterNotNull()
                else -> return null
            }
            // Only what another app hands over, never a path (it could name this app's own files)
            val files = uris.filter { it.scheme == ContentResolver.SCHEME_CONTENT && it.authority?.startsWith(context.packageName) == false }
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty().take(MAX_TEXT)
            val title = intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty().take(MAX_TEXT)
            if (files.isEmpty() && text.isEmpty()) return null
            return Shared(files.take(MAX_FILES), title, text, maxOf(0, files.size - MAX_FILES))
        }
    }
}
