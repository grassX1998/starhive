package dev.starhive.app

import java.net.ConnectException
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

enum class TlsFailureKind {
    SPKI_PIN_MISMATCH,
    CERT_EXPIRED,
    TLS_HANDSHAKE,
    TSNET_NOT_RUNNING,
    DIAL_TIMEOUT,
    DIAL_REFUSED,
    NETWORK_UNREACHABLE,
}

data class ClassifiedTlsFailure(
    val kind: TlsFailureKind,
    val code: String,
    val detail: String,
)

/**
 * Classifies Go TLS proxy structured errors (`GoTlsProxyException`) as well as direct Java/OkHttp
 * TLS and socket exceptions into accurate, sanitized Chinese diagnostics.
 *
 * Prevents TLS handshake / SPKI pin / certificate failures from being misreported as
 * "Tailnet ACL not allowed" or "network unreachable".
 */
object TlsDiagnostics {
    private const val MAX_CAUSE_DEPTH = 8

    fun classify(error: Throwable): ClassifiedTlsFailure {
        var cur: Throwable? = error
        var depth = 0
        while (cur != null && depth < MAX_CAUSE_DEPTH) {
            when (cur) {
                is GoTlsProxyException -> {
                    val kind = when (cur.code) {
                        GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH -> TlsFailureKind.SPKI_PIN_MISMATCH
                        GoTlsProxyInterceptor.CODE_CERT_EXPIRED -> TlsFailureKind.CERT_EXPIRED
                        GoTlsProxyInterceptor.CODE_TLS_HANDSHAKE_FAILED -> TlsFailureKind.TLS_HANDSHAKE
                        GoTlsProxyInterceptor.CODE_TSNET_NOT_RUNNING -> TlsFailureKind.TSNET_NOT_RUNNING
                        GoTlsProxyInterceptor.CODE_DIAL_TIMEOUT -> TlsFailureKind.DIAL_TIMEOUT
                        GoTlsProxyInterceptor.CODE_DIAL_REFUSED -> TlsFailureKind.DIAL_REFUSED
                        else -> TlsFailureKind.NETWORK_UNREACHABLE
                    }
                    return ClassifiedTlsFailure(
                        kind = kind,
                        code = cur.code,
                        detail = sanitizeDetail(cur.detail.ifBlank { cur.code }),
                    )
                }
                is CertificateExpiredException, is CertificateNotYetValidException -> {
                    return ClassifiedTlsFailure(
                        kind = TlsFailureKind.CERT_EXPIRED,
                        code = GoTlsProxyInterceptor.CODE_CERT_EXPIRED,
                        detail = sanitizeThrowable(cur),
                    )
                }
                is CertificateException, is SSLPeerUnverifiedException -> {
                    val msg = cur.message.orEmpty().lowercase()
                    val isPin = msg.contains("spki") || msg.contains("pin")
                    return ClassifiedTlsFailure(
                        kind = if (isPin) TlsFailureKind.SPKI_PIN_MISMATCH else TlsFailureKind.TLS_HANDSHAKE,
                        code = if (isPin) {
                            GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH
                        } else {
                            GoTlsProxyInterceptor.CODE_TLS_HANDSHAKE_FAILED
                        },
                        detail = sanitizeThrowable(cur),
                    )
                }
                is SSLHandshakeException, is SSLException -> {
                    val msg = cur.message.orEmpty().lowercase()
                    val isPin = msg.contains("spki") || msg.contains("pin mismatch")
                    return ClassifiedTlsFailure(
                        kind = if (isPin) TlsFailureKind.SPKI_PIN_MISMATCH else TlsFailureKind.TLS_HANDSHAKE,
                        code = if (isPin) {
                            GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH
                        } else {
                            GoTlsProxyInterceptor.CODE_TLS_HANDSHAKE_FAILED
                        },
                        detail = sanitizeThrowable(cur),
                    )
                }
                is SocketTimeoutException -> {
                    return ClassifiedTlsFailure(
                        kind = TlsFailureKind.DIAL_TIMEOUT,
                        code = GoTlsProxyInterceptor.CODE_DIAL_TIMEOUT,
                        detail = sanitizeThrowable(cur),
                    )
                }
                is ConnectException -> {
                    val msg = cur.message.orEmpty().lowercase()
                    val refused = msg.contains("refused") || msg.contains("econnrefused")
                    return ClassifiedTlsFailure(
                        kind = if (refused) TlsFailureKind.DIAL_REFUSED else TlsFailureKind.NETWORK_UNREACHABLE,
                        code = if (refused) {
                            GoTlsProxyInterceptor.CODE_DIAL_REFUSED
                        } else {
                            GoTlsProxyInterceptor.CODE_DIAL_FAILED
                        },
                        detail = sanitizeThrowable(cur),
                    )
                }
            }
            cur = cur.cause
            depth += 1
        }
        return ClassifiedTlsFailure(
            kind = TlsFailureKind.NETWORK_UNREACHABLE,
            code = GoTlsProxyInterceptor.CODE_DIAL_FAILED,
            detail = sanitizeThrowable(error),
        )
    }

    fun formatPairingFailureMessage(
        endpoint: PairingEndpoint,
        cause: Throwable?,
        hasEmbeddedTsnet: Boolean = false,
    ): String {
        val target = formatHostPort(endpoint.host, endpoint.port)
        if (cause == null) {
            return defaultNetworkUnreachableMessage(target, hasEmbeddedTsnet)
        }
        val classified = classify(cause)
        return when (classified.kind) {
            TlsFailureKind.SPKI_PIN_MISMATCH ->
                "节点 $target 证书指纹（SPKI Pin）校验失败，请确认配对码未过期且与目标主节点一致"
            TlsFailureKind.CERT_EXPIRED ->
                "节点 $target TLS 证书已过期或尚未生效，请检查手机与主节点系统时间"
            TlsFailureKind.TLS_HANDSHAKE ->
                "与节点 $target 的 TLS 安全握手失败（${classified.detail}），请检查证书或更新客户端"
            TlsFailureKind.TSNET_NOT_RUNNING ->
                "内嵌安全网络尚未就绪，无法经集群网络访问 $target，请稍后重试"
            TlsFailureKind.DIAL_REFUSED ->
                "节点 $target 拒绝连接，请确认电脑端 Starhive 服务已启动且端口正常监听"
            TlsFailureKind.DIAL_TIMEOUT, TlsFailureKind.NETWORK_UNREACHABLE ->
                defaultNetworkUnreachableMessage(target, hasEmbeddedTsnet)
        }
    }

    fun formatUpstreamFailureMessage(host: String, port: Int, cause: Throwable): String {
        val target = formatHostPort(host, port)
        val classified = classify(cause)
        return when (classified.kind) {
            TlsFailureKind.SPKI_PIN_MISMATCH ->
                "节点 $target 证书指纹（SPKI Pin）校验失败，请重新配对或刷新集群信息"
            TlsFailureKind.CERT_EXPIRED ->
                "节点 $target TLS 证书已过期或尚未生效，请检查设备与服务端时间"
            TlsFailureKind.TLS_HANDSHAKE ->
                "与节点 $target 的 TLS 安全握手失败（${classified.detail}）"
            TlsFailureKind.TSNET_NOT_RUNNING ->
                "内嵌安全网络未就绪，无法连接节点 $target"
            TlsFailureKind.DIAL_REFUSED ->
                "节点 $target 拒绝连接，请确认服务端已启动"
            TlsFailureKind.DIAL_TIMEOUT ->
                "连接节点 $target 超时"
            TlsFailureKind.NETWORK_UNREACHABLE ->
                "无法连接到节点 $target（${classified.detail}）"
        }
    }

    private fun defaultNetworkUnreachableMessage(target: String, hasEmbeddedTsnet: Boolean): String =
        if (hasEmbeddedTsnet) {
            "已接入集群网络，但无法连接到配对节点 $target，请确认服务端 Tailnet ACL 已放行 tag:starhive-client（client-minimal 基线）且系统 VPN 未拦截集群端口"
        } else {
            "无法连接到配对节点 $target，请确认与电脑在同一局域网或已开启 Tailscale"
        }

    private fun formatHostPort(host: String, port: Int): String {
        val formattedHost = if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
        return "$formattedHost:$port"
    }

    private fun sanitizeThrowable(t: Throwable): String =
        ReflectionTsnetNativeBridge.formatSanitizedFailure(t)

    private fun sanitizeDetail(raw: String): String =
        ReflectionTsnetNativeBridge.formatSanitizedFailure(RuntimeException(raw))
            .removePrefix("RuntimeException: ")
}
