package cha7.app

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** Keeps the app and its microphone going during a call while another app is in front. The call itself is in the page. */
class CallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            ServiceCompat.startForeground(
                this, Alerts.ID_ONGOING, Alerts.ongoing(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
        } catch (_: RuntimeException) {
            // Android doesn't allow it right now: the call then only runs while the app is in front
            stopSelf()
        }
        return START_NOT_STICKY
    }

    /** Swiped away: the page is gone, and the call with it. */
    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    companion object {
        fun start(context: Context) {
            // Android refuses a microphone service without the permission. The page asks for it when the call begins.
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            if (granted != PackageManager.PERMISSION_GRANTED || !Alerts.inFront) return
            ContextCompat.startForegroundService(context, Intent(context, CallService::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, CallService::class.java))
        }
    }
}
