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

class Cha7App : Application() {
    override fun onCreate() {
        super.onCreate()
        Alerts.createChannels(this)
    }
}

/**
 * "New message", "Incoming call", "In a call" and "Waiting for messages". None of them says who: this app doesn't know,
 * only the page does.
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

    /** As long as a call can ring (CALL_RING_MS in shared/src/payload.ts). */
    const val RING_MS = 60_000L

    /** The push and the page can both tell of one call: the second one doesn't start the ringing again. */
    private const val SAME_RING_MS = 15_000L

    private const val WAKE_AFTER_MS = 2_000L
    private const val SCREEN_MS = 30_000L

    /** The app is on the screen: the page shows and rings by itself. */
    @Volatile
    var inFront = false

    private var lastRing = -SAME_RING_MS

    /** Closes the ringing screen, if there is one. */
    var onRingEnd: (() -> Unit)? = null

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
        if (inFront) return
        manager(context).notify(
            ID_MESSAGE,
            base(context, MESSAGES, R.drawable.ic_message, R.string.new_message)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .build(),
        )
    }

    /** Rings until it is opened, silenced or over. Over the lock screen where Android lets this app do that. */
    @SuppressLint("FullScreenIntentPolicy")
    @Synchronized
    fun ring(context: Context) {
        if (inFront) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastRing < SAME_RING_MS) return
        lastRing = now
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
            .setTimeoutAfter(RING_MS)
            .setFullScreenIntent(screen, true)
            .addAction(0, context.getString(R.string.silence), silence)
            .addAction(0, context.getString(R.string.open), openApp(context))
            .build()
        // The sound goes on until the notification is gone
        ring.flags = ring.flags or Notification.FLAG_INSISTENT
        manager(context).notify(ID_RING, ring)
        wake(context)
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
        Handler(Looper.getMainLooper()).postDelayed({
            val rings = manager(context).activeNotifications.any { it.id == ID_RING }
            if (rings && !power.isInteractive) {
                power.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "cha7:screen")
                    .acquire(SCREEN_MS)
            }
        }, WAKE_AFTER_MS)
    }

    fun endRing(context: Context) {
        manager(context).cancel(ID_RING)
        onRingEnd?.invoke()
    }

    /** The app is opened: what these said is on the screen now. */
    fun clear(context: Context) {
        manager(context).cancel(ID_MESSAGE)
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
    override fun onReceive(context: Context, intent: Intent) = Alerts.endRing(context)
}
