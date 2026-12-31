package cha7.app

import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import org.json.JSONException
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * Web push without a browser. The cha7 server sends exactly what it sends to a browser (VAPID, RFC 8291), and it is
 * opened with this phone's key. Google delivers it, through the UnifiedPush library (there is no Firebase project
 * behind this). Where Google is missing, or there but doesn't work, it comes
 * through Mozilla's push service: see Line.kt.
 */
class Push : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        google(if (keys == null) null else Subscription(endpoint.url, keys.pubKey, keys.auth), "no keys")
    }

    override fun onMessage(message: PushMessage, instance: String) {
        // One this phone's key doesn't open didn't come from the server
        if (message.decrypted) show(this, message.content)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = google(null, reason.name)

    override fun onUnregistered(instance: String) = Unit

    private fun google(subscription: Subscription?, why: String) {
        val context = applicationContext
        main.post { onGoogle(context, subscription, why) }
    }

    class Subscription(val endpoint: String, val p256dh: String, val auth: String)

    companion object {
        // Together less than the page waits (25 s, web/src/lib/shell.ts)
        private const val GOOGLE_MS = 8_000L
        private const val LINE_MS = 15_000L
        private const val GOOGLE = "com.google.android.gms"

        private val main = Handler(Looper.getMainLooper())

        /** The page, while it waits for its subscription. Main thread only, as all of these. */
        private var waiting: ((Subscription?) -> Unit)? = null

        /** Google was asked and has not answered. */
        private var askedGoogle = false
        private var next: Runnable? = null

        /** Why there is no subscription, for the person who has to do something about it. */
        var problem = ""
            private set

        private fun give(subscription: Subscription?) {
            next?.let(main::removeCallbacks)
            val done = waiting
            waiting = null
            done?.invoke(subscription)
        }

        private fun after(ms: Long, what: () -> Unit) {
            next?.let(main::removeCallbacks)
            next = Runnable(what).also { main.postDelayed(it, ms) }
        }

        /** From the line. */
        fun answer(subscription: Subscription?) {
            main.post { give(subscription) }
        }

        private fun onGoogle(context: Context, subscription: Subscription?, why: String) {
            // Too late: the line is on its way
            if (!askedGoogle) return
            askedGoogle = false
            if (subscription != null) return give(subscription)
            useLine(context, "Google: $why. ")
        }

        private fun useLine(context: Context, before: String) {
            val vapid = wanted ?: return
            problem = before
            val line = Line(context)
            val isNew = line.vapid == null
            line.turnOn(vapid)
            after(LINE_MS) {
                problem = before + "Mozilla: ${LineService.problem}"
                // Alerts stay off then. A line that worked before goes on trying.
                if (isNew) {
                    LineService.stop(context)
                    line.turnOff()
                }
                give(null)
            }
            LineService.start(context)
        }

        private var wanted: String? = null

        /** What a push says: a message, a call, or that the call no longer rings. */
        fun show(context: Context, content: ByteArray) {
            val kind = try {
                JSONObject(content.decodeToString()).optString("t")
            } catch (_: JSONException) {
                return
            }
            main.post {
                when (kind) {
                    "call" -> Alerts.ring(context)
                    "over" -> Alerts.callOver(context)
                    "msg" -> Alerts.message(context)
                }
            }
        }

        /** Are Google Play services there, and not switched off? Whether they work shows only when they are asked. */
        private fun hasGoogle(context: Context): Boolean {
            if (context.packageName !in UnifiedPush.getDistributors(context)) return false
            return try {
                context.packageManager.getApplicationInfo(GOOGLE, 0).enabled
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }
        }

        fun register(context: Context, vapid: String, done: (Subscription?) -> Unit) {
            waiting = done
            wanted = vapid
            askedGoogle = false
            // Once the line was needed here, Google isn't tried again each time (until alerts are turned off and on)
            if (Line(context).vapid != null || !hasGoogle(context)) return useLine(context, "")
            askedGoogle = true
            after(GOOGLE_MS) { onGoogle(context, null, "no answer") }
            try {
                UnifiedPush.saveDistributor(context, context.packageName)
                UnifiedPush.register(context, vapid = vapid)
            } catch (_: UnifiedPush.VapidNotValidException) {
                onGoogle(context, null, "the server's key")
            }
        }

        /** Which way the pushes come: "google", "mozilla", or none. */
        fun via(context: Context) = when {
            Line(context).vapid != null -> "mozilla"
            UnifiedPush.getAckDistributor(context) == context.packageName -> "google"
            else -> ""
        }

        fun unregister(context: Context) {
            LineService.stop(context)
            Line(context).turnOff()
            if (hasGoogle(context)) UnifiedPush.unregister(context)
        }
    }
}
