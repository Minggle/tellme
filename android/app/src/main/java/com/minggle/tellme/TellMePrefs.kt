package com.minggle.tellme

import android.content.Context
import android.content.SharedPreferences

class TellMePrefs(context: Context) {
    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    var hubUrl: String
        get() = prefs.getString(KEY_HUB_URL, "")?.trim().orEmpty()
        set(value) = prefs.edit().putString(KEY_HUB_URL, normalizeUrl(value)).apply()

    var token: String
        get() = prefs.getString(KEY_TOKEN, "")?.trim().orEmpty()
        set(value) = prefs.edit().putString(KEY_TOKEN, value.trim()).apply()

    var backgroundServiceEnabled: Boolean
        get() = prefs.getBoolean(KEY_BG_ENABLED, true)
        set(value) = prefs.edit().putBoolean(KEY_BG_ENABLED, value).apply()

    var keepScreenOn: Boolean
        get() = prefs.getBoolean(KEY_KEEP_SCREEN_ON, false)
        set(value) = prefs.edit().putBoolean(KEY_KEEP_SCREEN_ON, value).apply()

    var autoStartOnBoot: Boolean
        get() = prefs.getBoolean(KEY_AUTO_BOOT, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_BOOT, value).apply()

    fun isConfigured(): Boolean = hubUrl.startsWith("http://") || hubUrl.startsWith("https://")

    fun buildWebUrl(): String {
        val base = hubUrl.trimEnd('/')
        if (base.isEmpty()) return ""
        return if (token.isNotEmpty()) {
            "$base/?mode=apk&token=${android.net.Uri.encode(token)}"
        } else {
            "$base/?mode=apk"
        }
    }

    companion object {
        private const val PREF_NAME = "tellme_prefs"
        private const val KEY_HUB_URL = "hub_url"
        private const val KEY_TOKEN = "token"
        private const val KEY_BG_ENABLED = "bg_enabled"
        private const val KEY_KEEP_SCREEN_ON = "keep_screen_on"
        private const val KEY_AUTO_BOOT = "auto_boot"

        fun normalizeUrl(raw: String): String {
            var cleaned = raw.trim().trimEnd('/')
            if (cleaned.isNotEmpty() && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
                cleaned = "http://$cleaned"
            }
            return cleaned
        }
    }
}
