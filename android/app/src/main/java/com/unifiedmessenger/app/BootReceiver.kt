// SPDX-License-Identifier: AGPL-3.0-or-later
package com.unifiedmessenger.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Reconnect after the phone restarts or the app is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try { NodeService.start(context) } catch (_: Exception) {}
    }
}
