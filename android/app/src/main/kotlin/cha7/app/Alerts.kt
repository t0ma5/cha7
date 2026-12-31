package cha7.app

import android.annotation.SuppressLint
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri

class Cha7App : Application() {
    override fun onCreate() {
        super.onCreate()
        Alerts.createChannels(this)
    }
}

/**
 * "New message", "Incoming call", "In a call" and "Waiting for messages". This app itself never knows who: a push doesn't
 * say it. Names come from the page, while it still runs and if the person wants them ([from], and `name` in [ring]).
 */
object Alerts {
    private const val MESSAGES = "messages"
    private const val CALLS = "calls"
    private const val ONGOING = "ongoing"
    private const val LINE = "line"

    private const val ID_MESSAGE = 1
    private const val ID_RING = 2
    const val ID_ONGOING = 3
    const val ID_LINE = 4

    /** One per chat, told apart by the chat's key as tag. */
    private const val ID_CHAT = 5
    const val ACTION_CHAT = "cha7.app.CHAT"
    const val EXTRA_CHAT = "chat"

    /** As long as a call can ring (CALL_RING_MS in shared/src/payload.ts). */
    const val RING_MS = 60_000L

    /** The push and the page can both tell of one call: the second one doesn't start the ringing again. */
    private const val SAME_RING_MS = 15_000L

    /** The page says who calls right after it says that it rings. */
    private const val NAME_WAIT_MS = 400L

    /** After this, a change of the notification doesn't end the ring tone. */
    private const val SETTLED_MS = 1_500L

    private const val SAME_MESSAGE_MS = 10_000L
    private const val WAKE_AFTER_MS = 2_000L
    private const val SCREEN_MS = 30_000L

    /** The app is on the screen: the page shows and rings by itself. */
    @Volatile
    var inFront = false

    private var lastRing = -SAME_RING_MS

    /** The person tapped Silence on it. */
    private var silenced = false

    /** Closes the ringing screen, if there is one. */
    var onRingEnd: (() -> Unit)? = null

    /** Who calls, if the page said so. */
    var caller: String? = null
        private set

    /** The ringing screen, while there is one: the name came. */
    var onCaller: (() -> Unit)? = null

    /** When the page last told of a message by name: the push about the same one says nothing new then. */
    private var lastNamed = -SAME_MESSAGE_MS

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    fun createChannels(context: Context) {
        val messages = NotificationChannel(
            MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH,
        )
        val calls = NotificationChannel(
            CALLS, context.getString(R.string.channel_calls), NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 600, 400, 600, 1400)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val ongoing = NotificationChannel(
            ONGOING, context.getString(R.string.channel_ongoing), NotificationManager.IMPORTANCE_LOW,
        )
        // No sound and no icon in the status bar: it is only there because Android wants it
        val line = NotificationChannel(LINE, context.getString(R.string.channel_line), NotificationManager.IMPORTANCE_MIN)
        manager(context).createNotificationChannels(listOf(messages, calls, ongoing, line))
    }

    /** Neither messages nor calls were switched off in Android's settings. */
    fun channelsOn(context: Context) = listOf(MESSAGES, CALLS).all {
        manager(context).getNotificationChannel(it)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun openApp(context: Context): PendingIntent = PendingIntent.getActivity(
        context, 0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun base(context: Context, channel: String, icon: Int, text: Int) =
        NotificationCompat.Builder(context, channel)
            .setSmallIcon(icon)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(text))
            .setContentIntent(openApp(context))

    fun message(context: Context) {
        if (inFront || SystemClock.elapsedRealtime() - lastNamed < SAME_MESSAGE_MS) return
        manager(context).notify(
            ID_MESSAGE,
            base(context, MESSAGES, R.drawable.ic_message, R.string.new_message)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .build(),
        )
    }

    /** From the page: who wrote, or in which group. On a lock screen that hides contents it is "New message". */
    fun from(context: Context, chat: String, title: String, text: String) {
        if (inFront) return
        lastNamed = SystemClock.elapsedRealtime()
        manager(context).cancel(ID_MESSAGE)
        val open = PendingIntent.getActivity(
            context, 0,
            Intent(context, MainActivity::class.java).setAction(ACTION_CHAT).setData("cha7:$chat".toUri())
                .putExtra(EXTRA_CHAT, chat).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        manager(context).notify(
            chat, ID_CHAT,
            base(context, MESSAGES, R.drawable.ic_message, R.string.new_message)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(open)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(base(context, MESSAGES, R.drawable.ic_message, R.string.new_message).build())
                .setAutoCancel(true)
                .build(),
        )
    }

    fun clearNames(context: Context) =
        manager(context).activeNotifications.filter { it.id == ID_CHAT }.forEach { manager(context).cancel(it.tag, it.id) }

    private fun rings(context: Context) = manager(context).activeNotifications.any { it.id == ID_RING }

    private val main = Handler(Looper.getMainLooper())

    /** It rings, as far as this app knows. (Android's own list lags behind for a moment.) */
    private var on = false

    /** What the ringing does in a moment: start, or show the name. */
    private var soon: Runnable? = null

    private fun soon(ms: Long, what: () -> Unit) {
        soon?.let(main::removeCallbacks)
        soon = Runnable(what).also { main.postDelayed(it, ms) }
    }

    /**
     * Rings until it is opened, silenced or over. Over the lock screen where Android lets this app do that.
     *
     * Android stops the ring tone for good when the notification changes within a second after it started. So the page's
     * ring waits a moment for the name that comes right behind it, and a name for a call that rings already waits too.
     */
    @Synchronized
    fun ring(context: Context, fromPage: Boolean = false, name: String? = null) {
        if (inFront) return
        val since = SystemClock.elapsedRealtime() - lastRing
        if (on && since < RING_MS) {
            if (name != null && name != caller) {
                caller = name
                onCaller?.invoke()
                // The ring tone starts anew with it
                soon(maxOf(0, SETTLED_MS - since)) {
                    val left = RING_MS - (SystemClock.elapsedRealtime() - lastRing)
                    if (left > 0 && rings(context)) manager(context).notify(ID_RING, ringing(context, left))
                }
            }
            if (fromPage || since < SAME_RING_MS) return
        } else if (since < SAME_RING_MS && (!fromPage || silenced)) {
            // A late push about a call that is over (the page knows better), or one that was silenced
            return
        }
        if (!fromPage || name != null) return start(context, name)
        // (The phone could fall asleep in between.)
        context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cha7:ring")
            .acquire(NAME_WAIT_MS + 1000)
        soon(NAME_WAIT_MS) { start(context, null) }
    }

    private fun start(context: Context, name: String?) {
        soon?.let(main::removeCallbacks)
        if (inFront) return
        on = true
        silenced = false
        lastRing = SystemClock.elapsedRealtime()
        caller = name
        onCaller?.invoke()
        manager(context).notify(ID_RING, ringing(context, RING_MS))
        wake(context)
    }

    @SuppressLint("FullScreenIntentPolicy")
    private fun ringing(context: Context, left: Long): Notification {
        val screen = PendingIntent.getActivity(
            context, 1,
            Intent(context, RingActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val silence = PendingIntent.getBroadcast(
            context, 2, Intent(context, SilenceReceiver::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val ring = base(context, CALLS, R.drawable.ic_call, R.string.incoming_call)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setTimeoutAfter(left)
            .setFullScreenIntent(screen, true)
            .addAction(0, context.getString(R.string.silence), silence)
            .addAction(0, context.getString(R.string.open), openApp(context))
            .apply { caller?.let { setContentTitle(it) } }
            .build()
        // The sound goes on until the notification is gone
        ring.flags = ring.flags or Notification.FLAG_INSISTENT
        return ring
    }

    /**
     * Some phones ring but keep the screen dark: this app may not show over the lock screen there. Then at least the
     * screen goes on, with the notification and its buttons. Not at once: Android gets the time to show the ringing screen.
     */
    @Suppress("DEPRECATION") // The other ways need a window, and that is what is missing here
    private fun wake(context: Context) {
        val power = context.getSystemService(PowerManager::class.java)
        if (power.isInteractive) return
        power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cha7:ring").acquire(WAKE_AFTER_MS + 1000)
        main.postDelayed({
            if (rings(context) && !power.isInteractive) {
                power.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "cha7:screen")
                    .acquire(SCREEN_MS)
            }
        }, WAKE_AFTER_MS)
    }

    fun endRing(context: Context) {
        soon?.let(main::removeCallbacks)
        on = false
        manager(context).cancel(ID_RING)
        caller = null
        onRingEnd?.invoke()
    }

    fun silence(context: Context) {
        silenced = true
        endRing(context)
    }

    /** A push says that the call is over. The next one rings at once, even if it is the same person trying again. */
    @Synchronized
    fun callOver(context: Context) {
        endRing(context)
        lastRing = -SAME_RING_MS
    }

    /** The app is opened: what these said is on the screen now. */
    fun clear(context: Context) {
        manager(context).cancel(ID_MESSAGE)
        clearNames(context)
        endRing(context)
    }

    /** While this phone's own line to the push service is open (Line.kt). */
    fun line(context: Context): Notification =
        base(context, LINE, R.drawable.ic_message, R.string.line_open)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setShowWhen(false)
            .build()

    fun ongoing(context: Context): Notification =
        base(context, ONGOING, R.drawable.ic_call, R.string.in_call)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
}

/** "Silence" on the notification of a call. The caller isn't told: only the page could do that. */
class SilenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Alerts.silence(context)
}
