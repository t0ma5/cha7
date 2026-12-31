package cha7.app

import android.content.Context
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
 * behind this). On a phone without Google it comes through Mozilla's push service: see Line.kt.
 */
class Push : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        answer(if (keys == null) null else Subscription(endpoint.url, keys.pubKey, keys.auth))
    }

    override fun onMessage(message: PushMessage, instance: String) {
        // One this phone's key doesn't open didn't come from the server
        if (message.decrypted) show(this, message.content)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = answer(null)

    override fun onUnregistered(instance: String) = Unit

    class Subscription(val endpoint: String, val p256dh: String, val auth: String)

    companion object {
        private const val WAIT_MS = 20_000L

        private val main = Handler(Looper.getMainLooper())

        /** The page, while it waits for its subscription. Main thread only. */
        private var waiting: ((Subscription?) -> Unit)? = null
        private val tooLate = Runnable { give(null) }

        private fun give(subscription: Subscription?) {
            main.removeCallbacks(tooLate)
            val done = waiting
            waiting = null
            done?.invoke(subscription)
        }

        fun answer(subscription: Subscription?) {
            main.post { give(subscription) }
        }

        /** What a push says: a message, or a call. */
        fun show(context: Context, content: ByteArray) {
            val kind = try {
                JSONObject(content.decodeToString()).optString("t")
            } catch (_: JSONException) {
                return
            }
            when (kind) {
                "call" -> Alerts.ring(context)
                "msg" -> Alerts.message(context)
            }
        }

        /** This app is only among those that can deliver on a phone with Google Play services. */
        fun hasGoogle(context: Context) = context.packageName in UnifiedPush.getDistributors(context)

        fun register(context: Context, vapid: String, done: (Subscription?) -> Unit) {
            waiting = done
            main.removeCallbacks(tooLate)
            main.postDelayed(tooLate, WAIT_MS)
            if (!hasGoogle(context)) {
                Line(context).turnOn(vapid)
                return LineService.start(context)
            }
            try {
                UnifiedPush.saveDistributor(context, context.packageName)
                UnifiedPush.register(context, vapid = vapid)
            } catch (_: UnifiedPush.VapidNotValidException) {
                give(null)
            }
        }

        fun unregister(context: Context) {
            LineService.stop(context)
            Line(context).turnOff()
            if (hasGoogle(context)) UnifiedPush.unregister(context)
        }
    }
}
