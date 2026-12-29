package dev.starhive.app

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import androidx.core.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.time.Instant
import java.util.Base64
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class DeviceIdentityRecord(
    val deviceId: String,
    val signPubKey: String,
    val signPrivKey: String,
    val boxPubKey: String,
    val boxPrivKey: String,
)

data class UpstreamNodeEndpoint(
    val deviceId: String,
    val label: String,
    val host: String,
    val webPort: Int,
    val spkiPin: String,
    val isLan: Boolean = false,
)

data class PairingWebHint(
    val host: String,
    val webPort: Int,
    val webServerPin: String,
    val isLan: Boolean = false,
)

data class TsnetStoredConfig(
    val controlHost: String,
    val controlIp: String,
    val controlPort: Int,
    val controlPin: String,
    val caSha256: String,
    val hostname: String = "",
)

data class LastConnectedEndpoint(
    val deviceId: String,
    val host: String,
    val webPort: Int,
    val isLan: Boolean,
    val networkSignature: String = "",
)

/**
 * Hardware-backed Android Keystore identity vault (`identity.enc`) & workspace snapshot storage.
 *
 * Security invariants:
 * - Master AES-256-GCM key lives inside Android Keystore (StrongBox preferred, TEE fallback).
 * - Plaintext Ed25519 / X25519 private keys are NEVER written to disk and NEVER exposed to WebView JS.
 * - Uses `androidx.core.util.AtomicFile` for crash-safe persistence.
 * - On revocation, rotates device identity completely so the device can cleanly re-pair.
 */
class IdentityVault(private val context: Context) {
    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "starhive_identity_master_v1"
        private const val GCM_TAG_BITS = 128
        private const val GCM_IV_BYTES = 12
        private const val VAULT_VERSION = 1

        /**
         * Resolves the local device's human-readable label from a persisted workspace snapshot
         * (`ns1.members[selfId].data.label`), used as a fallback hostname on legacy devices whose
         * `tsnet-config.enc` predates persisted `hostname`.
         */
        internal fun resolveSelfLabelFromSnapshot(snap: JSONObject, selfId: String): String? {
            val data = snap.optJSONObject("ns1")
                ?.optJSONObject("members")
                ?.optJSONObject(selfId)
                ?.optJSONObject("data")
                ?: return null
            val label = data.optString("label").trim()
            if (label.isNotEmpty() && label != selfId) return label
            val host = data.optString("hostname").trim()
            if (host.isNotEmpty() && host != selfId) return host
            return null
        }

        /**
         * Resolves the SPKI pin for an upstream node during multi-node failover:
         * 1. Valid NS4 `presence.webServerPin` (live published pin for private-CA or rotated TLS cert);
         * 2. Valid pairing-time hint `webServerPin`;
         * 3. Fallback to NS1 Ed25519 SPKI pin derived from `signPubKey`.
         */
        internal fun resolveNodeSpkiPin(
            presenceWebServerPin: String?,
            hintWebServerPin: String?,
            signPubKey: String,
        ): String {
            val fromPresence = presenceWebServerPin?.takeIf { CryptoUtils.isValidSpkiPin(it) }
            if (fromPresence != null) return fromPresence
            val fromHint = hintWebServerPin?.takeIf { CryptoUtils.isValidSpkiPin(it) }
            if (fromHint != null) return fromHint
            return CryptoUtils.spkiPinFromPubKeyB64(signPubKey)
        }

        /**
         * Attempts StrongBox-backed key generation when requested, falling back to TEE on both
         * `StrongBoxUnavailableException` and OEM `ProviderException` / Keymaster failures.
         */
        internal fun <T> generateWithStrongBoxFallback(
            tryStrongBox: Boolean,
            onBeforeFallback: () -> Unit = {},
            generate: (strongBox: Boolean) -> T,
        ): T {
            if (!tryStrongBox) return generate(false)
            return try {
                generate(true)
            } catch (_: StrongBoxUnavailableException) {
                onBeforeFallback()
                generate(false)
            } catch (_: ProviderException) {
                onBeforeFallback()
                generate(false)
            }
        }

        internal fun serializeLastConnectedEndpoint(endpoint: LastConnectedEndpoint): String {
            return JSONObject()
                .put("v", VAULT_VERSION)
                .put("deviceId", endpoint.deviceId.trim())
                .put("host", endpoint.host.trim())
                .put("webPort", endpoint.webPort)
                .put("isLan", endpoint.isLan)
                .put("networkSignature", endpoint.networkSignature.trim())
                .toString()
        }

        internal fun parseLastConnectedEndpoint(raw: String): LastConnectedEndpoint? {
            return runCatching {
                val obj = JSONObject(raw)
                val deviceId = obj.optString("deviceId").trim()
                val host = obj.optString("host").trim()
                val webPort = obj.optInt("webPort", 0)
                if (deviceId.isEmpty() || host.isEmpty() || webPort !in 1..65535) return@runCatching null
                LastConnectedEndpoint(
                    deviceId = deviceId,
                    host = host,
                    webPort = webPort,
                    isLan = NetworkAddressClassifier.isEffectiveLanHost(host, obj.optBoolean("isLan", false)),
                    networkSignature = obj.optString("networkSignature").trim(),
                )
            }.getOrNull()
        }

        /**
         * Pure helper building candidate upstream web endpoints ordered LAN-first, then Tailnet,
         * while deduplicating `host:webPort` entries and preferring NS4 `presence.webServerPin`.
         */
        internal fun buildOrderedOnlineWebNodes(
            snap: JSONObject,
            selfId: String,
            hints: List<PairingWebHint>,
        ): List<UpstreamNodeEndpoint> {
            val ns1 = snap.optJSONObject("ns1") ?: return emptyList()
            val members = ns1.optJSONObject("members") ?: return emptyList()
            val revoked = ns1.optJSONObject("revoked") ?: JSONObject()
            val ns4 = snap.optJSONObject("ns4") ?: JSONObject()
            val hintByHost = hints.associateBy { it.host }

            val lanResult = ArrayList<UpstreamNodeEndpoint>()
            val tailnetResult = ArrayList<UpstreamNodeEndpoint>()
            val seenHosts = HashSet<String>()

            val memberKeys = members.keys()
            while (memberKeys.hasNext()) {
                val nodeId = memberKeys.next()
                if (nodeId == selfId || revoked.has(nodeId)) continue
                val memberData = members.optJSONObject(nodeId)?.optJSONObject("data") ?: continue
                if (memberData.optString("deviceKind", "node") == "client") continue
                val signPubKey = memberData.optString("signPubKey").takeIf { it.isNotBlank() } ?: continue
                val label = memberData.optString("label", nodeId)
                val presence = ns4.optJSONObject(nodeId)?.optJSONObject("data") ?: continue
                if (!presence.optBoolean("webEnabled", false)) continue
                if (presence.optString("webBind", "tailnet") == "loopback") continue
                val webPort = presence.optInt("webPort", 0)
                if (webPort !in 1..65535) continue

                val presencePin = presence.optString("webServerPin")
                val tailnetCandidates = ArrayList<String>(2)

                // 1. LAN IPs first (direct low-latency path when on same Wi-Fi/subnet)
                val lanArr = presence.optJSONArray("lanIps")
                if (lanArr != null) {
                    for (i in 0 until lanArr.length()) {
                        val lanHost = lanArr.optString(i, "").trim()
                        if (NetworkAddressClassifier.isLoopbackOrUnspecified(lanHost) ||
                            NetworkAddressClassifier.isLinkLocalIp(lanHost)
                        ) {
                            continue
                        }
                        if (NetworkAddressClassifier.isTailnetIp(lanHost)) {
                            tailnetCandidates.add(lanHost)
                            continue
                        }
                        val key = "$lanHost:$webPort"
                        if (seenHosts.add(key)) {
                            val pinned = resolveNodeSpkiPin(
                                presenceWebServerPin = presencePin,
                                hintWebServerPin = hintByHost[lanHost]?.webServerPin,
                                signPubKey = signPubKey,
                            )
                            lanResult.add(
                                UpstreamNodeEndpoint(nodeId, label, lanHost, webPort, pinned, isLan = true),
                            )
                        }
                    }
                }

                // 2. Tailnet IP (via embedded tsnet or external Tailscale; also catches legacy Broker lanIps)
                val primaryTailnet = presence.optString("tailnetIp").trim()
                if (primaryTailnet.isNotEmpty()) tailnetCandidates.add(0, primaryTailnet)
                for (tailnetHost in tailnetCandidates) {
                    if (NetworkAddressClassifier.isLoopbackOrUnspecified(tailnetHost) ||
                        NetworkAddressClassifier.isLinkLocalIp(tailnetHost)
                    ) {
                        continue
                    }
                    val key = "$tailnetHost:$webPort"
                    if (seenHosts.add(key)) {
                        val pinned = resolveNodeSpkiPin(
                            presenceWebServerPin = presencePin,
                            hintWebServerPin = hintByHost[tailnetHost]?.webServerPin,
                            signPubKey = signPubKey,
                        )
                        tailnetResult.add(
                            UpstreamNodeEndpoint(nodeId, label, tailnetHost, webPort, pinned, isLan = false),
                        )
                    }
                }
            }

            // Append pairing hints if NS4 presence had not yet propagated when snapshot was issued
            for (hint in hints) {
                if (NetworkAddressClassifier.isLoopbackOrUnspecified(hint.host) ||
                    NetworkAddressClassifier.isLinkLocalIp(hint.host)
                ) {
                    continue
                }
                val key = "${hint.host}:${hint.webPort}"
                if (seenHosts.add(key)) {
                    val effectiveIsLan = NetworkAddressClassifier.isEffectiveLanHost(hint.host, hint.isLan)
                    val ep = UpstreamNodeEndpoint(
                        deviceId = "hint-${hint.host}",
                        label = hint.host,
                        host = hint.host,
                        webPort = hint.webPort,
                        spkiPin = hint.webServerPin,
                        isLan = effectiveIsLan,
                    )
                    if (effectiveIsLan) lanResult.add(ep) else tailnetResult.add(ep)
                }
            }
            return lanResult + tailnetResult
        }
    }

    private val lock = Any()
    private val workspaceDir = File(context.filesDir, "workspace").apply { mkdirs() }
    private val identityFile = File(workspaceDir, "identity.enc")
    private val tsnetConfigFile = File(workspaceDir, "tsnet-config.enc")
    private val snapshotFile = File(workspaceDir, "snapshot.json")
    private val hintsFile = File(workspaceDir, "pairing-hints.json")
    private val lastEndpointFile = File(workspaceDir, "last-endpoint.json")
    private val tsnetDir = File(context.filesDir, "tsnet")
    private var cachedIdentity: DeviceIdentityRecord? = null
    private var cachedLastEndpoint: LastConnectedEndpoint? = null
    private var lastEndpointLoaded = false

    fun tsnetStateDir(): File = tsnetDir

    fun tsnetCaCertFile(): File = File(tsnetDir, "ca.crt")

    fun getOrCreateIdentity(): DeviceIdentityRecord = synchronized(lock) {
        cachedIdentity?.let { return it }
        if (identityFile.exists()) {
            try {
                val loaded = decryptIdentity(AtomicFile(identityFile).readFully())
                cachedIdentity = loaded
                return loaded
            } catch (_: Exception) {
                // Keystore key invalidated (OS upgrade / security reset) or corrupted identity.enc:
                // self-heal by clearing broken keystore alias + stale files and rotating a fresh identity.
                resetCorruptedKeystoreAndIdentity()
            }
        }
        val sign = CryptoUtils.generateEd25519KeyPair()
        val box = CryptoUtils.generateX25519KeyPair()
        val deviceId = CryptoUtils.deriveDeviceId(sign.pubKey)
        val created = DeviceIdentityRecord(
            deviceId = deviceId,
            signPubKey = sign.pubKey,
            signPrivKey = sign.privKey,
            boxPubKey = box.pubKey,
            boxPrivKey = box.privKey,
        )
        persistIdentity(created)
        cachedIdentity = created
        return created
    }

    fun getDeviceId(): String = getOrCreateIdentity().deviceId

    fun getWorkspaceId(): String? = synchronized(lock) {
        val snap = readSnapshotJson() ?: return null
        snap.optJSONObject("ns1")?.optString("workspaceId")?.takeIf { it.startsWith("ws_") }
    }

    fun getSelfRole(): String = synchronized(lock) {
        val snap = readSnapshotJson() ?: return "member"
        val selfId = getDeviceId()
        val rawRole = snap.optJSONObject("ns1")
            ?.optJSONObject("members")
            ?.optJSONObject(selfId)
            ?.optJSONObject("data")
            ?.optString("role", "member")
            ?: "member"
        if (rawRole == "root") "root" else "member"
    }

    fun getSelfLabel(): String? = synchronized(lock) {
        val snap = readSnapshotJson() ?: return null
        resolveSelfLabelFromSnapshot(snap, getDeviceId())
    }

    fun isPaired(): Boolean = getWorkspaceId() != null

    fun saveSnapshot(snapshotJson: JSONObject, webHints: List<PairingWebHint> = emptyList()) =
        synchronized(lock) {
            val ns1 = snapshotJson.optJSONObject("ns1")
                ?: throw IllegalArgumentException("snapshot missing ns1")
            val wsId = ns1.optString("workspaceId")
            require(wsId.startsWith("ws_")) { "invalid snapshot workspaceId" }
            atomicWrite(snapshotFile, snapshotJson.toString().toByteArray(Charsets.UTF_8))
            if (webHints.isNotEmpty()) {
                val arr = JSONArray()
                for (h in webHints) {
                    if (CryptoUtils.isValidSpkiPin(h.webServerPin) && h.webPort in 1..65535) {
                        arr.put(
                            JSONObject()
                                .put("host", h.host)
                                .put("webPort", h.webPort)
                                .put("webServerPin", h.webServerPin)
                                .put("isLan", h.isLan),
                        )
                    }
                }
                atomicWrite(hintsFile, arr.toString().toByteArray(Charsets.UTF_8))
            }
        }

    fun readSnapshotJson(): JSONObject? = synchronized(lock) {
        if (!snapshotFile.exists()) return null
        return try {
            JSONObject(String(AtomicFile(snapshotFile).readFully(), Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Imports a Zero-Hub member bundle (`{ version: 1, identity?, snapshot }`) with full structural
     * and cryptographic identity consistency checks before touching local persisted state.
     */
    fun importMemberBundle(bundleText: String): Pair<String, String> = synchronized(lock) {
        val bundle = JSONObject(bundleText)
        require(bundle.optInt("version", 0) == 1) { "unsupported member bundle version" }
        val snapshot = bundle.optJSONObject("snapshot")
            ?: throw IllegalArgumentException("member bundle missing snapshot")
        val ns1 = snapshot.optJSONObject("ns1")
            ?: throw IllegalArgumentException("member bundle snapshot missing ns1")
        val wsId = ns1.optString("workspaceId").takeIf { it.startsWith("ws_") }
            ?: throw IllegalArgumentException("member bundle has invalid workspaceId")
        val members = ns1.optJSONObject("members")
            ?: throw IllegalArgumentException("member bundle missing ns1.members")
        val revoked = ns1.optJSONObject("revoked") ?: JSONObject()

        val idObj = bundle.optJSONObject("identity")
        val targetDeviceId: String
        var candidateIdentity: DeviceIdentityRecord? = null
        if (idObj != null) {
            val sign = idObj.getJSONObject("sign")
            val box = idObj.getJSONObject("box")
            val devId = idObj.getString("deviceId")
            val signPub = sign.getString("pubKey")
            val signPriv = sign.getString("privKey")
            require(CryptoUtils.deriveDeviceId(signPub) == devId) {
                "member bundle deviceId does not match sign.pubKey"
            }
            // Verify private key corresponds to public key via round-trip test signature
            val probe = "starhive-bundle-check".toByteArray(Charsets.UTF_8)
            val sig = CryptoUtils.signEd25519Raw(probe, signPriv)
            require(CryptoUtils.verifyEd25519Raw(probe, sig, signPub)) {
                "member bundle private key does not match public key"
            }
            targetDeviceId = devId
            candidateIdentity = DeviceIdentityRecord(
                deviceId = devId,
                signPubKey = signPub,
                signPrivKey = signPriv,
                boxPubKey = box.getString("pubKey"),
                boxPrivKey = box.getString("privKey"),
            )
        } else {
            targetDeviceId = getDeviceId()
        }

        val memberData = members.optJSONObject(targetDeviceId)?.optJSONObject("data")
            ?: throw IllegalArgumentException("device $targetDeviceId is not in bundle ns1.members")
        require(!revoked.has(targetDeviceId)) { "device $targetDeviceId is already revoked in bundle" }
        val expectedPub = candidateIdentity?.signPubKey ?: getOrCreateIdentity().signPubKey
        require(memberData.optString("signPubKey") == expectedPub) {
            "ns1 member signPubKey mismatch for $targetDeviceId"
        }

        if (candidateIdentity != null) {
            persistIdentity(candidateIdentity)
            cachedIdentity = candidateIdentity
        }
        clearLastConnectedEndpointLocked()
        saveSnapshot(snapshot)
        val rawRole = memberData.optString("role", "member")
        return wsId to (if (rawRole == "root") "root" else "member")
    }

    /**
     * Encrypts and persists embedded `tsnet` control-plane metadata using the hardware-backed
     * Android Keystore AES-256-GCM master key (never storing plaintext control pins on disk).
     */
    fun saveTsnetConfig(config: TsnetStoredConfig) = synchronized(lock) {
        require(config.controlHost.isNotBlank()) { "tsnet controlHost is required" }
        require(config.controlPort in 1..65535) { "tsnet controlPort out of range" }
        if (config.controlPin.isNotBlank()) {
            require(CryptoUtils.isValidSpkiPin(config.controlPin)) { "invalid tsnet controlPin" }
        }
        val plain = JSONObject()
            .put("v", VAULT_VERSION)
            .put("controlHost", config.controlHost.trim())
            .put("controlIp", config.controlIp.trim())
            .put("controlPort", config.controlPort)
            .put("controlPin", config.controlPin.trim())
            .put("caSha256", config.caSha256.trim())
            .put("hostname", config.hostname.trim())
            .toString()
            .toByteArray(Charsets.UTF_8)
        persistEncryptedBlob(tsnetConfigFile, plain)
    }

    fun readTsnetConfig(): TsnetStoredConfig? = synchronized(lock) {
        if (!tsnetConfigFile.exists()) return null
        return runCatching {
            val plain = decryptEncryptedBlob(AtomicFile(tsnetConfigFile).readFully())
            val obj = JSONObject(String(plain, Charsets.UTF_8))
            val host = obj.optString("controlHost").trim()
            val port = obj.optInt("controlPort", 8444)
            if (host.isEmpty() || port !in 1..65535) return@runCatching null
            TsnetStoredConfig(
                controlHost = host,
                controlIp = obj.optString("controlIp").trim(),
                controlPort = port,
                controlPin = obj.optString("controlPin").trim(),
                caSha256 = obj.optString("caSha256").trim(),
                hostname = obj.optString("hostname").trim(),
            )
        }.getOrNull()
    }

    /** Clears persisted tsnet metadata, CA cert cache, and Go tsnet state directory. */
    fun wipeTsnetState() = synchronized(lock) {
        if (tsnetConfigFile.exists()) runCatching { AtomicFile(tsnetConfigFile).delete() }
        if (tsnetDir.exists()) runCatching { tsnetDir.deleteRecursively() }
    }

    /**
     * Lists candidate online Hub/Broker nodes exposing remote Local Web (`webEnabled && webBind != 'loopback'`),
     * ordered LAN-first (direct low-latency path) followed by Tailnet endpoints, preferring live NS4
     * `presence.webServerPin`, then pairing-time hints, and falling back to each node's NS1 Ed25519 SPKI pin.
     */
    fun listOnlineWebNodes(): List<UpstreamNodeEndpoint> = synchronized(lock) {
        val snap = readSnapshotJson() ?: return emptyList()
        return buildOrderedOnlineWebNodes(snap, getDeviceId(), readPairingHints())
    }

    /** Constructs a self-signed NS3 JoinRequest (`deviceKind = "client"`) strictly inside Kotlin. */
    fun buildSignedJoinRequest(
        workspaceId: String,
        inviteCode: String,
        label: String,
        ttlMs: Long = 24L * 60 * 60 * 1000,
    ): Pair<JSONObject, String> {
        val id = getOrCreateIdentity()
        val nowMs = System.currentTimeMillis()
        val sasCode = CryptoUtils.deriveSasCode(workspaceId, id.signPubKey)
        val data = JSONObject().apply {
            put("requestId", UUID.randomUUID().toString())
            put("workspaceId", workspaceId)
            put("deviceId", id.deviceId)
            put("signPubKey", id.signPubKey)
            put("boxPubKey", id.boxPubKey)
            put("hostname", label.ifBlank { Build.MODEL ?: "Android" })
            put("os", "android")
            put("arch", resolveNormalizedArch())
            put("deviceKind", "client")
            put("sasCode", sasCode)
            put("inviteHash", CryptoUtils.sha256Hex(inviteCode))
            put("createdAt", Instant.ofEpochMilli(nowMs).toString())
            put("expiresAt", Instant.ofEpochMilli(nowMs + ttlMs).toString())
        }
        val toSign = "${CryptoUtils.DOMAIN_SEP_JOIN_REQUEST}${CryptoUtils.canonicalJson(data)}"
        val signature = CryptoUtils.signEd25519Base64(toSign.toByteArray(Charsets.UTF_8), id.signPrivKey)
        val envelope = JSONObject().apply {
            put("data", data)
            put("signerDeviceId", id.deviceId)
            put("signature", signature)
        }
        return envelope to sasCode
    }

    /** Signs the canonical `/api/login/device/verify` payload strictly inside Kotlin. */
    fun signWebLoginChallenge(workspaceId: String, nonce: String): String {
        val id = getOrCreateIdentity()
        val payload = CryptoUtils.buildDeviceLoginSigningPayload(workspaceId, id.deviceId, nonce)
        return CryptoUtils.signEd25519Base64Url(payload, id.signPrivKey)
    }

    fun saveLastConnectedEndpoint(endpoint: LastConnectedEndpoint) {
        synchronized(lock) {
            if (endpoint.deviceId.isBlank() || endpoint.host.isBlank() || endpoint.webPort !in 1..65535) return
            val normalized = endpoint.copy(
                deviceId = endpoint.deviceId.trim(),
                host = endpoint.host.trim(),
                isLan = NetworkAddressClassifier.isEffectiveLanHost(endpoint.host, endpoint.isLan),
                networkSignature = endpoint.networkSignature.trim(),
            )
            if (lastEndpointLoaded && cachedLastEndpoint == normalized) return
            cachedLastEndpoint = normalized
            lastEndpointLoaded = true
            runCatching {
                atomicWrite(
                    lastEndpointFile,
                    serializeLastConnectedEndpoint(normalized).toByteArray(Charsets.UTF_8),
                )
            }
        }
    }

    fun readLastConnectedEndpoint(): LastConnectedEndpoint? = synchronized(lock) {
        if (lastEndpointLoaded) return cachedLastEndpoint
        lastEndpointLoaded = true
        if (!lastEndpointFile.exists()) {
            cachedLastEndpoint = null
            return null
        }
        val parsed = runCatching {
            parseLastConnectedEndpoint(String(AtomicFile(lastEndpointFile).readFully(), Charsets.UTF_8))
        }.getOrNull()
        cachedLastEndpoint = parsed
        return parsed
    }

    fun clearLastConnectedEndpoint() = synchronized(lock) {
        clearLastConnectedEndpointLocked()
    }

    private fun clearLastConnectedEndpointLocked() {
        cachedLastEndpoint = null
        lastEndpointLoaded = true
        if (lastEndpointFile.exists()) runCatching { AtomicFile(lastEndpointFile).delete() }
    }

    /** Wipes workspace state, embedded tsnet state/CA cache, AND rotates device identity on revocation/reset. */
    fun wipeAllIdentityAndWorkspace() = synchronized(lock) {
        if (snapshotFile.exists()) AtomicFile(snapshotFile).delete()
        if (hintsFile.exists()) AtomicFile(hintsFile).delete()
        if (identityFile.exists()) AtomicFile(identityFile).delete()
        clearLastConnectedEndpointLocked()
        wipeTsnetState()
        cachedIdentity = null
    }

    private fun readPairingHints(): List<PairingWebHint> {
        if (!hintsFile.exists()) return emptyList()
        return runCatching {
            val arr = JSONArray(String(AtomicFile(hintsFile).readFully(), Charsets.UTF_8))
            val out = ArrayList<PairingWebHint>()
            for (i in 0 until arr.length()) {
                val obj = arr.getJSONObject(i)
                val host = obj.optString("host")
                val port = obj.optInt("webPort", 0)
                val pin = obj.optString("webServerPin")
                val isLan = obj.optBoolean("isLan", false)
                if (host.isNotBlank() && port in 1..65535 && CryptoUtils.isValidSpkiPin(pin)) {
                    out.add(PairingWebHint(host, port, pin, isLan))
                }
            }
            out
        }.getOrDefault(emptyList())
    }

    private fun resolveNormalizedArch(): String {
        val abi = Build.SUPPORTED_ABIS.firstOrNull()?.lowercase() ?: return "arm64"
        return when {
            abi.contains("arm64") -> "arm64"
            abi.contains("x86_64") -> "x64"
            abi.contains("armeabi") -> "arm"
            else -> abi
        }
    }

    private fun deleteMasterKeyQuietly() {
        runCatching {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS)
            }
        }
    }

    private fun resetCorruptedKeystoreAndIdentity() {
        cachedIdentity = null
        deleteMasterKeyQuietly()
        runCatching { identityFile.delete() }
        runCatching { tsnetConfigFile.delete() }
        runCatching { snapshotFile.delete() }
        runCatching { hintsFile.delete() }
        runCatching { tsnetDir.deleteRecursively() }
    }

    private fun getOrCreateMasterKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val existing = try {
            ks.getKey(KEY_ALIAS, null) as? SecretKey
        } catch (_: GeneralSecurityException) {
            deleteMasterKeyQuietly()
            null
        } catch (_: ProviderException) {
            deleteMasterKeyQuietly()
            null
        }
        if (existing != null) return existing

        fun generate(strongBox: Boolean): SecretKey {
            val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
            val builder = KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
            if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                builder.setIsStrongBoxBacked(true)
            }
            gen.init(builder.build())
            return gen.generateKey()
        }

        return generateWithStrongBoxFallback(
            tryStrongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P,
            onBeforeFallback = { deleteMasterKeyQuietly() },
            generate = ::generate,
        )
    }

    private fun persistIdentity(record: DeviceIdentityRecord) {
        val plain = JSONObject().apply {
            put("v", VAULT_VERSION)
            put("deviceId", record.deviceId)
            put("signPubKey", record.signPubKey)
            put("signPrivKey", record.signPrivKey)
            put("boxPubKey", record.boxPubKey)
            put("boxPrivKey", record.boxPrivKey)
        }.toString().toByteArray(Charsets.UTF_8)
        persistEncryptedBlob(identityFile, plain)
    }

    private fun decryptIdentity(blobBytes: ByteArray): DeviceIdentityRecord {
        val plain = JSONObject(String(decryptEncryptedBlob(blobBytes), Charsets.UTF_8))
        return DeviceIdentityRecord(
            deviceId = plain.getString("deviceId"),
            signPubKey = plain.getString("signPubKey"),
            signPrivKey = plain.getString("signPrivKey"),
            boxPubKey = plain.getString("boxPubKey"),
            boxPrivKey = plain.getString("boxPrivKey"),
        )
    }

    private fun persistEncryptedBlob(target: File, plain: ByteArray) {
        fun encryptOnce(): Pair<ByteArray, ByteArray> {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateMasterKey())
            val iv = cipher.iv
            require(iv.size == GCM_IV_BYTES) { "unexpected GCM IV length" }
            return iv to cipher.doFinal(plain)
        }

        val (iv, ciphertext) = try {
            encryptOnce()
        } catch (_: GeneralSecurityException) {
            deleteMasterKeyQuietly()
            encryptOnce()
        } catch (_: ProviderException) {
            deleteMasterKeyQuietly()
            encryptOnce()
        }
        val blob = JSONObject().apply {
            put("v", VAULT_VERSION)
            put("iv", Base64.getEncoder().encodeToString(iv))
            put("ct", Base64.getEncoder().encodeToString(ciphertext))
        }.toString().toByteArray(Charsets.UTF_8)
        atomicWrite(target, blob)
    }

    private fun decryptEncryptedBlob(blobBytes: ByteArray): ByteArray {
        val blob = JSONObject(String(blobBytes, Charsets.UTF_8))
        require(blob.optInt("v", 0) == VAULT_VERSION) { "unsupported identity vault version" }
        val iv = Base64.getDecoder().decode(blob.getString("iv"))
        val ct = Base64.getDecoder().decode(blob.getString("ct"))
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateMasterKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
        return cipher.doFinal(ct)
    }

    private fun atomicWrite(target: File, data: ByteArray) {
        val atomic = AtomicFile(target)
        val fos = atomic.startWrite()
        try {
            fos.write(data)
            fos.flush()
            atomic.finishWrite(fos)
        } catch (e: Exception) {
            atomic.failWrite(fos)
            throw e
        }
    }
}
