// SPDX-License-Identifier: AGPL-3.0-or-later
package com.unifiedmessenger.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.Socket
import java.security.SecureRandom

/**
 * Runs the app core (Node with core/mobile.mjs) for as long as the app is
 * installed and the person hasn't stopped it, so messages keep arriving with
 * the window closed. Android requires a lasting notification for that.
 * The core tells us about new messages over a local socket, and we post them.
 */
class NodeService : Service() {
    companion object {
        const val CHANNEL_SERVICE = "service"
        const val CHANNEL_MESSAGES = "messages"
        const val NODE_CHANNEL_PORT = 47830
        @Volatile var url: String? = null
        @Volatile var listener: ((String) -> Unit)? = null
        @Volatile private var started = false
        private var out: java.io.OutputStream? = null

        init {
            System.loadLibrary("node")
            System.loadLibrary("umnode")
        }

        @JvmStatic external fun startNode(args: Array<String>): Int

        fun start(ctx: Context) {
            val i = Intent(ctx, NodeService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        }

        fun sendToCore(json: String) {
            Thread { try { out?.write((json + "\n").toByteArray()); out?.flush() } catch (_: Exception) {} }.start()
        }

        fun token(ctx: Context): String {
            val prefs = ctx.getSharedPreferences("um", Context.MODE_PRIVATE)
            prefs.getString("token", null)?.let { return it }
            val b = ByteArray(24).also { SecureRandom().nextBytes(it) }
            val t = b.joinToString("") { "%02x".format(it) }
            prefs.edit().putString("token", t).apply()
            return t
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL_SERVICE, "Staying connected", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Keeps Unified Messenger connected so messages arrive with the app closed"
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "New messages and calls"
            setShowBadge(true)
        })
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Unified Messenger is connected")
            .setContentText("Tap to open your chats")
            .setContentIntent(open)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        else startForeground(1, n)
        if (!started) {
            started = true
            Thread { runNode() }.apply { name = "node"; start() }
            Thread { readCore() }.apply { name = "core-channel"; start() }
        }
        return START_STICKY
    }

    private fun runNode() {
        try {
            val project = Assets.extract(this)
            val data = File(filesDir, "data").apply { mkdirs() }
            val bridge = File(applicationInfo.nativeLibraryDir, "libumbridge.so").absolutePath
            val args = mutableListOf("node", File(project, "core/mobile.mjs").absolutePath,
                "--data", data.absolutePath, "--token", token(this), "--bridge", bridge,
                "--channel", NODE_CHANNEL_PORT.toString())
            dnsServers().takeIf { it.isNotEmpty() }?.let { args += listOf("--dns", it) }
            val r = startNode(args.toTypedArray())
            Log.w("um", "node exited with $r")
        } catch (e: Throwable) {
            Log.e("um", "node failed", e)
        }
    }

    private fun dnsServers(): String {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return ""
        val lp = cm.getLinkProperties(cm.activeNetwork) ?: return ""
        return lp.dnsServers.mapNotNull { it.hostAddress }.joinToString(",")
    }

    /** Read the core's lines: ready (address to show), unread (badge), notify (a message). */
    private fun readCore() {
        while (true) {
            try {
                Socket("127.0.0.1", NODE_CHANNEL_PORT).use { s ->
                    out = s.getOutputStream()
                    val r = BufferedReader(InputStreamReader(s.getInputStream()))
                    while (true) {
                        val line = r.readLine() ?: break
                        handle(JSONObject(line))
                    }
                }
            } catch (_: Exception) {
                Thread.sleep(500)
            }
        }
    }

    private var unread = 0
    private val shown = mutableSetOf<Int>()

    private fun handle(m: JSONObject) {
        when (m.optString("type")) {
            "ready" -> { url = m.getString("url"); listener?.invoke(url!!) }
            "unread" -> {
                unread = m.optInt("count")
                if (unread == 0) { val nm = NotificationManagerCompat.from(this); shown.forEach { nm.cancel(it) }; shown.clear() }
            }
            "notify" -> notify(m)
        }
    }

    private fun notify(m: JSONObject) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return
        val key = m.optString("key")
        val open = PendingIntent.getActivity(this, key.hashCode(),
            Intent(this, MainActivity::class.java).putExtra("chatKey", key).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n: Notification = NotificationCompat.Builder(this, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(m.optString("title"))
            .setContentText(m.optString("body"))
            .setStyle(NotificationCompat.BigTextStyle().bigText(m.optString("body")))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setNumber(unread)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setSilent(!m.optBoolean("sound", true))
            .build()
        val id = (key.hashCode() and 0x7fffffff) or 2
        shown += id
        NotificationManagerCompat.from(this).notify(id, n)
    }
}
