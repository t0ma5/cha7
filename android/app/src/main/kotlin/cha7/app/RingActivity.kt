package cha7.app

import android.app.KeyguardManager
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat

/**
 * "Incoming call" over the lock screen. It doesn't know who calls. Open unlocks the phone and opens cha7, which shows
 * who it is and has the Accept button.
 */
class RingActivity : ComponentActivity() {
    private val main = Handler(Looper.getMainLooper())
    private val close = Runnable { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        val dark = SystemBarStyle.dark(ContextCompat.getColor(this, R.color.background))
        enableEdgeToEdge(dark, dark)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.ring)
        findViewById<Button>(R.id.silence).setOnClickListener { Alerts.endRing(this) }
        findViewById<Button>(R.id.open).setOnClickListener { open() }
        Alerts.onRingEnd = { finish() }
        main.postDelayed(close, Alerts.RING_MS)
    }

    private fun open() {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) return openApp()
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = openApp()
        })
    }

    private fun openApp() {
        startActivity(Intent(this, MainActivity::class.java))
        Alerts.endRing(this)
        finish()
    }

    override fun onDestroy() {
        main.removeCallbacks(close)
        Alerts.onRingEnd = null
        super.onDestroy()
    }
}
