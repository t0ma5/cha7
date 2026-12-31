package cha7.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** cha7 from the person's own server, in a WebView. What a WebView can't do goes over `cha7Shell` (web/src/lib/shell.ts). */
class MainActivity : ComponentActivity() {
    private val prefs by lazy { getSharedPreferences("shell", MODE_PRIVATE) }

    /** "https://chat.example.com", nothing after it. Empty: not set up yet. */
    private var server: String
        get() = prefs.getString("server", "").orEmpty()
        set(value) = prefs.edit { putString("server", value) }

    private lateinit var root: FrameLayout
    private lateinit var setup: View
    private var web: WebView? = null
    private var inCall = false

    /** The person just turned alerts on: Android's box about the battery may come. Later the page registers by itself. */
    private var turningOn = false

    private val saver by lazy { Saver(applicationContext) }

    /** What another app shared, and the page that takes it. */
    @Volatile
    private var shared: Shared? = null
    private var offered = false

    /** The chat whose notification was tapped, until the page takes it. */
    private var chat: String? = null
    private var shareTo: JavaScriptReplyProxy? = null

    private val main = Handler(Looper.getMainLooper())

    /** The page, to ask it something. */
    private var port: JavaScriptReplyProxy? = null
    private var visible = false

    /** The page's timers stand still. (For every WebView of the app, until they are started again.) */
    private var resting = false

    /** Android took the page's memory while nobody looked: a new one when the app is opened. */
    private var pageGone = false

    /** Some time in the background: may the page rest? Only it knows. If not, it is asked again later. */
    private val askRest = object : Runnable {
        override fun run() {
            if (visible || resting || web == null) return
            if (!inCall) port?.postMessage(JSONObject().put("t", "idle").toString())
            main.postDelayed(this, REST_AFTER_MS)
        }
    }

    private var onPermissions: (() -> Unit)? = null
    private val askPermissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val next = onPermissions
        onPermissions = null
        next?.invoke()
    }

    private var onFiles: ValueCallback<Array<Uri>>? = null
    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        onFiles?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data) ?: several(result.data))
        onFiles = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val dark = SystemBarStyle.dark(ContextCompat.getColor(this, R.color.background))
        enableEdgeToEdge(dark, dark)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.main)
        root = findViewById(R.id.root)
        setup = findViewById(R.id.setup)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val address = findViewById<EditText>(R.id.address)
        findViewById<Button>(R.id.connect).setOnClickListener { connect(address.text.toString()) }
        findViewById<View>(R.id.github).setOnClickListener { start(Intent(Intent.ACTION_VIEW, REPO.toUri())) }
        address.setOnEditorActionListener { _, action, _ ->
            (action == EditorInfo.IME_ACTION_GO).also { if (it) connect(address.text.toString()) }
        }
        onBackPressedDispatcher.addCallback(this) {
            val page = web
            if (page != null && setup.visibility != View.VISIBLE && page.canGoBack()) page.goBack() else moveTaskToBack(true)
        }

        if (savedInstanceState == null) take(intent)
        if (server.isEmpty()) showSetup("") else openPage("$server/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    override fun onStart() {
        super.onStart()
        visible = true
        main.removeCallbacks(askRest)
        wakePage()
        if (pageGone) {
            pageGone = false
            openPage("$server/")
        }
    }

    override fun onStop() {
        visible = false
        main.postDelayed(askRest, REST_AFTER_MS)
        super.onStop()
    }

    private fun restPage() {
        val page = web ?: return
        if (visible || inCall || resting) return
        resting = true
        if (BuildConfig.DEBUG) Log.d("cha7", "the page rests")
        main.removeCallbacks(askRest)
        page.pauseTimers()
    }

    private fun wakePage() {
        if (!resting) return
        resting = false
        if (BuildConfig.DEBUG) Log.d("cha7", "the page goes on")
        web?.resumeTimers()
        if (!visible) main.postDelayed(askRest, REST_AFTER_MS)
    }

    override fun onResume() {
        super.onResume()
        Alerts.inFront = true
        Alerts.clear(this)
        if (inCall) CallService.start(this) else Updates.look(this)
        // Android may have ended it
        if (Line(this).vapid != null) LineService.start(this)
    }

    override fun onPause() {
        Alerts.inFront = false
        super.onPause()
    }

    override fun onDestroy() {
        CallService.stop(this)
        removePage()
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    // ---------- The server's address ----------

    private fun showSetup(message: String) {
        setup.visibility = View.VISIBLE
        web?.visibility = View.GONE
        findViewById<TextView>(R.id.message).text = message
        if (server.isNotEmpty()) findViewById<EditText>(R.id.address).setText(server)
    }

    /** Takes "chat.example.com" or a whole link to it (an invite), and opens it if a cha7 server answers there. */
    private fun connect(text: String) {
        // Some keyboards put a space after each dot
        val typed = text.filterNot(Char::isWhitespace)
        val link = (if (typed.contains("://")) typed else "https://$typed").toUri()
        val host = link.host
        if (link.scheme != "https" || host.isNullOrEmpty() || link.userInfo != null) {
            return showSetup(getString(R.string.bad_address))
        }
        val origin = "https://" + host.lowercase() + if (link.port == -1 || link.port == 443) "" else ":${link.port}"
        WindowCompat.getInsetsController(window, root).hide(WindowInsetsCompat.Type.ime())
        val button = findViewById<Button>(R.id.connect)
        button.isEnabled = false
        findViewById<TextView>(R.id.message).text = getString(R.string.connecting)
        thread {
            val why = whyNot(origin, host)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                button.isEnabled = true
                if (why != null) return@runOnUiThread showSetup(why)
                if (origin != server) {
                    // The port to the page is tied to one address
                    server = origin
                    removePage()
                }
                val page = link.buildUpon().scheme("https").encodedAuthority(origin.removePrefix("https://")).build().toString()
                openPage(page)
            }
        }
    }

    /**
     * Null: a cha7 server answers there. Else what to tell the person, with the cause in brackets. A phone's connection
     * often fails once, so it is tried again.
     */
    private fun whyNot(origin: String, host: String): String? {
        var why = ""
        repeat(TRIES) { n ->
            if (n > 0) Thread.sleep(1000)
            why = try {
                val request = Request.Builder().url("$origin/version.json").build()
                client.newCall(request).execute().use {
                    // Only the first few KB: whatever answers there could send without end
                    val cha7 = it.code == 200 && JSONObject(it.peekBody(MAX_VERSION_BYTES).string()).has("build")
                    if (cha7) return null
                    getString(R.string.no_server, host, it.code.toString())
                }
            } catch (_: JSONException) {
                getString(R.string.no_server, host, "200")
            } catch (e: IOException) {
                getString(R.string.unreachable, host, e.javaClass.simpleName)
            } catch (_: IllegalArgumentException) {
                return getString(R.string.bad_address)
            }
        }
        return why
    }

    // ---------- The page ----------

    private fun removePage() {
        // Or the next page's timers would stand still too
        wakePage()
        port = null
        web?.let {
            root.removeView(it)
            it.destroy()
        }
        web = null
    }

    private fun openPage(url: String) {
        val page = web ?: createPage() ?: return
        setup.visibility = View.GONE
        page.visibility = View.VISIBLE
        page.loadUrl(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createPage(): WebView? {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            showSetup(getString(R.string.old_webview))
            return null
        }
        // The emulator test looks into the page. Not possible in a release.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val page = WebView(this)
        page.setBackgroundColor(ContextCompat.getColor(this, R.color.background))
        page.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // The ring tone of a call, and the other side's voice, start without a tap
            mediaPlaybackRequiresUserGesture = false
        }
        page.webViewClient = Client()
        page.webChromeClient = Chrome()
        // Only this server's own page gets the port, and only the page itself, not a frame in it
        WebViewCompat.addWebMessageListener(page, "cha7Shell", setOf(server)) { _, message, _, isMainFrame, reply ->
            if (!isMainFrame) return@addWebMessageListener
            if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                saver.piece(message.arrayBuffer) { answerSave(reply, it) }
            } else {
                message.data?.let { onPageMessage(it, reply) }
            }
        }
        root.addView(page, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = page
        return page
    }

    private fun answerSave(reply: JavaScriptReplyProxy, ok: Boolean) =
        reply.postMessage(JSONObject().put("t", "save").put("ok", ok).toString())

    private fun onPageMessage(text: String, reply: JavaScriptReplyProxy) {
        val message = try {
            JSONObject(text)
        } catch (_: JSONException) {
            return
        }
        port = reply
        when (message.optString("t")) {
            "idle" -> restPage()
            "perm" -> withPermissions(notificationPermission()) {
                val allowed = getSystemService(NotificationManager::class.java).areNotificationsEnabled()
                turningOn = allowed
                reply.postMessage(JSONObject().put("t", "perm").put("on", allowed).toString())
                if (allowed) askFullScreen()
            }
            "push" -> Push.register(applicationContext, message.optString("vapid")) { sub ->
                val answer = JSONObject().put("t", "sub")
                if (sub != null) answer.put("endpoint", sub.endpoint).put("p256dh", sub.p256dh).put("auth", sub.auth)
                reply.postMessage(answer.toString())
                if (turningOn && !isFinishing && !isDestroyed) {
                    if (sub != null) askBattery() else explainPush()
                }
                turningOn = false
            }
            "unpush" -> Push.unregister(applicationContext)
            "save" -> {
                val canTake = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
                if (!canTake) return answerSave(reply, false)
                saver.begin(message.optString("name"), message.optString("type"), message.optLong("size")) { answerSave(reply, it) }
            }
            "share" -> {
                shareTo = if (message.optBoolean("on")) reply else null
                offerShared()
                offerChat()
            }
            "ring" -> {
                val name = message.optString("name").take(MAX_NAME).ifEmpty { null }
                if (message.optBoolean("on")) wakePage()
                if (message.optBoolean("on")) Alerts.ring(this, fromPage = true, name = name) else Alerts.endRing(this)
            }
            "notify" -> {
                val (pub, title) = message.optString("pub") to message.optString("title").take(MAX_NAME)
                if (pub.isNotEmpty() && pub.length <= MAX_NAME) Alerts.from(this, pub, title, message.optString("body").take(MAX_BODY))
            }
            "unnotify" -> Alerts.clear(this)
            "checks" -> reply.postMessage(checks().toString())
            "setting" -> openSetting(message.optString("what"))
            "call" -> {
                inCall = message.optBoolean("on")
                if (inCall) wakePage()
                if (inCall) CallService.start(this) else CallService.stop(this)
            }
        }
    }

    /** What alerts need on this phone, for the page's "Check alerts". */
    private fun checks(): JSONObject {
        val manager = getSystemService(NotificationManager::class.java)
        return JSONObject()
            .put("t", "checks")
            .put("version", BuildConfig.VERSION_NAME)
            .put("notify", manager.areNotificationsEnabled() && Alerts.channelsOn(this))
            .put("full", Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || manager.canUseFullScreenIntent())
            .put("battery", getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
            .put("via", Push.via(this))
            .put("up", LineService.up)
            .put("problem", LineService.problem)
    }

    @SuppressLint("BatteryLife")
    private fun openSetting(what: String) = start(
        when (what) {
            "notify" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            "full" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, "package:$packageName".toUri())
            } else {
                appSettings()
            }
            "battery" -> Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri())
            else -> appSettings()
        },
    )

    private fun appSettings() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:$packageName".toUri())

    /** What went wrong, in the words of whoever can fix it: the page only knows that it failed. */
    private fun explainPush() {
        AlertDialog.Builder(this)
            .setMessage(getString(R.string.no_push, Push.problem, BuildConfig.VERSION_NAME))
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    /**
     * On a phone without Google this app waits for the pushes itself. Android must not put it to sleep for that. Asked
     * once, when alerts are turned on.
     */
    @SuppressLint("BatteryLife")
    private fun askBattery() {
        if (Line(this).vapid == null || getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return
        start(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri()))
    }

    // ---------- Shared from another app, and a tapped notification ----------

    private fun take(intent: Intent) {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        if (intent.action == Alerts.ACTION_CHAT) {
            chat = intent.getStringExtra(Alerts.EXTRA_CHAT)
            return offerChat()
        }
        shared = Shared.from(this, intent) ?: return
        offered = false
        offerShared()
    }

    private fun offerChat() {
        val page = shareTo ?: return
        val tapped = chat ?: return
        chat = null
        page.postMessage(JSONObject().put("t", "open").put("pub", tapped).toString())
    }

    /** Once, to the page that asks "which chat?". Until there is one (no account yet, locked) it waits. */
    private fun offerShared() {
        val page = shareTo ?: return
        val what = shared ?: return
        if (offered || what.stale) return
        offered = true
        page.postMessage(what.offer(contentResolver).toString())
    }

    // ---------- Permissions ----------

    private fun notificationPermission() =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()

    private fun has(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    /** Asks for what is missing, then goes on, whatever the answer was. */
    private fun withPermissions(wanted: List<String>, next: () -> Unit) {
        val missing = wanted.filterNot(::has)
        if (missing.isEmpty() || onPermissions != null) return next()
        onPermissions = next
        askPermissions.launch(missing.toTypedArray())
    }

    /** From Android 14 on, a call shows over the lock screen only if this is allowed. Asked each time alerts are turned on. */
    private fun askFullScreen() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        if (getSystemService(NotificationManager::class.java).canUseFullScreenIntent()) return
        start(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, "package:$packageName".toUri()))
    }

    private fun start(intent: Intent) {
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            // nothing on this phone opens it
        }
    }

    private fun several(data: Intent?): Array<Uri>? {
        val clip = data?.clipData ?: return null
        return Array(clip.itemCount) { clip.getItemAt(it).uri }
    }

    private fun isServer(url: Uri) =
        url.scheme == "https" && url.encodedAuthority?.lowercase() == server.removePrefix("https://")

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (isServer(url)) return false
            // Everything else belongs in the browser, the maps app or the phone app
            if (url.scheme in OUTSIDE) start(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
            return true
        }

        /** What was shared from another app: read from there, never asked of the server. */
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val path = request.url.path.orEmpty()
            if (!path.startsWith(Shared.PATH) || !isServer(request.url)) return null
            return shared?.answer(contentResolver, path) ?: Shared.none()
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            // A page that starts anew is in no call, saves nothing and has not asked for anything yet
            shareTo = null
            port = null
            saver.cancel()
            inCall = false
            turningOn = false
            CallService.stop(this@MainActivity)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) showSetup(getString(R.string.no_connection))
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // Android took the page's memory, or it crashed: a new one
            inCall = false
            CallService.stop(this@MainActivity)
            removePage()
            // In the background it would only be taken again. Pushes come without it.
            if (visible) openPage("$server/") else pageGone = true
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            if (!isServer(request.origin)) return request.deny()
            val wanted = request.resources.mapNotNull(PERMISSIONS::get)
            withPermissions(wanted) {
                val granted = request.resources.filter { r -> PERMISSIONS[r]?.let(::has) == true }
                if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
                // The call began before the microphone was allowed
                if (inCall) CallService.start(this@MainActivity)
            }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            onFiles?.onReceiveValue(null)
            onFiles = callback
            val intent = params.createIntent()
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            return try {
                pickFiles.launch(intent)
                true
            } catch (_: ActivityNotFoundException) {
                onFiles = null
                false
            }
        }
    }

    private companion object {
        const val MAX_VERSION_BYTES = 4096L
        const val REPO = "https://github.com/t0ma5/cha7"
        const val TRIES = 3
        val REST_AFTER_MS = if (BuildConfig.DEBUG) 30_000L else 5 * 60_000L
        const val MAX_NAME = 100
        const val MAX_BODY = 200

        /** Tries a host's addresses side by side, as a browser does: one that doesn't answer (often IPv6) holds nothing up. */
        val client by lazy {
            OkHttpClient.Builder().fastFallback(true).followRedirects(false).connectTimeout(10, TimeUnit.SECONDS)
                .callTimeout(15, TimeUnit.SECONDS).build()
        }
        val OUTSIDE = setOf("https", "http", "mailto", "tel", "geo")
        val PERMISSIONS = mapOf(
            PermissionRequest.RESOURCE_AUDIO_CAPTURE to Manifest.permission.RECORD_AUDIO,
            PermissionRequest.RESOURCE_VIDEO_CAPTURE to Manifest.permission.CAMERA,
        )
    }
}
