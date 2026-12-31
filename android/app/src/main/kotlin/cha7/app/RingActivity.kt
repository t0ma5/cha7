package cha7.app

import android.app.KeyguardManager
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat

/**
 * "Incoming call" over the lock screen. It says who only if the page did (Alerts.kt). Open unlocks the phone and opens cha7, which shows
 * who it is and has the Accept button.
 */
class RingActivity : ComponentActivity() {
    private val main = Handler(Looper.getMainLooper())
    private val close = Runnable { finish() }
    private val ended: () -> Unit = { finish() }
    private val named: () -> Unit = { showCaller() }

    override fun onCreate(savedInstanceState: Bundle?) {
        val dark = SystemBarStyle.dark(ContextCompat.getColor(this, R.color.background))
        enableEdgeToEdge(dark, dark)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.ring)
        findViewById<Button>(R.id.silence).setOnClickListener {
            Alerts.silence(this)
            finish()
        }
        findViewById<Button>(R.id.open).setOnClickListener { open() }
        Alerts.onRingEnd = ended
        Alerts.onCaller = named
        showCaller()
        main.postDelayed(close, Alerts.RING_MS)
    }

    /** It rings anew while this is still there. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        showCaller()
        main.removeCallbacks(close)
        main.postDelayed(close, Alerts.RING_MS)
    }

    private fun showCaller() {
        findViewById<TextView>(R.id.what).text =
            Alerts.caller?.let { getString(R.string.calling, it) } ?: getString(R.string.incoming_call)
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
        // Android may do this late, when the next call already has a screen of its own
        if (Alerts.onRingEnd === ended) Alerts.onRingEnd = null
        if (Alerts.onCaller === named) Alerts.onCaller = null
        super.onDestroy()
    }
}
