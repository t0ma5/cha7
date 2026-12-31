package cha7.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Pushes on a phone without Google: this app keeps its own connection to Mozilla's push service, the one Firefox uses
 * (https://mozilla-push-service.readthedocs.io). Mozilla gives out an address, the cha7 server pushes to it as to any
 * browser, and the push comes in here. Android only lets a connection live on in a service that shows a notification.
 */
class LineService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val line by lazy { Line(this) }
    private var socket: WebSocket? = null

    /** The service said hello: what is asked now is answered. */
    private var ready = false
    private var failures = 0
    private var lastPing = 0L
    private var network: Network? = null

    /** Held only while an answer is waited for. (What a push needs is separate: [awake].) */
    private val waiting by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cha7:wait")
            .apply { setReferenceCounted(false) }
    }
    private val connectAgain = Runnable { connect() }
    private val noAnswer = Runnable { fail("no answer") }

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post {
                // Another network: the old connection is dead, even if nobody noticed yet
                val changed = this@LineService.network != network
                this@LineService.network = network
                if (changed || !ready) {
                    failures = 0
                    // A network often comes while the phone sleeps: awake until the service said hello
                    awaitAnswer(ANSWER_MS + 2_000)
                    connect()
                }
            }
        }

        override fun onLost(network: Network) {
            main.post { if (this@LineService.network == network) this@LineService.network = null }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        // Tells about the network there is, too: that makes the first connection
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val allowed = try {
            // Android wants this for every start, also when it runs already
            ServiceCompat.startForeground(
                this, Alerts.ID_LINE, Alerts.line(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
            true
        } catch (e: RuntimeException) {
            // Not right now. The next start of the app tries again.
            problem = e.javaClass.simpleName
            false
        }
        if (!allowed || line.vapid == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        planCheck(this)
        if (intent?.action == CHECK) check()
        return START_STICKY
    }

    override fun onDestroy() {
        if (running === this) running = null
        main.removeCallbacksAndMessages(null)
        drop()
        answered()
        try {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        } catch (_: IllegalArgumentException) {
            // it was never registered
        }
        super.onDestroy()
    }

    // ---------- The connection ----------

    private fun drop() {
        ready = false
        up = false
        main.removeCallbacks(noAnswer)
        main.removeCallbacks(connectAgain)
        socket?.cancel()
        socket = null
    }

    private fun connect() {
        drop()
        if (line.vapid == null) return
        if (failures == 0) problem = "no connection yet"
        socket = client.newWebSocket(Request.Builder().url(URL).build(), Listener())
        main.postDelayed(noAnswer, ANSWER_MS)
    }

    /** The phone stays awake for the answer, but not a moment longer. Without a network none can come. */
    private fun awaitAnswer(ms: Long) {
        if (network != null) waiting.acquire(ms) else answered()
    }

    private fun answered() {
        if (waiting.isHeld) waiting.release()
    }

    /** Not connected, or not any more: again, later each time. */
    private fun fail(why: String) {
        problem = why
        drop()
        val wait = minOf(RETRY_MS shl minOf(failures, 10), RETRY_MAX_MS)
        failures++
        // This clock stops while the phone sleeps: the first tries happen anyway
        if (wait <= AWAKE_RETRY_MS) awaitAnswer(wait + ANSWER_MS) else answered()
        main.postDelayed(connectAgain, wait)
    }

    private fun send(message: JSONObject) {
        socket?.send(message.toString())
    }

    /** From time to time, also while the phone sleeps: is the connection still alive? */
    private fun check() {
        if (!ready) {
            awaitAnswer(ANSWER_MS + 2_000)
            return connect()
        }
        val now = SystemClock.elapsedRealtime()
        // The service hangs up on those who ask too often
        if (now - lastPing < PING_GAP_MS) return
        lastPing = now
        awaitAnswer(ANSWER_MS + 2_000)
        socket?.send("{}")
        main.removeCallbacks(noAnswer)
        main.postDelayed(noAnswer, ANSWER_MS)
    }

    private inner class Listener : WebSocketListener() {
        /** On the main thread, and only if it is still about the connection there is. */
        private fun here(webSocket: WebSocket, what: () -> Unit) {
            main.post { if (socket === webSocket) what() }
        }

        override fun onOpen(webSocket: WebSocket, response: Response) = here(webSocket) {
            send(JSONObject().put("messageType", "hello").put("use_webpush", true).putOpt("uaid", line.uaid))
        }

        override fun onMessage(webSocket: WebSocket, text: String) = here(webSocket) { onText(text) }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = here(webSocket) { fail("closed, $code") }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            here(webSocket) { fail(response?.code?.toString() ?: t.javaClass.simpleName) }
    }

    private fun onText(text: String) {
        val message = try {
            JSONObject(text)
        } catch (_: JSONException) {
            return
        }
        when (message.optString("messageType")) {
            "hello" -> onHello(message)
            "register" -> onRegister(message)
            "notification" -> onNotification(message)
            // An empty one: the answer to ours, or a question that wants the same back
            "", "ping" -> {
                val asked = main.hasCallbacks(noAnswer)
                main.removeCallbacks(noAnswer)
                answered()
                if (!asked) socket?.send("{}")
            }
        }
    }

    private fun onHello(message: JSONObject) {
        val uaid = message.optString("uaid")
        if (message.optInt("status") != 200 || uaid.isEmpty()) {
            // It doesn't know this phone (any more): as a new one
            line.uaid = null
            return fail("hello ${message.optInt("status")}")
        }
        main.removeCallbacks(noAnswer)
        // What waited for this phone comes right behind it
        awake(this, 3_000)
        answered()
        ready = true
        up = true
        failures = 0
        if (uaid != line.uaid) {
            line.uaid = uaid
            // Addresses belong to the phone it knew
            line.endpoint = null
        }
        askAddress()
    }

    /** Gives the page the address it waits for, or gets one first. */
    fun askAddress() {
        if (!ready) {
            if (!main.hasCallbacks(noAnswer)) connect()
            return
        }
        if (line.endpoint != null) return Push.answer(line.subscription())
        send(JSONObject().put("messageType", "register").put("channelID", line.channel).put("key", line.vapid))
    }

    private fun onRegister(message: JSONObject) {
        if (message.optString("channelID") != line.channel) return
        val endpoint = message.optString("pushEndpoint")
        if (message.optInt("status") != 200 || !endpoint.startsWith("https://")) {
            // (Push.kt gives up after a while, and says this)
            problem = "register ${message.optInt("status")}"
            return
        }
        line.endpoint = endpoint
        Push.answer(line.subscription())
    }

    private fun onNotification(message: JSONObject) {
        awake(this, 10_000)
        val channel = message.optString("channelID")
        val data = message.optString("data")
        if (channel == line.channel && data.isNotEmpty()) line.open(data)?.let { Push.show(this, it) }
        // Always, or it comes again with every new connection
        send(
            JSONObject().put("messageType", "ack").put(
                "updates",
                JSONArray().put(JSONObject().put("channelID", channel).put("version", message.optString("version")).put("code", 100)),
            ),
        )
    }

    /** Alerts were turned off: the address is given back. */
    fun end() {
        answered()
        if (ready) send(JSONObject().put("messageType", "unregister").put("channelID", line.channel).put("code", 200))
        // What was just sent still goes out
        socket?.close(1000, null)
        socket = null
        up = false
        running = null
        stopSelf()
    }

    companion object {
        private const val URL = "wss://push.services.mozilla.com/"
        private const val CHECK = "check"
        private const val ANSWER_MS = 15_000L
        private const val PING_GAP_MS = 60_000L
        private const val RETRY_MS = 5_000L
        private const val AWAKE_RETRY_MS = 30_000L
        private const val RETRY_MAX_MS = 15 * 60_000L
        private const val CHECK_EVERY_MS = 15 * 60_000L

        private val client by lazy {
            OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).pingInterval(5, TimeUnit.MINUTES).build()
        }

        /** What went wrong last, for the message when alerts can't be turned on. */
        @Volatile
        var problem = "no network"
            private set

        /** The service said hello and has not gone since. */
        @Volatile
        var up = false
            private set

        /** Main thread only. */
        private var running: LineService? = null

        /** Starts it, or has it answer the page if it runs. */
        fun start(context: Context) {
            val now = running
            if (now != null) return now.askAddress()
            try {
                ContextCompat.startForegroundService(context, Intent(context, LineService::class.java))
            } catch (e: IllegalStateException) {
                problem = e.javaClass.simpleName
                // Not from the background right now. The next start of the app tries again.
            }
        }

        fun stop(context: Context) {
            context.getSystemService(AlarmManager::class.java).cancel(checkIntent(context))
            running?.end()
        }

        private fun checkIntent(context: Context) = PendingIntent.getForegroundService(
            context, 3, Intent(context, LineService::class.java).setAction(CHECK), PendingIntent.FLAG_IMMUTABLE,
        )

        private fun planCheck(context: Context) {
            context.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY_MS, checkIntent(context),
            )
        }

        /** The phone doesn't fall asleep in the middle of it. It lets go by itself. */
        private fun awake(context: Context, ms: Long) =
            context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cha7:line").acquire(ms)
    }
}

/** What is kept about the line: who this phone is to Mozilla, the address it gave, and the key that opens the pushes. */
class Line(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("line", Context.MODE_PRIVATE)

    private fun set(name: String, value: String?) = prefs.edit { putString(name, value) }

    var uaid: String?
        get() = prefs.getString("uaid", null)
        set(value) = set("uaid", value)

    /** The address the cha7 server pushes to. */
    var endpoint: String?
        get() = prefs.getString("endpoint", null)
        set(value) = set("endpoint", value)

    /** The server that may push. Null: the line is off. */
    val vapid: String? get() = prefs.getString("vapid", null)
    val channel: String get() = prefs.getString("channel", null).orEmpty()
    private val key: PushKey? get() = prefs.getString("key", null)?.let(PushKey::read)

    /** On for this server. Another server than before gets an address and a key of its own. */
    fun turnOn(server: String) {
        if (vapid == server && key != null) return
        prefs.edit {
            putString("vapid", server)
            putString("key", PushKey.make().write())
            putString("channel", UUID.randomUUID().toString())
            remove("endpoint")
        }
    }

    fun turnOff() = prefs.edit { clear() }

    fun subscription(): Push.Subscription? {
        val own = key ?: return null
        return Push.Subscription(endpoint ?: return null, own.p256dh, own.auth)
    }

    /** What a push says, or null if this phone's key doesn't open it. */
    fun open(data: String): ByteArray? = try {
        key?.open(Base64.decode(data, Base64.URL_SAFE))
    } catch (_: GeneralSecurityException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }
}

/** After the phone started, or this app was updated: the line comes back without opening the app. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action !in setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)) return
        if (Line(context).vapid != null) LineService.start(context)
    }
}
