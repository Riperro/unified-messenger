// SPDX-License-Identifier: AGPL-3.0-or-later
package com.unifiedmessenger.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.*
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject

/** Shows the app's screens (the same ones as on a computer) from the core running on this phone. */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermission: PermissionRequest? = null
    private var pendingChat: String? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val data = r.data
        val uris = when {
            r.resultCode != RESULT_OK || data == null -> null
            data.clipData != null -> Array(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        fileCallback?.onReceiveValue(uris)
        fileCallback = null
    }

    private val askMedia = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val req = pendingPermission ?: return@registerForActivityResult
        pendingPermission = null
        val ok = req.resources.filter {
            (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && granted[Manifest.permission.RECORD_AUDIO] != false) ||
                (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && granted[Manifest.permission.CAMERA] != false)
        }
        if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
    }

    private val askNotify = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    private val google = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val json = r.data?.getStringExtra("result") ?: JSONObject().put("cancelled", true).toString()
        web.evaluateJavascript("window.__umGoogleDone && window.__umGoogleDone(${JSONObject.quote(json)})", null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
        }
        web.addJavascriptInterface(Bridge(), "umAndroid")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val u = req.url
                if (u.host == "127.0.0.1") return false
                // Links in messages open in the phone's browser.
                try { startActivity(Intent(Intent.ACTION_VIEW, u)) } catch (_: Exception) {}
                return true
            }
            override fun onPageFinished(view: WebView, url: String) {
                pendingChat?.let { openChat(it); pendingChat = null }
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(v: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = cb
                val i = params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                return try { pickFiles.launch(i); true } catch (_: Exception) { fileCallback = null; false }
            }
            override fun onPermissionRequest(req: PermissionRequest) {
                runOnUiThread {
                    val need = mutableListOf<String>()
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in req.resources) need += Manifest.permission.RECORD_AUDIO
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in req.resources) need += Manifest.permission.CAMERA
                    if (need.isEmpty()) { req.deny(); return@runOnUiThread }
                    pendingPermission = req
                    askMedia.launch(need.toTypedArray())
                }
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // The screens close an open chat on Back; at the chat list, leave the app running.
                web.evaluateJavascript("window.__umBack ? window.__umBack() : false") { r ->
                    if (r != "true") moveTaskToBack(true)
                }
            }
        })
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)

        pendingChat = intent.getStringExtra("chatKey")
        web.loadDataWithBaseURL(null, LOADING, "text/html", "utf-8", null)
        NodeService.listener = { url -> runOnUiThread { web.loadUrl(url) } }
        NodeService.url?.let { web.loadUrl(it) }
        NodeService.start(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra("chatKey")?.let { openChat(it) }
    }

    private fun openChat(key: String) {
        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('um-open-chat',{detail:${JSONObject.quote(key)}}))", null)
    }

    override fun onResume() { super.onResume(); NodeService.sendToCore("""{"type":"focus","focused":true}""") }
    override fun onPause() { super.onPause(); NodeService.sendToCore("""{"type":"focus","focused":false}""") }

    override fun onDestroy() {
        NodeService.listener = null
        web.destroy()
        super.onDestroy()
    }

    inner class Bridge {
        @JavascriptInterface fun googleSignIn() {
            runOnUiThread { google.launch(Intent(this@MainActivity, GoogleSignInActivity::class.java)) }
        }
        @JavascriptInterface fun platform(): String = "android"
    }

    companion object {
        private const val LOADING = """<html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:90vh;color:#555;background:#eef1f5">
            <div style="text-align:center"><div style="font-size:20px;margin-bottom:8px">Unified Messenger</div><div>Starting…</div></div></body></html>"""
    }
}
