package dev.starhive.app

import okhttp3.ConnectionPool
import okhttp3.Credentials
import okhttp3.OkHttpClient
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.generators.X25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.params.X25519KeyGenerationParameters
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.net.Proxy
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class TsnetProxyConfig(
    val host: String,
    val port: Int,
    val username: String,
    val password: String,
) {
    fun cacheKey(): String =
        "$host:$port:$username:${CryptoUtils.sha256Hex(password).take(16)}"
}

/**
 * Pure cryptographic & protocol helpers matching `@starhive/protocol` and `@starhive/broker`
 * byte-for-byte across Android API 26-35 (via BouncyCastle RFC 8410 Ed25519 / X25519 + java.util.Base64).
 */
object CryptoUtils {
    const val DOMAIN_SEP_JOIN_REQUEST = "starhive.ws.v1.ns3.joinRequest\n"
    const val DOMAIN_SEP_WEB_LOGIN = "starhive.ws.v1.webLogin\n"
    internal const val WS_PING_INTERVAL_FG_SEC = 45L
    internal const val WS_PING_INTERVAL_BG_CELLULAR_SEC = 50L
    internal const val WS_PING_INTERVAL_BG_WIFI_SEC = 90L
    internal const val WS_PING_INTERVAL_BG_SEC = WS_PING_INTERVAL_BG_WIFI_SEC
    internal const val WS_PING_INTERVAL_SEC = WS_PING_INTERVAL_FG_SEC

    /**
     * Resolves background WebSocket ping interval to prevent carrier 5G/4G NAT blackholes
     * (30~120s NAT timeout on cellular vs. longer Wi-Fi/LAN NAT lease).
     */
    internal fun resolveBgWsPingIntervalSec(isCellular: Boolean): Long =
        if (isCellular) WS_PING_INTERVAL_BG_CELLULAR_SEC else WS_PING_INTERVAL_BG_WIFI_SEC

    /** Matches `spkiPinSchema` in `packages/protocol/src/workspaceRest.ts` (`sha256//<base64>`). */
    val SPKI_PIN_REGEX = Regex("^sha256//[A-Za-z0-9+/]{43}=?$")

    /** Matches `pairingTailnetBootstrapSchema.ca` in `packages/protocol/src/workspaceRest.ts`. */
    val CA_SHA256_B64URL_REGEX = Regex("^[A-Za-z0-9_-]{43,44}$")

    private const val BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"

    // RFC 8410 fixed ASN.1 DER prefixes for 32-byte raw keys
    private val ED25519_SPKI_PREFIX = hexToBytes("302a300506032b6570032100")
    private val ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420")
    private val X25519_SPKI_PREFIX = hexToBytes("302a300506032b656e032100")
    private val X25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b656e04220420")

    private val secureRandom = SecureRandom()

    // Shared OkHttp connection pool & dispatcher — derived SPKI-pinned clients reuse this pool
    private val sharedBaseClient: OkHttpClient = OkHttpClient.Builder()
        .connectionPool(ConnectionPool(8, 2, TimeUnit.MINUTES))
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val pinnedClientCache = ConcurrentHashMap<String, OkHttpClient>()

    data class KeyPairB64(val pubKey: String, val privKey: String)

    fun generateEd25519KeyPair(): KeyPairB64 {
        val gen = Ed25519KeyPairGenerator()
        gen.init(Ed25519KeyGenerationParameters(secureRandom))
        val pair = gen.generateKeyPair()
        val pubRaw = (pair.public as Ed25519PublicKeyParameters).encoded
        val privRaw = (pair.private as Ed25519PrivateKeyParameters).encoded
        return KeyPairB64(
            pubKey = Base64.getEncoder().encodeToString(ED25519_SPKI_PREFIX + pubRaw),
            privKey = Base64.getEncoder().encodeToString(ED25519_PKCS8_PREFIX + privRaw),
        )
    }

    fun generateX25519KeyPair(): KeyPairB64 {
        val gen = X25519KeyPairGenerator()
        gen.init(X25519KeyGenerationParameters(secureRandom))
        val pair = gen.generateKeyPair()
        val pubRaw = (pair.public as X25519PublicKeyParameters).encoded
        val privRaw = (pair.private as X25519PrivateKeyParameters).encoded
        return KeyPairB64(
            pubKey = Base64.getEncoder().encodeToString(X25519_SPKI_PREFIX + pubRaw),
            privKey = Base64.getEncoder().encodeToString(X25519_PKCS8_PREFIX + privRaw),
        )
    }

    fun signEd25519Raw(message: ByteArray, pkcs8PrivKeyB64: String): ByteArray {
        val pkcs8 = Base64.getDecoder().decode(pkcs8PrivKeyB64)
        require(pkcs8.size == 48 && pkcs8.copyOfRange(0, 16).contentEquals(ED25519_PKCS8_PREFIX)) {
            "invalid Ed25519 PKCS#8 DER private key"
        }
        val seed = pkcs8.copyOfRange(16, 48)
        val params = Ed25519PrivateKeyParameters(seed, 0)
        val signer = Ed25519Signer()
        signer.init(true, params)
        signer.update(message, 0, message.size)
        return signer.generateSignature()
    }

    fun verifyEd25519Raw(message: ByteArray, signature: ByteArray, spkiPubKeyB64: String): Boolean {
        val spki = runCatching { Base64.getDecoder().decode(spkiPubKeyB64) }.getOrNull() ?: return false
        if (spki.size != 44 || !spki.copyOfRange(0, 12).contentEquals(ED25519_SPKI_PREFIX)) return false
        if (signature.size != 64) return false
        val verifier = Ed25519Signer()
        verifier.init(false, Ed25519PublicKeyParameters(spki, 12))
        verifier.update(message, 0, message.size)
        return verifier.verifySignature(signature)
    }

    fun signEd25519Base64(message: ByteArray, pkcs8PrivKeyB64: String): String =
        Base64.getEncoder().encodeToString(signEd25519Raw(message, pkcs8PrivKeyB64))

    fun signEd25519Base64Url(utf8Message: String, pkcs8PrivKeyB64: String): String =
        Base64.getUrlEncoder().withoutPadding()
            .encodeToString(signEd25519Raw(utf8Message.toByteArray(Charsets.UTF_8), pkcs8PrivKeyB64))

    fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    fun sha256Hex(utf8: String): String =
        sha256(utf8.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    fun encodeBase32(bytes: ByteArray): String {
        var bits = 0
        var value = 0
        val out = StringBuilder()
        for (b in bytes) {
            value = (value shl 8) or (b.toInt() and 0xFF)
            bits += 8
            while (bits >= 5) {
                out.append(BASE32_ALPHABET[(value ushr (bits - 5)) and 31])
                bits -= 5
            }
        }
        if (bits > 0) {
            out.append(BASE32_ALPHABET[(value shl (5 - bits)) and 31])
        }
        return out.toString()
    }

    /** Matches `packages/broker/src/workspace/crypto.ts`: `dev_<base32(sha256(spki)[0..10])>`. */
    fun deriveDeviceId(signPubKeySpkiB64: String): String {
        val spki = Base64.getDecoder().decode(signPubKeySpkiB64)
        val digest10 = sha256(spki).copyOfRange(0, 10)
        return "dev_${encodeBase32(digest10)}"
    }

    /** Matches `deriveSasCode` in `packages/broker/src/workspace/crypto.ts`. */
    fun deriveSasCode(workspaceId: String, signPubKeySpkiB64: String): String {
        val digest = sha256("$workspaceId\u0000$signPubKeySpkiB64".toByteArray(Charsets.UTF_8))
        val u32 = ((digest[0].toLong() and 0xFF) shl 24) or
            ((digest[1].toLong() and 0xFF) shl 16) or
            ((digest[2].toLong() and 0xFF) shl 8) or
            (digest[3].toLong() and 0xFF)
        return (u32 % 1_000_000L).toString().padStart(6, '0')
    }

    /** Matches `buildDeviceLoginSigningPayload` in `packages/protocol/src/workspace.ts`. */
    fun buildDeviceLoginSigningPayload(
        workspaceId: String,
        deviceId: String,
        nonce: String,
    ): String {
        for ((label, value) in listOf(
            "workspaceId" to workspaceId,
            "deviceId" to deviceId,
            "nonce" to nonce,
        )) {
            require(
                value.isNotEmpty() &&
                    !value.contains('\u0000') &&
                    !value.contains('\r') &&
                    !value.contains('\n'),
            ) {
                "invalid $label for device login signing payload"
            }
        }
        return "$DOMAIN_SEP_WEB_LOGIN$workspaceId\n$deviceId\n$nonce"
    }

    /**
     * Exact JS `JSON.stringify` string quoting — NEVER escapes `/` to `\/`
     * (unlike Android AOSP `org.json.JSONObject.quote`), ensuring 100% Ed25519 signature parity
     * on base64 public keys containing `/`.
     */
    fun quoteJsonString(s: String): String {
        val sb = StringBuilder(s.length + 2)
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u%04x".format(ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    /** Matches `canonicalJson` in `packages/broker/src/workspace/canonical.ts` byte-for-byte. */
    fun canonicalJson(value: Any?): String {
        if (value == null || value === JSONObject.NULL) return "null"
        return when (value) {
            is Boolean -> if (value) "true" else "false"
            is String -> quoteJsonString(value)
            is Number -> {
                val d = value.toDouble()
                require(d.isFinite()) { "canonicalJson does not allow non-finite number" }
                if (value is Int || value is Long || value is Short || value is Byte) {
                    value.toString()
                } else if (d == 0.0) {
                    "0"
                } else if (d % 1.0 == 0.0 && d >= Long.MIN_VALUE.toDouble() && d <= Long.MAX_VALUE.toDouble()) {
                    d.toLong().toString()
                } else {
                    d.toString()
                }
            }
            is JSONArray -> {
                val parts = ArrayList<String>(value.length())
                for (i in 0 until value.length()) {
                    parts.add(canonicalJson(value.get(i)))
                }
                "[${parts.joinToString(",")}]"
            }
            is JSONObject -> {
                val keys = ArrayList<String>()
                val iter = value.keys()
                while (iter.hasNext()) keys.add(iter.next())
                keys.sort()
                val parts = ArrayList<String>(keys.size)
                for (k in keys) {
                    parts.add("${quoteJsonString(k)}:${canonicalJson(value.get(k))}")
                }
                "{${parts.joinToString(",")}}"
            }
            else -> throw IllegalArgumentException("unsupported canonicalJson type: ${value.javaClass.name}")
        }
    }

    /** Computes `sha256//<base64>` matching `packages/broker/src/workspace/pairing.ts`. */
    fun spkiPinFromCert(cert: X509Certificate): String {
        val spkiDer = cert.publicKey.encoded
        return "sha256//${Base64.getEncoder().encodeToString(sha256(spkiDer))}"
    }

    /** Computes `sha256//<base64>` from an SPKI DER base64 public key. */
    fun spkiPinFromPubKeyB64(spkiPubKeyB64: String): String {
        val spkiDer = Base64.getDecoder().decode(spkiPubKeyB64)
        return "sha256//${Base64.getEncoder().encodeToString(sha256(spkiDer))}"
    }

    fun isValidSpkiPin(pin: String): Boolean = SPKI_PIN_REGEX.matches(pin)

    fun isValidCaSha256(caSha256: String): Boolean = CA_SHA256_B64URL_REGEX.matches(caSha256.trim())

    /**
     * Decodes a 32-byte SHA-256 digest encoded in base64url, standard base64, or 64-char hex.
     */
    fun decodeSha256Digest(raw: String): ByteArray? {
        val cleaned = raw.trim().removePrefix("sha256:").removePrefix("SHA256:")
        if (cleaned.isEmpty()) return null
        if (cleaned.length == 64 && cleaned.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
            return runCatching { hexToBytes(cleaned) }.getOrNull()?.takeIf { it.size == 32 }
        }
        val candidates = listOf(
            runCatching { Base64.getUrlDecoder().decode(cleaned) }.getOrNull(),
            runCatching { Base64.getDecoder().decode(cleaned) }.getOrNull(),
        )
        return candidates.firstOrNull { it != null && it.size == 32 }
    }

    /**
     * Strictly verifies that `pemBytes` parses into one or more valid X.509 certificates and
     * matches `expectedSha256` (either certificate DER SHA-256 or raw PEM SHA-256) in constant time.
     */
    fun verifyCaCertSha256(pemBytes: ByteArray, expectedSha256: String): Boolean {
        if (pemBytes.isEmpty()) return false
        val expected = decodeSha256Digest(expectedSha256) ?: return false
        val certs = runCatching {
            val cf = CertificateFactory.getInstance("X.509")
            cf.generateCertificates(ByteArrayInputStream(pemBytes))
                .filterIsInstance<X509Certificate>()
        }.getOrNull() ?: return false
        if (certs.isEmpty()) return false
        if (MessageDigest.isEqual(sha256(pemBytes), expected)) return true
        return certs.any { cert -> MessageDigest.isEqual(sha256(cert.encoded), expected) }
    }

    fun constantTimeEquals(a: String, b: String): Boolean =
        MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

    fun randomTokenHex(bytes: Int = 32): String {
        val buf = ByteArray(bytes)
        secureRandom.nextBytes(buf)
        return buf.joinToString("") { "%02x".format(it) }
    }

    /**
     * Returns a cached, pool-sharing OkHttpClient that enforces strict leaf SPKI SHA-256 pinning
     * (`sha256//<base64>`). Optionally tunnels traffic through the embedded userspace `tsnet`
     * loopback HTTP CONNECT proxy with per-session Basic credentials.
     */
    fun getPinnedOkHttpClient(
        expectedSpkiPin: String,
        wsMode: Boolean = false,
        proxyConfig: TsnetProxyConfig? = null,
        connectTimeoutSec: Long = 8L,
        wsPingIntervalSec: Long = WS_PING_INTERVAL_FG_SEC,
    ): OkHttpClient {
        require(isValidSpkiPin(expectedSpkiPin)) { "invalid SPKI pin format: $expectedSpkiPin" }
        val safeTimeout = connectTimeoutSec.coerceIn(1L, 30L)
        val effectivePingSec = if (wsMode) wsPingIntervalSec.coerceAtLeast(0L) else 0L
        val proxyKey = proxyConfig?.cacheKey() ?: "direct"
        val cacheKey = "${if (wsMode) "ws:$effectivePingSec" else "http"}|$safeTimeout|$expectedSpkiPin|$proxyKey"
        return pinnedClientCache.computeIfAbsent(cacheKey) {
            val trustManager = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    throw CertificateException("client certs not verified here")
                }

                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    if (chain.isNullOrEmpty()) {
                        throw CertificateException("empty server certificate chain")
                    }
                    val leaf = chain[0]
                    leaf.checkValidity()
                    val actualPin = spkiPinFromCert(leaf)
                    if (!constantTimeEquals(actualPin, expectedSpkiPin)) {
                        throw CertificateException("SPKI pin mismatch")
                    }
                }

                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf<TrustManager>(trustManager), secureRandom)

            val builder = sharedBaseClient.newBuilder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, session ->
                    val leaf = session.peerCertificates.firstOrNull() as? X509Certificate
                        ?: return@hostnameVerifier false
                    constantTimeEquals(spkiPinFromCert(leaf), expectedSpkiPin)
                }
                .connectTimeout(safeTimeout, TimeUnit.SECONDS)
                .readTimeout(if (wsMode) 0L else 20L, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)

            if (wsMode && effectivePingSec > 0L) {
                builder.pingInterval(effectivePingSec, TimeUnit.SECONDS)
            }

            if (proxyConfig != null) {
                val credential = Credentials.basic(proxyConfig.username, proxyConfig.password)
                builder.proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress(proxyConfig.host, proxyConfig.port)))
                builder.proxyAuthenticator { _, response ->
                    if (response.request.header("Proxy-Authorization") != null) {
                        null
                    } else {
                        response.request.newBuilder()
                            .header("Proxy-Authorization", credential)
                            .build()
                    }
                }
            } else {
                builder.proxy(Proxy.NO_PROXY)
            }

            builder.build()
        }
    }

    /**
     * Returns a cached, pool-sharing OkHttpClient routed through the Go `crypto/tls` loopback
     * terminating proxy when [tlsProxyInfo] is available (supporting Ed25519/ECDSA/RSA server
     * certificates with strict SPKI pinning), and smoothly falls back to [getPinnedOkHttpClient]
     * when the native AAR is absent (e.g. pure JVM unit tests).
     */
    fun getGoTlsProxiedOkHttpClient(
        expectedSpkiPin: String,
        wsMode: Boolean = false,
        tlsProxyInfo: GoTlsProxyInfo?,
        useTsnetRoute: Boolean = false,
        fallbackProxyConfig: TsnetProxyConfig? = null,
        connectTimeoutSec: Long = 8L,
        wsPingIntervalSec: Long = WS_PING_INTERVAL_FG_SEC,
    ): OkHttpClient {
        require(isValidSpkiPin(expectedSpkiPin)) { "invalid SPKI pin format: $expectedSpkiPin" }
        if (tlsProxyInfo == null || !tlsProxyInfo.isValid) {
            return getPinnedOkHttpClient(
                expectedSpkiPin = expectedSpkiPin,
                wsMode = wsMode,
                proxyConfig = if (useTsnetRoute) fallbackProxyConfig else null,
                connectTimeoutSec = connectTimeoutSec,
                wsPingIntervalSec = wsPingIntervalSec,
            )
        }
        val safeTimeout = connectTimeoutSec.coerceIn(1L, 30L)
        val effectivePingSec = if (wsMode) wsPingIntervalSec.coerceAtLeast(0L) else 0L
        val route = if (useTsnetRoute) GoTlsProxyInterceptor.ROUTE_TSNET else GoTlsProxyInterceptor.ROUTE_DIRECT
        val cacheKey = "gotls|${if (wsMode) "ws:$effectivePingSec" else "http"}|$safeTimeout|$route|$expectedSpkiPin|${tlsProxyInfo.cacheKey()}"
        return pinnedClientCache.computeIfAbsent(cacheKey) {
            val builder = sharedBaseClient.newBuilder()
                .proxy(Proxy.NO_PROXY)
                .addInterceptor(
                    GoTlsProxyInterceptor(
                        proxyInfo = tlsProxyInfo,
                        expectedSpkiPin = expectedSpkiPin,
                        route = route,
                        timeoutMs = safeTimeout * 1_000L,
                    ),
                )
                .connectTimeout(safeTimeout, TimeUnit.SECONDS)
                .readTimeout(if (wsMode) 0L else (safeTimeout + 15L), TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
            if (wsMode && effectivePingSec > 0L) {
                builder.pingInterval(effectivePingSec, TimeUnit.SECONDS)
            }
            builder.build()
        }
    }

    fun evictIdleConnections() {
        sharedBaseClient.connectionPool.evictAll()
    }

    fun clearClientCache() {
        pinnedClientCache.clear()
        sharedBaseClient.connectionPool.evictAll()
    }

    private fun hexToBytes(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
