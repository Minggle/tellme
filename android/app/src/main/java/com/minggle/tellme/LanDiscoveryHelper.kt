package com.minggle.tellme

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Handler
import android.os.Looper

class LanDiscoveryHelper(context: Context) {
    private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    fun discoverOnce(
        timeoutMs: Long = 5000L,
        onFound: (url: String, serviceName: String) -> Unit,
        onFinished: (foundCount: Int) -> Unit
    ) {
        val manager = nsdManager
        if (manager == null) {
            onFinished(0)
            return
        }
        stop()

        var foundCount = 0
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                try {
                    @Suppress("DEPRECATION")
                    manager.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}

                        override fun onServiceResolved(info: NsdServiceInfo) {
                            @Suppress("DEPRECATION")
                            val hostAddr = info.host?.hostAddress ?: return
                            val port = if (info.port > 0) info.port else 3789
                            val url = "http://$hostAddr:$port"
                            foundCount += 1
                            mainHandler.post { onFound(url, info.serviceName) }
                        }
                    })
                } catch (_: Exception) {
                    // Ignore resolve race
                }
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                stop()
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                stop()
            }
        }

        discoveryListener = listener
        try {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: Exception) {
            discoveryListener = null
            onFinished(0)
            return
        }

        mainHandler.postDelayed({
            stop()
            onFinished(foundCount)
        }, timeoutMs)
    }

    fun stop() {
        val manager = nsdManager ?: return
        val listener = discoveryListener ?: return
        discoveryListener = null
        try {
            manager.stopServiceDiscovery(listener)
        } catch (_: Exception) {
            // Already stopped
        }
    }

    companion object {
        private const val SERVICE_TYPE = "_tellme._tcp."
    }
}
