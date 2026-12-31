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
 * Web push without a browser. The cha7 server sends exactly what it sends to a browser (VAPID, RFC 8291), and
 * UnifiedPush opens it with this phone's key. Google delivers it (there is no Firebase project behind this), or on a
 * phone without Google the app Sunup, through Mozilla's push service.
 */
class Push : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        answer(if (keys == null) null else Subscription(endpoint.url, keys.pubKey, keys.auth))
    }

    override fun onMessage(message: PushMessage, instance: String) {
        // One this phone's key doesn't open didn't come from the server
        if (!message.decrypted) return
        val kind = try {
            JSONObject(message.content.decodeToString()).optString("t")
        } catch (_: JSONException) {
            return
        }
        when (kind) {
            "call" -> Alerts.ring(this)
            "msg" -> Alerts.message(this)
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = answer(null)

    override fun onUnregistered(instance: String) = Unit

    class Subscription(val endpoint: String, val p256dh: String, val auth: String)

    companion object {
        private val main = Handler(Looper.getMainLooper())

        /** The page, while it waits for its subscription. Main thread only. */
        private var waiting: ((Subscription?) -> Unit)? = null

        private fun answer(subscription: Subscription?) {
            main.post {
                waiting?.invoke(subscription)
                waiting = null
            }
        }

        const val SUNUP = "org.unifiedpush.distributor.sunup"

        /** What can deliver here. No other app of this kind: the server only pushes to the big push services. */
        fun deliverer(context: Context): String? {
            // This app itself is only among them on a phone with Google Play services
            val all = UnifiedPush.getDistributors(context)
            return listOf(context.packageName, SUNUP).firstOrNull { it in all }
        }

        fun register(context: Context, vapid: String, done: (Subscription?) -> Unit) {
            val deliverer = deliverer(context) ?: return done(null)
            waiting = done
            try {
                UnifiedPush.saveDistributor(context, deliverer)
                UnifiedPush.register(context, vapid = vapid)
            } catch (_: UnifiedPush.VapidNotValidException) {
                answer(null)
            }
        }

        fun unregister(context: Context) = UnifiedPush.unregister(context)
    }
}
