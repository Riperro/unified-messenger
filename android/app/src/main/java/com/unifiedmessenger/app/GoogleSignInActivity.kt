// SPDX-License-Identifier: AGPL-3.0-or-later
package com.unifiedmessenger.app

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Bundle
import android.webkit.*
import androidx.activity.ComponentActivity
import org.json.JSONObject

/**
 * Google Messages pairing: the person signs in to Google here, on Google's own
 * page, and we hand the Google cookies (and a BotGuard token, made by Google's
 * own script) to the core, which finishes pairing like Google's web client does.
 * Nothing is typed or seen by the app.
 */
class GoogleSignInActivity : ComponentActivity() {
    private lateinit var web: WebView
    private var done = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val cm = CookieManager.getInstance()
        cm.removeAllCookies(null)
        web = WebView(this)
        setContentView(web)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        // Google refuses sign-in inside app web views, so present a normal mobile browser.
        web.settings.userAgentString = web.settings.userAgentString.replace("; wv", "").replace(Regex("Version/[0-9.]+ "), "")
        cm.setAcceptThirdPartyCookies(web, true)
        web.addJavascriptInterface(object {
            @JavascriptInterface fun token(t: String) { runOnUiThread { finishWith(t) } }
        }, "umBotguard")
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                val u = android.net.Uri.parse(url)
                if (done || u.host != "messages.google.com" || u.path?.startsWith("/web/config") != true) return
                done = true
                // Google's own script makes the anti-bot token, as on messages.google.com.
                val js = assets.open("gm-botguard.js").bufferedReader().readText()
                    .lines().filterNot { it.trimStart().startsWith("//") }.joinToString("\n")
                view.evaluateJavascript("""Promise.resolve($js).then(r => umBotguard.token((r && r.botguard_token) || ""), () => umBotguard.token(""))""", null)
                view.postDelayed({ finishWith("") }, 30000)
            }
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val h = req.url.host ?: return true
                return !(h == "google.com" || h.endsWith(".google.com") || h.endsWith(".gstatic.com") || h.endsWith(".googleusercontent.com"))
            }
        }
        web.loadUrl("https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config")
    }

    private var finished = false

    private fun finishWith(token: String) {
        if (finished) return
        finished = true
        val cm = CookieManager.getInstance()
        val cookies = JSONObject()
        for (site in listOf("https://messages.google.com", "https://google.com")) {
            cm.getCookie(site)?.split(";")?.forEach {
                val i = it.indexOf('=')
                val name = if (i > 0) it.substring(0, i).trim() else ""
                if (name.isNotEmpty() && !cookies.has(name)) cookies.put(name, it.substring(i + 1).trim())
            }
        }
        val r = JSONObject().put("cookies", cookies).put("botguard", token)
        setResult(RESULT_OK, Intent().putExtra("result", r.toString()))
        cm.removeAllCookies(null)
        finish()
    }

    override fun onDestroy() { web.destroy(); super.onDestroy() }
}
