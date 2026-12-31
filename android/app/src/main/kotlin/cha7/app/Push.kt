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
 * Web push without a browser. The cha7 server sends exactly what it sends to Chrome (VAPID, RFC 8291), Google
 * delivers it, and UnifiedPush opens it with this phone's key. There is no Firebase project behind this.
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

        fun register(context: Context, vapid: String, done: (Subscription?) -> Unit) {
            waiting = done
            try {
                // Always the one inside this app: the server only pushes to the big push services
                UnifiedPush.saveDistributor(context, context.packageName)
                UnifiedPush.register(context, vapid = vapid)
            } catch (_: UnifiedPush.VapidNotValidException) {
                answer(null)
            }
        }

        fun unregister(context: Context) = UnifiedPush.unregister(context)
    }
}
