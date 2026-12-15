package com.minggle.tellme

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri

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
        get() = prefs.getBoolean(KEY_KEEP_SCREEN_ON, true)
        set(value) = prefs.edit().putBoolean(KEY_KEEP_SCREEN_ON, value).apply()

    var autoStartOnBoot: Boolean
        get() = prefs.getBoolean(KEY_AUTO_BOOT, true)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_BOOT, value).apply()

    var updateProxyUrl: String
        get() = prefs.getString(KEY_UPDATE_PROXY_URL, "")?.trim().orEmpty()
        set(value) = prefs.edit().putString(KEY_UPDATE_PROXY_URL, value.trim()).apply()

    var updateGithubToken: String
        get() = prefs.getString(KEY_UPDATE_GITHUB_TOKEN, "")?.trim().orEmpty()
        set(value) = prefs.edit().putString(KEY_UPDATE_GITHUB_TOKEN, value.trim()).apply()

    fun isConfigured(): Boolean = hubUrl.startsWith("http://") || hubUrl.startsWith("https://")

    fun isRelayMode(): Boolean = isRelayUrl(hubUrl)

    fun buildWebUrl(): String {
        val base = hubUrl.trimEnd('/')
        if (base.isEmpty()) return ""
        return if (token.isNotEmpty()) {
            "$base/?mode=apk&token=${Uri.encode(token)}"
        } else {
            "$base/?mode=apk"
        }
    }

    fun buildWsUrl(): String {
        val base = hubUrl.trimEnd('/')
        if (base.isEmpty()) return ""
        val wsBase = when {
            base.startsWith("https://") -> "wss://${base.removePrefix("https://")}"
            base.startsWith("http://") -> "ws://${base.removePrefix("http://")}"
            else -> return ""
        }
        return if (token.isNotEmpty()) {
            "$wsBase/api/ws?client=android&token=${Uri.encode(token)}"
        } else {
            "$wsBase/api/ws?client=android"
        }
    }

    companion object {
        private const val PREF_NAME = "tellme_prefs"
        private const val KEY_HUB_URL = "hub_url"
        private const val KEY_TOKEN = "token"
        private const val KEY_BG_ENABLED = "bg_enabled"
        private const val KEY_KEEP_SCREEN_ON = "keep_screen_on"
        private const val KEY_AUTO_BOOT = "auto_boot"
        private const val KEY_UPDATE_PROXY_URL = "update_proxy_url"
        private const val KEY_UPDATE_GITHUB_TOKEN = "update_github_token"

        private val RELAY_PATH_REGEX = Regex("^(https?://[^/]+)/c/([A-Za-z0-9_-]{16,128})(?:/.*)?$")

        fun isRelayUrl(url: String): Boolean {
            return RELAY_PATH_REGEX.matches(url.trim().trimEnd('/'))
        }

        fun parseRelayParts(url: String): Pair<String, String>? {
            val match = RELAY_PATH_REGEX.matchEntire(url.trim().trimEnd('/')) ?: return null
            return match.groupValues[1] to match.groupValues[2]
        }

        fun composeRelayUrl(rawRelayHost: String, rawCode: String): String {
            var host = rawRelayHost.trim().trimEnd('/')
            val code = rawCode.trim()
            if (host.isEmpty() || code.isEmpty()) return ""
            if (!host.startsWith("http://") && !host.startsWith("https://")) {
                host = "https://$host"
            }
            return "$host/c/$code"
        }

        fun normalizeUrl(raw: String): String {
            var cleaned = raw.trim().trimEnd('/')
            if (cleaned.isNotEmpty() && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
                cleaned = if (cleaned.contains("/c/")) "https://$cleaned" else "http://$cleaned"
            }
            return cleaned
        }
    }
}
