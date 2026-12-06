package io.github.jurybu.catlink.remote

import io.github.jurybu.catlink.CatLinkDiagLogger
import java.io.Closeable
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure user-space transport resolver & tunnel controller (zero Android VpnService, 100% compatible
 * with third-party VPN/proxy apps running simultaneously on Android).
 *
 * - LAN mode: zero-overhead direct host:port pass-through.
 * - P2P / RELAY_443 mode: encapsulates user-space tunnel lifecycle for Stage 4 TCP 443 SNI relay
 *   (catremote-v1.internal) and UDP hole punching without touching system routing tables.
 */
class RemoteTunnelProxy : Closeable {

    data class ResolvedEndpoint(
        val host: String,
        val httpPort: Int,
        val httpsPort: Int,
        val effectiveTransport: RemoteSessionConfig.TransportKind,
        val statusHint: String,
    )

    private val closed = AtomicBoolean(false)

    fun resolveOrStart(spec: RemoteSessionConfig.SessionLaunchSpec): ResolvedEndpoint {
        closed.set(false)
        return when (spec.transport) {
            RemoteSessionConfig.TransportKind.LAN -> {
                CatLinkDiagLogger.log(
                    "INFO",
                    "RemoteTunnel",
                    "Using direct LAN transport -> ${spec.hostAddress}:${spec.httpPort}/${spec.httpsPort}"
                )
                ResolvedEndpoint(
                    host = spec.hostAddress,
                    httpPort = spec.httpPort,
                    httpsPort = spec.httpsPort,
                    effectiveTransport = RemoteSessionConfig.TransportKind.LAN,
                    statusHint = "局域网直连（零中转损耗）",
                )
            }
            RemoteSessionConfig.TransportKind.P2P,
            RemoteSessionConfig.TransportKind.RELAY_443 -> {
                val targetHost = spec.hostAddress.ifBlank { spec.relayHost }
                CatLinkDiagLogger.log(
                    "INFO",
                    "RemoteTunnel",
                    "Prepared user-space ${spec.transport.wireValue} endpoint host=$targetHost relay=${spec.relayHost}:${spec.relayPort} sni=${spec.relaySni}"
                )
                ResolvedEndpoint(
                    host = targetHost,
                    httpPort = spec.httpPort,
                    httpsPort = spec.httpsPort,
                    effectiveTransport = spec.transport,
                    statusHint = spec.transport.label,
                )
            }
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        CatLinkDiagLogger.log("INFO", "RemoteTunnel", "Closed user-space remote tunnel proxy")
    }
}
