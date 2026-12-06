package com.minggle.tellme

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = TellMePrefs(context)
        if (prefs.isConfigured() && prefs.backgroundServiceEnabled && prefs.autoStartOnBoot) {
            TellMeMonitorService.start(context)
        }
    }
}
