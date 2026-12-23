package io.github.jurybu.catlink.social

import android.content.Context
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CloudTopologyReconciler
import io.github.jurybu.catlink.ConnectionConfig
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayPushService
import io.github.jurybu.catlink.RpcHttpResponse
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLDecoder
import java.util.Locale

/**
 * Credentials snapshot supplied to [io.github.jurybu.catlink.CloudRelay5gTransport]
 * when connecting to a logical array via secretless `catlink://p2#` (v: 3).
 */
data class TenantV3TransportAuth(
    val domainId: String,
    val uid: String,
    val deviceId: String,
    val accountMasterSeed32: ByteArray,
    val accountX25519Sk32: ByteArray,
    val deviceEd25519Seed32: ByteArray,
    val deviceCert: DeviceCert,
    val tenantGrantCertJson: JSONObject? = null,
    val accessPassUri: String? = null,
    val deviceEnrollToken: String? = null,
    val resolveKnownDeviceEdPk: (String, String) -> String?,
    val isDeviceRevoked: (String, String) -> Boolean,
    val operatorDelegationCertJson: JSONObject? = null,
    val getDeviceRevokedAtMs: (String, String) -> Long? = { _, _ -> null },
)

/**
 * Android Logical Array v3.0 state manager and local REST/0x60 facade.
 *
 * - Persists `domain_topology`, monotonic `min_seen_epoch`, `tenant_grant_cert`, and
 *   `domain_operator_cert` in [SocialDatabase]'s `social_meta` table with Android Keystore
 *   wrapping via [SocialKeystoreProtector] for sensitive credentials.
 * - Handles `account_sync_v2(op="sync_domain_operator_cert")` with strict cryptographic
 *   verification (`delegatee_pk == self_device_ed25519_pk` + `root_sig_hex`).
 * - Serves `/api/v1/array/...` and mobile direct `:443` `0x60` `/api/v1/admin/domain/...`
 *   routes without ever holding or proxying `domain_root_sk`.
 * - Power-safe design with zero background CPU lock acquisition.
 */
object LogicalArrayManager {

    private const val META_DOMAIN_TOPOLOGY = "la_v3_domain_topology"
    private const val META_MIN_SEEN_EPOCH_MAP = "la_v3_min_seen_epoch_map"
    private const val META_TENANT_GRANT_CERT = "la_v3_tenant_grant_cert"
    private const val META_DOMAIN_OPERATOR_CERT = "la_v3_domain_operator_cert"
    private const val META_PENDING_PASS_URI = "la_v3_pending_pass_uri"
    private const val META_ADMIN_ROLE = "la_v3_admin_role"
    private const val META_ADMIN_PERMS = "la_v3_admin_perms"
    private const val META_QUOTA_USAGE = "la_v3_quota_usage"
    private const val META_DOMAIN_ID = "la_v3_domain_id"
    private const val META_DOMAIN_ROOT_PK = "la_v3_domain_root_pk"
    private const val META_KICKED_AT_MAP = "la_v3_kicked_at_map"

    private const val WRAP_CTX_TENANT_GRANT = "la_v3_tenant_grant_cert"
    private const val WRAP_CTX_OPERATOR_CERT = "la_v3_domain_operator_cert"
    private const val WRAP_CTX_PENDING_PASS = "la_v3_pending_pass_uri"

    private const val DEFAULT_GUEST_POOL_QUOTA_BYTES = 536_870_912L
    private const val MIN_TENANT_QUOTA_BYTES = 32L * 1024L * 1024L
    private const val MAX_TENANT_QUOTA_BYTES = 8192L * 1024L * 1024L

    private val PASS_REVOKE_PATH_RE = Regex("^/api/v1/admin/domain/passes/([^/]+)/revoke$")
    private val TENANT_PATH_RE = Regex("^/api/v1/admin/domain/tenants/([^/]+)$")
    private val TENANT_KICK_PATH_RE = Regex("^/api/v1/admin/domain/tenants/([^/]+)/kick$")
    private val DELEGATION_REVOKE_PATH_RE = Regex("^/api/v1/admin/domain/delegations/([^/]+)/revoke$")

    private val stateLock = Any()

    // ---- Keystore-Protected State Persistence ----

    fun loadDomainTopology(db: SocialDatabase): JSONObject? = synchronized(stateLock) {
        val raw = db.getMetaValue(META_DOMAIN_TOPOLOGY) ?: return null
        try {
            val obj = LogicalArrayCodec.parseStrictJsonObject(raw)
            if (LogicalArrayCodec.verifyDomainTopology(obj)) obj else null
        } catch (_: Throwable) {
            null
        }
    }

    fun getMinSeenEpoch(db: SocialDatabase, domainId: String): Long = synchronized(stateLock) {
        if (domainId.isBlank()) return 0L
        val mapObj = loadMinSeenEpochMapLocked(db)
        mapObj.optLong(domainId, 0L)
    }

    private fun loadMinSeenEpochMapLocked(db: SocialDatabase): JSONObject {
        val raw = db.getMetaValue(META_MIN_SEEN_EPOCH_MAP) ?: return JSONObject()
        return try {
            JSONObject(raw)
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    private fun updateMinSeenEpochLocked(db: SocialDatabase, domainId: String, epoch: Long) {
        if (domainId.isBlank() || epoch <= 0L) return
        val mapObj = loadMinSeenEpochMapLocked(db)
        val prev = mapObj.optLong(domainId, 0L)
        if (epoch > prev) {
            mapObj.put(domainId, epoch)
            db.putMetaValue(META_MIN_SEEN_EPOCH_MAP, mapObj.toString())
        }
    }

    fun getKickedAtMs(db: SocialDatabase, domainId: String): Long = synchronized(stateLock) {
        if (domainId.isBlank()) return 0L
        loadKickedAtMapLocked(db).optLong(domainId, 0L)
    }

    private fun loadKickedAtMapLocked(db: SocialDatabase): JSONObject {
        val raw = db.getMetaValue(META_KICKED_AT_MAP) ?: return JSONObject()
        return try {
            JSONObject(raw)
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    private fun updateKickedAtMsLocked(db: SocialDatabase, domainId: String, kickedAtMs: Long) {
        if (domainId.isBlank() || kickedAtMs <= 0L) return
        val mapObj = loadKickedAtMapLocked(db)
        val prev = mapObj.optLong(domainId, 0L)
        if (kickedAtMs > prev) {
            mapObj.put(domainId, kickedAtMs)
            db.putMetaValue(META_KICKED_AT_MAP, mapObj.toString())
        }
    }

    fun loadTenantGrantCert(db: SocialDatabase): JSONObject? = synchronized(stateLock) {
        val wrapped = db.getMetaValue(META_TENANT_GRANT_CERT) ?: return null
        try {
            val plain = String(db.protector.unwrap(wrapped, WRAP_CTX_TENANT_GRANT), Charsets.UTF_8)
            LogicalArrayCodec.parseStrictJsonObject(plain)
        } catch (_: Throwable) {
            null
        }
    }

    private fun saveTenantGrantCertLocked(db: SocialDatabase, grant: JSONObject) {
        val wrapped = db.protector.wrap(grant.toString().toByteArray(Charsets.UTF_8), WRAP_CTX_TENANT_GRANT)
        db.putMetaValue(META_TENANT_GRANT_CERT, wrapped)
        val domainId = LogicalArrayCodec.optCleanString(grant, "domain_id")
        val rootPk = LogicalArrayCodec.optCleanString(grant, "domain_root_pk").lowercase(Locale.ROOT)
        if (domainId.isNotEmpty()) db.putMetaValue(META_DOMAIN_ID, domainId)
        if (rootPk.length == 64) db.putMetaValue(META_DOMAIN_ROOT_PK, rootPk)
    }

    private fun verifyAndAcceptGrantWithTopology(
        db: SocialDatabase,
        acct: SocialAccountRow,
        grant: JSONObject,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        val topo = loadDomainTopology(db) ?: return false
        val trustedPks = LogicalArrayCodec.extractTrustedNodePksFromTopology(topo)
        if (trustedPks.isEmpty()) return false
        val topoDomainId = LogicalArrayCodec.optCleanString(topo, "domain_id")
        val topoRootPk = LogicalArrayCodec.optCleanString(topo, "domain_root_pk").lowercase(Locale.ROOT)
        val grantUid = LogicalArrayCodec.optCleanString(grant, "uid")
        val grantDomainId = LogicalArrayCodec.optCleanString(grant, "domain_id")
        val grantRootPk = LogicalArrayCodec.optCleanString(grant, "domain_root_pk").lowercase(Locale.ROOT)
        if (grantUid != acct.uid || grantDomainId != topoDomainId || grantRootPk != topoRootPk) {
            return false
        }
        val compromised = extractStringSet(topo.optJSONArray("compromised_node_pks"))
        if (!LogicalArrayCodec.verifyTenantGrantCert(
                grant = grant,
                allowedNodePks = trustedPks,
                nowMs = nowMs,
                compromisedNodePks = compromised,
            )
        ) {
            return false
        }
        synchronized(stateLock) {
            saveTenantGrantCertLocked(db, grant)
            clearPendingPassUriLocked(db)
        }
        return true
    }

    private fun loadRawDomainOperatorCertLocked(db: SocialDatabase): AdminDelegationCert? {
        val wrapped = db.getMetaValue(META_DOMAIN_OPERATOR_CERT) ?: return null
        return try {
            val plain = String(db.protector.unwrap(wrapped, WRAP_CTX_OPERATOR_CERT), Charsets.UTF_8)
            AdminDelegationCert.fromJson(LogicalArrayCodec.parseStrictJsonObject(plain))
        } catch (_: Throwable) {
            null
        }
    }

    fun loadDomainOperatorCert(db: SocialDatabase, expectedDevicePkHex: String? = null): AdminDelegationCert? =
        synchronized(stateLock) {
            val cert = loadRawDomainOperatorCertLocked(db) ?: return null
            if (!expectedDevicePkHex.isNullOrBlank() &&
                !cert.delegateePk.equals(expectedDevicePkHex.trim(), ignoreCase = true)
            ) {
                return null
            }
            val topo = loadDomainTopology(db)
            val expectedRoot = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
                ?.takeIf { it.length == 64 }
                ?: cert.delegatorRootPk
            val ver = LogicalArrayCodec.verifyDelegationCert(cert, expectedRoot)
            if (!ver.ok) return null
            if (topo != null && isStringInJsonArray(topo.optJSONArray("revoked_delegations"), cert.delegationId)) {
                return null
            }
            cert
        }

    private fun saveDomainOperatorCertLocked(db: SocialDatabase, cert: AdminDelegationCert) {
        val wrapped = db.protector.wrap(cert.toJson().toString().toByteArray(Charsets.UTF_8), WRAP_CTX_OPERATOR_CERT)
        db.putMetaValue(META_DOMAIN_OPERATOR_CERT, wrapped)
        db.putMetaValue(META_DOMAIN_ID, cert.domainId)
        db.putMetaValue(META_DOMAIN_ROOT_PK, cert.delegatorRootPk.lowercase(Locale.ROOT))
    }

    private fun loadPendingPassUri(db: SocialDatabase): String? = synchronized(stateLock) {
        val wrapped = db.getMetaValue(META_PENDING_PASS_URI) ?: return null
        try {
            String(db.protector.unwrap(wrapped, WRAP_CTX_PENDING_PASS), Charsets.UTF_8)
                .trim()
                .takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
    }

    private fun savePendingPassUriLocked(db: SocialDatabase, uri: String) {
        val wrapped = db.protector.wrap(uri.toByteArray(Charsets.UTF_8), WRAP_CTX_PENDING_PASS)
        db.putMetaValue(META_PENDING_PASS_URI, wrapped)
    }

    private fun clearPendingPassUriLocked(db: SocialDatabase) {
        db.deleteMetaValue(META_PENDING_PASS_URI)
    }

    private fun loadCachedQuota(db: SocialDatabase): JSONObject? = synchronized(stateLock) {
        val raw = db.getMetaValue(META_QUOTA_USAGE) ?: return null
        try {
            JSONObject(raw)
        } catch (_: Throwable) {
            null
        }
    }

    private fun saveCachedQuotaLocked(db: SocialDatabase, quota: JSONObject) {
        db.putMetaValue(META_QUOTA_USAGE, quota.toString())
    }

    /**
     * Validates and atomically converges a signed `DomainTopology` against monotonic
     * `min_seen_epoch[domain_id]` and deterministic Tie-Breaker rules (Plan §2.5).
     */
    fun acceptDomainTopology(
        db: SocialDatabase,
        incoming: JSONObject,
        wire: SocialWireClient? = null,
        appCtx: Context? = null,
        allowUnanchoredTofu: Boolean = false,
    ): Boolean {
        var acceptedRelays: List<SocialRelayEndpoint> = emptyList()
        var drainingNodeIds: Set<String> = emptySet()
        var acceptedDomainId = ""
        var revokedLocalDelegation = false
        var revokedDelegationId = ""
        var kickedLocalTenant = false
        val acct = db.loadAccount()
        val connCfg = appCtx?.let {
            try {
                RelayConfigStore(it.applicationContext).loadConnectionConfig()
            } catch (_: Throwable) {
                null
            }
        }

        synchronized(stateLock) {
            val current = loadDomainTopology(db)
            val pinnedRootPk = current?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
                ?.takeIf { it.length == 64 }
                ?: db.getMetaValue(META_DOMAIN_ROOT_PK)?.takeIf { it.length == 64 }

            val domainId = LogicalArrayCodec.optCleanString(incoming, "domain_id")
            if (domainId.isEmpty()) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected DomainTopology with empty domain_id")
                return false
            }

            // Hard anti-TOFU anchor check: unpinned network 0x62 frames MUST match an already-anchored
            // expected domain_id (whose SHA-256 prefix cryptographically pins domain_root_pk), unless
            // delivered over an E2EE account_sync channel (allowUnanchoredTofu=true).
            if (pinnedRootPk == null && !allowUnanchoredTofu) {
                val anchoredDomainId = db.getMetaValue(META_DOMAIN_ID)?.trim().orEmpty()
                    .ifBlank { connCfg?.domainId?.trim().orEmpty() }
                if (anchoredDomainId.isEmpty() || anchoredDomainId != domainId) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "LogicalArray",
                        "Rejected unanchored DomainTopology (incoming=$domainId expected=${anchoredDomainId.ifBlank { "<none>" }})"
                    )
                    return false
                }
            }

            if (!LogicalArrayCodec.verifyDomainTopology(incoming, pinnedRootPk)) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected DomainTopology with invalid signature or mismatched root pk")
                return false
            }
            acceptedDomainId = domainId
            val incomingEpoch = CloudTopologyReconciler.parseValidManifestEpoch(incoming) ?: 0L
            if (incomingEpoch <= 0L) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected DomainTopology with invalid epoch=$incomingEpoch")
                return false
            }
            val minSeen = getMinSeenEpoch(db, domainId)
            if (incomingEpoch < minSeen) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected rollback DomainTopology epoch=$incomingEpoch < min_seen=$minSeen")
                return false
            }
            if (current != null &&
                LogicalArrayCodec.optCleanString(current, "domain_id") == domainId &&
                LogicalArrayCodec.compareDomainTopologyVersion(incoming, current) <= 0
            ) {
                // Identical or older version: idempotent no-op (prevents stale DomainTopology from
                // overwriting newer HMAC ClusterManifest endpoints on reconnect/status refresh).
                return false
            }

            // Read raw stored operator cert BEFORE persisting incoming topology to avoid
            // the revocation deadlock where loadDomainOperatorCert filters out revoked certs.
            val prevRawOp = loadRawDomainOperatorCertLocked(db)

            db.putMetaValue(META_DOMAIN_TOPOLOGY, incoming.toString())
            db.putMetaValue(META_DOMAIN_ID, domainId)
            db.putMetaValue(META_DOMAIN_ROOT_PK, LogicalArrayCodec.optCleanString(incoming, "domain_root_pk"))
            updateMinSeenEpochLocked(db, domainId, incomingEpoch)

            if (shouldRevokeStoredDelegation(prevRawOp?.delegationId, incoming)) {
                db.deleteMetaValue(META_DOMAIN_OPERATOR_CERT)
                db.putMetaValue(META_ADMIN_ROLE, "none")
                db.putMetaValue(META_ADMIN_PERMS, "[]")
                revokedLocalDelegation = true
                revokedDelegationId = prevRawOp?.delegationId.orEmpty()
            }
            if (acct != null && (
                    isStringInJsonArray(incoming.optJSONArray("revoked_tenants"), acct.uid) ||
                        isStringInJsonArray(incoming.optJSONArray("local_blocked_uids"), acct.uid)
                    )
            ) {
                db.deleteMetaValue(META_TENANT_GRANT_CERT)
                clearPendingPassUriLocked(db)
                val kickTs = incoming.optLong("updated_at_ms", 0L).takeIf { it > 0L } ?: System.currentTimeMillis()
                updateKickedAtMsLocked(db, domainId, kickTs)
                kickedLocalTenant = true
            }

            acceptedRelays = LogicalArrayCodec.extractActiveRelaysFromTopology(incoming)
            drainingNodeIds = CloudTopologyReconciler.extractDrainingNodeIdsFromDomainTopology(incoming)
        }

        // In cluster_secret Owner mode, HMAC-verified ClusterManifest is authoritative for physical
        // cloud endpoints so an older root-signed DomainTopology can never roll back a hot-swapped cloud.
        val isOwnerClusterSecretMode = connCfg != null && connCfg.clusterSecret.isNotBlank()
        if (acceptedRelays.isNotEmpty() && !isOwnerClusterSecretMode) {
            db.upsertRelays(acceptedRelays, replaceActiveSet = true, source = "home")
            wire?.updateRelays(acceptedRelays)
            if (appCtx != null) {
                RelayPushService.onExternalCloudTopologySynced(
                    context = appCtx,
                    activeRelays = acceptedRelays,
                    drainingNodeIds = drainingNodeIds,
                    source = "domain_topology",
                    domainId = acceptedDomainId.takeIf { it.isNotEmpty() },
                )
            }
        }
        if (revokedLocalDelegation) {
            SocialManager.emitLogicalArrayEventToUi(
                "delegation_revoked",
                JSONObject()
                    .put("domain_id", LogicalArrayCodec.optCleanString(incoming, "domain_id"))
                    .put("delegation_id", revokedDelegationId),
            )
        }
        if (kickedLocalTenant) {
            SocialManager.emitLogicalArrayEventToUi(
                "tenant_kicked",
                JSONObject()
                    .put("domain_id", LogicalArrayCodec.optCleanString(incoming, "domain_id"))
                    .put("local_history_preserved", true),
            )
        }
        return true
    }

    // ---- Auth Credentials Enrichment & p2#(v:3) 5G Transport Support ----

    fun enrichAuthCredentials(
        db: SocialDatabase,
        acct: SocialAccountRow,
        connCfg: ConnectionConfig,
        baseCreds: SocialAuthCredentials,
    ): SocialAuthCredentials {
        val topo = loadDomainTopology(db)
        val grant = loadTenantGrantCert(db)
        val opCert = loadDomainOperatorCert(db, acct.deviceEd25519Pk)
        val pendingPass = loadPendingPassUri(db)
        val pendingPassDecoded = pendingPass?.let {
            try {
                LogicalArrayCodec.decodeArrayAccessPassA1(it)
            } catch (_: Throwable) {
                null
            }
        }
        val domainId = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_id") }?.takeIf { it.isNotEmpty() }
            ?: grant?.let { LogicalArrayCodec.optCleanString(it, "domain_id") }?.takeIf { it.isNotEmpty() }
            ?: pendingPassDecoded?.domainId?.takeIf { it.isNotEmpty() }
            ?: opCert?.domainId?.takeIf { it.isNotEmpty() }
            ?: connCfg.domainId.trim().takeIf { it.isNotEmpty() }
            ?: db.getMetaValue(META_DOMAIN_ID).orEmpty()

        if (connCfg.clusterSecret.isNotBlank()) {
            return baseCreds.copy(
                domainId = domainId,
                domainOperatorCertJson = opCert?.toJson(),
            )
        }

        val shouldUseTenantV3 = domainId.isNotEmpty() &&
            (pendingPass != null || grant != null || opCert != null || connCfg.protocolVersion == 3)
        if (!shouldUseTenantV3) {
            return baseCreds
        }

        return baseCreds.copy(
            authMode = "tenant_ed25519_v3",
            domainId = domainId,
            accessPassUri = pendingPass,
            tenantGrantCertJson = grant,
            domainOperatorCertJson = opCert?.toJson(),
        )
    }

    fun hasTenantV35gCredentials(context: Context, connCfg: ConnectionConfig): Boolean {
        if (connCfg.clusterSecret.isNotBlank()) return false
        if (connCfg.cloudRpcEndpoints().isEmpty()) return false
        return try {
            val db = SocialManager.ensureInitialized(context)
            val acct = db.loadAccount() ?: return false
            val grant = loadTenantGrantCert(db)
            val pendingPass = loadPendingPassUri(db)
            val domainId = resolveDomainId(db, connCfg)
            acct.uid.isNotBlank() && domainId.isNotEmpty() &&
                (grant != null || pendingPass != null || connCfg.protocolVersion == 3)
        } catch (_: Throwable) {
            false
        }
    }

    fun buildTenantV3TransportAuth(context: Context, connCfg: ConnectionConfig): TenantV3TransportAuth? {
        return try {
            val db = SocialManager.ensureInitialized(context)
            val acct = db.loadAccount() ?: return null
            val domainId = resolveDomainId(db, connCfg)
            if (domainId.isEmpty()) return null
            val grant = loadTenantGrantCert(db)
            val pendingPass = loadPendingPassUri(db)
            if (grant == null && pendingPass == null && connCfg.protocolVersion != 3) return null
            val cert = DeviceCert.fromJson(JSONObject(acct.deviceCertJson)) ?: return null
            val opCert = loadDomainOperatorCert(db, acct.deviceEd25519Pk)
            val masterSeed = db.unwrapMasterSeed(acct)
            val identity = SocialCrypto.deriveAccountIdentity(masterSeed)
            val deviceSeed = db.unwrapDeviceSeed(acct)
            TenantV3TransportAuth(
                domainId = domainId,
                uid = acct.uid,
                deviceId = acct.deviceId,
                accountMasterSeed32 = masterSeed,
                accountX25519Sk32 = identity.x25519Sk,
                deviceEd25519Seed32 = deviceSeed,
                deviceCert = cert,
                tenantGrantCertJson = grant,
                accessPassUri = pendingPass,
                deviceEnrollToken = acct.pendingEnrollToken,
                resolveKnownDeviceEdPk = { uid, devId ->
                    db.getDevice(uid, devId)?.deviceEd25519Pk
                },
                isDeviceRevoked = { uid, devId ->
                    db.isDeviceRevoked(uid, devId)
                },
                operatorDelegationCertJson = opCert?.toJson(),
                getDeviceRevokedAtMs = { uid, devId ->
                    db.getDeviceRevokedAtMs(uid, devId)
                },
            )
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "LogicalArray", "buildTenantV3TransportAuth failed: ${t.javaClass.simpleName}")
            null
        }
    }

    // ---- Incoming Account Sync & Wire Lifecycle Hooks ----

    /**
     * Handles `account_sync_v2(op="sync_domain_operator_cert")` silently pushed by the
     * primary desktop holding `domain_root_sk`. Strictly enforces:
     *   1. `cert.delegatee_pk == self_device_ed25519_pk`
     *   2. `cert.kind == "domain_operator"` without bit6 (`manage_delegations`) or unknown bits
     *   3. Valid Ed25519 `root_sig_hex` against pinned/synced `domain_root_pk`
     */
    fun handleAccountSyncOperatorCert(
        appCtx: Context,
        db: SocialDatabase,
        acct: SocialAccountRow,
        plain: JSONObject,
        wire: SocialWireClient? = null,
    ): Boolean {
        val targetDeviceId = LogicalArrayCodec.optCleanString(plain, "target_device_id")
        if (targetDeviceId.isNotEmpty() && targetDeviceId != acct.deviceId) {
            return false
        }
        val rawCertObj = plain.optJSONObject("delegation_cert")
            ?: plain.optJSONObject("cert")
            ?: plain.optJSONObject("operator_cert")
            ?: return false
        val certObj = try {
            LogicalArrayCodec.parseStrictJsonObject(rawCertObj.toString())
        } catch (_: Throwable) {
            CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected non-strict domain_operator_cert JSON from account_sync_v2")
            return false
        }
        val cert = AdminDelegationCert.fromJson(certObj) ?: run {
            CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected malformed domain_operator_cert from account_sync_v2")
            return false
        }

        if (!cert.delegateePk.equals(acct.deviceEd25519Pk, ignoreCase = true)) {
            CatLinkDiagLogger.log(
                "WARN",
                "LogicalArray",
                "Rejected domain_operator_cert: delegatee_pk does not match self device_ed25519_pk"
            )
            return false
        }
        if (cert.kind != "domain_operator") {
            CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected delegation cert with unsupported kind=${cert.kind}")
            return false
        }
        if ((cert.permMask and LogicalArrayCodec.PERM_MANAGE_DELEGATIONS) != 0 ||
            (cert.permMask and LogicalArrayCodec.PERM_UNKNOWN_MASK) != 0
        ) {
            CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected domain_operator_cert with forbidden perm_mask=${cert.permMask}")
            return false
        }

        plain.optJSONObject("domain_topology")?.let { syncedTopo ->
            try {
                acceptDomainTopology(
                    db = db,
                    incoming = LogicalArrayCodec.parseStrictJsonObject(syncedTopo.toString()),
                    wire = wire,
                    appCtx = appCtx,
                    allowUnanchoredTofu = true,
                )
            } catch (_: Throwable) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected non-strict synced domain_topology JSON")
            }
        }

        val nowSec = System.currentTimeMillis() / 1000L
        synchronized(stateLock) {
            val topo = loadDomainTopology(db)
            val expectedRootPk = if (topo != null) {
                val topoRootPk = LogicalArrayCodec.optCleanString(topo, "domain_root_pk").lowercase(Locale.ROOT)
                if (topoRootPk.length == 64 && !cert.delegatorRootPk.equals(topoRootPk, ignoreCase = true)) {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected domain_operator_cert: root_pk mismatch with stored topology")
                    return false
                }
                if (isStringInJsonArray(topo.optJSONArray("revoked_delegations"), cert.delegationId)) {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected already-revoked domain_operator_cert ${cert.delegationId}")
                    return false
                }
                topoRootPk
            } else {
                cert.delegatorRootPk.lowercase(Locale.ROOT)
            }

            val ver = LogicalArrayCodec.verifyDelegationCert(
                cert = cert,
                expectedDomainRootPkHex = expectedRootPk,
                nowSec = nowSec,
            )
            if (!ver.ok) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Rejected domain_operator_cert: ${ver.reason}")
                return false
            }

            saveDomainOperatorCertLocked(db, cert)
            db.putMetaValue(META_ADMIN_ROLE, "domain_operator")
            db.putMetaValue(META_ADMIN_PERMS, JSONArray().apply { ver.permissions.forEach { put(it) } }.toString())
        }

        CatLinkDiagLogger.log(
            "INFO",
            "LogicalArray",
            "Verified and persisted domain_operator_cert ${cert.delegationId} for domain=${cert.domainId}"
        )
        SocialManager.emitLogicalArrayEventToUi(
            "array_status_updated",
            buildLocalArrayStatusJson(appCtx, db, null),
        )
        SocialManager.forceReconnect("domain_operator_cert_synced")
        return true
    }

    fun handleAccountSyncOperatorRevoke(
        db: SocialDatabase,
        acct: SocialAccountRow,
        plain: JSONObject,
    ) {
        val targetDeviceId = LogicalArrayCodec.optCleanString(plain, "target_device_id")
        val delegationId = LogicalArrayCodec.optCleanString(plain, "delegation_id")
        var cleared = false
        synchronized(stateLock) {
            val existing = loadRawDomainOperatorCertLocked(db)
            if (existing != null &&
                ((delegationId.isNotEmpty() && existing.delegationId == delegationId) ||
                    (targetDeviceId.isNotEmpty() && targetDeviceId == acct.deviceId))
            ) {
                db.deleteMetaValue(META_DOMAIN_OPERATOR_CERT)
                db.putMetaValue(META_ADMIN_ROLE, "none")
                db.putMetaValue(META_ADMIN_PERMS, "[]")
                cleared = true
            }
        }
        if (cleared) {
            SocialManager.emitLogicalArrayEventToUi(
                "delegation_revoked",
                JSONObject().put("delegation_id", delegationId),
            )
        }
    }

    fun onAuthSucceeded(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        authOk: JSONObject,
    ) {
        val domainCtx = authOk.optJSONObject("domain_context") ?: return
        val acct = db.loadAccount() ?: return

        domainCtx.optJSONObject("domain_topology")?.let { topo ->
            acceptDomainTopology(db, topo, wire, appCtx)
        }

        domainCtx.optJSONObject("tenant_grant_cert")?.let { grant ->
            if (!verifyAndAcceptGrantWithTopology(db, acct, grant)) {
                CatLinkDiagLogger.log("WARN", "LogicalArray", "Ignored unverified or unanchored tenant_grant_cert in AUTH_OK")
            }
        }

        val verifiedOpCert = loadDomainOperatorCert(db, acct.deviceEd25519Pk)
        synchronized(stateLock) {
            if (verifiedOpCert != null) {
                db.putMetaValue(META_ADMIN_ROLE, "domain_operator")
                db.putMetaValue(META_ADMIN_PERMS, JSONArray().apply { verifiedOpCert.permissions.forEach { put(it) } }.toString())
            } else {
                db.putMetaValue(META_ADMIN_ROLE, "none")
                db.putMetaValue(META_ADMIN_PERMS, "[]")
            }
            domainCtx.optJSONObject("quota_usage")?.let { quota ->
                saveCachedQuotaLocked(db, quota)
            }
        }

        SocialManager.emitLogicalArrayEventToUi(
            "array_status_updated",
            buildLocalArrayStatusJson(appCtx, db, wire),
        )
    }

    fun onDomainTopologyUpdated(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        topology: JSONObject,
    ) {
        if (acceptDomainTopology(db, topology, wire, appCtx)) {
            SocialManager.emitLogicalArrayEventToUi(
                "domain_topology_updated",
                JSONObject()
                    .put("domain_id", LogicalArrayCodec.optCleanString(topology, "domain_id"))
                    .put("epoch", topology.optLong("epoch", 0L))
                    .put("display_name", LogicalArrayCodec.optCleanString(topology, "display_name")),
            )
            SocialManager.emitLogicalArrayEventToUi(
                "array_status_updated",
                buildLocalArrayStatusJson(appCtx, db, wire),
            )
        }
    }

    fun onDomainEventReceived(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        eventName: String,
        data: JSONObject,
    ) {
        val acct = db.loadAccount() ?: return
        when (eventName) {
            "tenant_grant_updated" -> {
                val grant = data.optJSONObject("tenant_grant_cert") ?: data
                if (verifyAndAcceptGrantWithTopology(db, acct, grant)) {
                    SocialManager.emitLogicalArrayEventToUi(
                        "array_status_updated",
                        buildLocalArrayStatusJson(appCtx, db, wire),
                    )
                } else {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Ignored unverified or unanchored tenant_grant_updated event")
                }
            }

            "tenant_kicked" -> {
                val targetUid = LogicalArrayCodec.optCleanString(data, "target_uid")
                    .ifBlank { LogicalArrayCodec.optCleanString(data, "uid") }
                if (targetUid.isEmpty() || targetUid != acct.uid) {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Ignored tenant_kicked event with empty or non-matching uid")
                    return
                }
                val notice = data.optJSONObject("kick_notice")
                val topo = loadDomainTopology(db)
                val rootPk = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
                    ?: db.getMetaValue(META_DOMAIN_ROOT_PK).orEmpty()
                if (notice != null) {
                    val noticeTargetUid = LogicalArrayCodec.optCleanString(notice, "target_uid")
                    val revokedDelegations = extractStringSet(topo?.optJSONArray("revoked_delegations"))
                    val validNotice = rootPk.length == 64 &&
                        noticeTargetUid == acct.uid &&
                        LogicalArrayCodec.verifyTenantKickNotice(
                            notice = notice,
                            domainRootPkHex = rootPk,
                            revokedDelegations = revokedDelegations,
                            nowSec = System.currentTimeMillis() / 1000L,
                        )
                    if (!validNotice) {
                        CatLinkDiagLogger.log("WARN", "LogicalArray", "Ignored forged or invalid tenant_kicked notice")
                        return
                    }
                }
                val kickDomainId = LogicalArrayCodec.optCleanString(notice, "domain_id")
                    .ifBlank { LogicalArrayCodec.optCleanString(data, "domain_id") }
                    .ifBlank { LogicalArrayCodec.optCleanString(topo, "domain_id") }
                    .ifBlank { db.getMetaValue(META_DOMAIN_ID).orEmpty() }
                val kickedAtMs = notice?.optLong("kicked_at_ms", 0L)?.takeIf { it > 0L }
                    ?: data.optLong("kicked_at_ms", 0L).takeIf { it > 0L }
                    ?: System.currentTimeMillis()
                synchronized(stateLock) {
                    db.deleteMetaValue(META_TENANT_GRANT_CERT)
                    clearPendingPassUriLocked(db)
                    if (kickDomainId.isNotEmpty()) {
                        updateKickedAtMsLocked(db, kickDomainId, kickedAtMs)
                    }
                }
                try {
                    io.github.jurybu.catlink.files.CatLinkAttachmentManager.clearPersistentAttachmentCache(appCtx)
                } catch (_: Throwable) {
                }
                SocialManager.emitLogicalArrayEventToUi(
                    "tenant_kicked",
                    JSONObject(data.toString()).put("local_history_preserved", true),
                )
                SocialManager.emitLogicalArrayEventToUi(
                    "array_status_updated",
                    buildLocalArrayStatusJson(appCtx, db, wire),
                )
            }

            "delegation_revoked" -> {
                val delegationId = LogicalArrayCodec.optCleanString(data, "delegation_id")
                if (delegationId.isEmpty()) {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Ignored delegation_revoked event with empty delegation_id")
                    return
                }
                var revokedLocal = false
                synchronized(stateLock) {
                    val localOp = loadRawDomainOperatorCertLocked(db)
                    if (localOp != null && localOp.delegationId == delegationId) {
                        db.deleteMetaValue(META_DOMAIN_OPERATOR_CERT)
                        db.putMetaValue(META_ADMIN_ROLE, "none")
                        db.putMetaValue(META_ADMIN_PERMS, "[]")
                        revokedLocal = true
                    }
                }
                if (revokedLocal) {
                    SocialManager.emitLogicalArrayEventToUi("delegation_revoked", data)
                    SocialManager.emitLogicalArrayEventToUi(
                        "array_status_updated",
                        buildLocalArrayStatusJson(appCtx, db, wire),
                    )
                }
            }
        }
    }

    // ---- Local HTTP Facade (`/api/v1/array/*` & `/api/v1/admin/domain/*`) ----

    fun isManagedHttpPath(pathOnly: String): Boolean =
        pathOnly.startsWith("/api/v1/array/") || pathOnly.startsWith("/api/v1/admin/domain/")

    fun handleHttpRoute(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        method: String,
        pathOnly: String,
        query: Map<String, String>,
        bodyJson: String?,
    ): RpcHttpResponse? {
        if (!isManagedHttpPath(pathOnly)) return null
        val upperMethod = method.uppercase(Locale.ROOT)
        val body = parseBodyObject(bodyJson)
        return try {
            val resultData: Any = when {
                upperMethod == "GET" && pathOnly == "/api/v1/array/status" ->
                    handleArrayStatus(appCtx, db, wire)

                upperMethod == "POST" && pathOnly == "/api/v1/array/pass/inspect" ->
                    handlePassInspect(db, body)

                upperMethod == "POST" && pathOnly == "/api/v1/array/join" ->
                    handleArrayJoin(appCtx, db, wire, body)

                upperMethod == "POST" && pathOnly == "/api/v1/array/leave" ->
                    handleArrayLeave(appCtx, db, wire, body)

                upperMethod == "GET" && pathOnly == "/api/v1/admin/domain/overview" ->
                    handleAdminOverview(appCtx, db, wire)

                upperMethod == "POST" && pathOnly == "/api/v1/admin/domain/passes" ->
                    handleAdminIssuePass(appCtx, db, wire, body)

                upperMethod == "GET" && pathOnly == "/api/v1/admin/domain/passes" ->
                    handleAdminListPasses(db, wire)

                upperMethod == "POST" && PASS_REVOKE_PATH_RE.matches(pathOnly) -> {
                    val passId = decodePathSeg(PASS_REVOKE_PATH_RE.matchEntire(pathOnly)!!.groupValues[1])
                    handleAdminRevokePass(db, wire, passId)
                }

                upperMethod == "GET" && pathOnly == "/api/v1/admin/domain/tenants" ->
                    handleAdminListTenants(db, wire)

                upperMethod == "PATCH" && TENANT_PATH_RE.matches(pathOnly) -> {
                    val uid = decodePathSeg(TENANT_PATH_RE.matchEntire(pathOnly)!!.groupValues[1])
                    handleAdminUpdateTenant(db, wire, uid, body)
                }

                upperMethod == "POST" && TENANT_KICK_PATH_RE.matches(pathOnly) -> {
                    val uid = decodePathSeg(TENANT_KICK_PATH_RE.matchEntire(pathOnly)!!.groupValues[1])
                    handleAdminKickTenant(db, wire, uid, body)
                }

                upperMethod == "GET" && pathOnly == "/api/v1/admin/domain/delegations" ->
                    handleAdminListDelegations(db, wire)

                upperMethod == "POST" && (
                    pathOnly == "/api/v1/admin/domain/init" ||
                        pathOnly == "/api/v1/admin/domain/delegations" ||
                        pathOnly == "/api/v1/admin/domain/operators" ||
                        pathOnly == "/api/v1/admin/domain/topology/sync" ||
                        DELEGATION_REVOKE_PATH_RE.matches(pathOnly)
                    ) -> {
                    throw LogicalArrayError(
                        "ADMIN_SIGNATURE_REQUIRED",
                        "该操作需要主控端离线根密钥，请在主力电脑本机执行",
                    )
                }

                else -> throw LogicalArrayError("NOT_FOUND", "不支持的逻辑阵列接口请求")
            }
            val envelope = JSONObject().put("ok", true).put("data", resultData)
            RpcHttpResponse(200, envelope.toString())
        } catch (err: LogicalArrayError) {
            val status = LogicalArrayCodec.mapErrorCodeToHttpStatus(err.code)
            val errBody = JSONObject()
                .put("ok", false)
                .put("error_code", err.code)
                .put("error_message", err.message)
                .toString()
            RpcHttpResponse(status, errBody)
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            val (code, msg) = extractRemoteErrorCode(t)
            val status = LogicalArrayCodec.mapErrorCodeToHttpStatus(code)
            val errBody = JSONObject()
                .put("ok", false)
                .put("error_code", code)
                .put("error_message", msg)
                .toString()
            RpcHttpResponse(status, errBody)
        }
    }

    /**
     * Thin dispatch surface for `SocialManager.invoke` JS bridge actions.
     */
    fun invokeAction(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        method: String,
        params: JSONObject,
    ): Any? = when (method) {
        "array_status" -> handleArrayStatus(appCtx, db, wire)
        "array_pass_inspect" -> handlePassInspect(db, params)
        "array_join" -> handleArrayJoin(appCtx, db, wire, params)
        "array_leave" -> handleArrayLeave(appCtx, db, wire, params)
        "domain_admin_overview" -> handleAdminOverview(appCtx, db, wire)
        "domain_admin_issue_pass" -> handleAdminIssuePass(appCtx, db, wire, params)
        "domain_admin_list_passes" -> handleAdminListPasses(db, wire)
        "domain_admin_revoke_pass" -> handleAdminRevokePass(
            db,
            wire,
            LogicalArrayCodec.optCleanString(params, "pass_id"),
        )
        "domain_admin_list_tenants" -> handleAdminListTenants(db, wire)
        "domain_admin_update_tenant" -> handleAdminUpdateTenant(
            db,
            wire,
            LogicalArrayCodec.optCleanString(params, "uid"),
            params,
        )
        "domain_admin_kick_tenant" -> handleAdminKickTenant(
            db,
            wire,
            LogicalArrayCodec.optCleanString(params, "uid"),
            params,
        )
        "domain_admin_list_delegations" -> handleAdminListDelegations(db, wire)
        "array_http_invoke" -> {
            val httpMethod = LogicalArrayCodec.optCleanString(params, "method").ifBlank { "GET" }
            val rawPath = LogicalArrayCodec.optCleanString(params, "path")
            val qIdx = rawPath.indexOf('?')
            val pathOnly = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
            val queryMap = if (qIdx >= 0) parseQueryMap(rawPath.substring(qIdx + 1)) else emptyMap()
            val bodyStr = params.opt("body")?.let { b ->
                when (b) {
                    JSONObject.NULL -> null
                    is JSONObject -> b.toString()
                    is String -> b
                    else -> b.toString()
                }
            }
            val resp = handleHttpRoute(appCtx, db, wire, httpMethod, pathOnly, queryMap, bodyStr)
                ?: RpcHttpResponse(
                    404,
                    JSONObject()
                        .put("ok", false)
                        .put("error_code", "NOT_FOUND")
                        .put("error_message", "不支持的逻辑阵列接口请求")
                        .toString(),
                )
            JSONObject()
                .put("status", resp.status)
                .put("body_json", resp.bodyJson)
        }
        else -> null
    }

    // ---- Member / Guest Operations (`/api/v1/array/*`) ----

    private fun handleArrayStatus(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
    ): JSONObject {
        if (wire != null && wire.isConnected()) {
            try {
                val (_, remote) = wire.sendDomainControl("get_array_status", JSONObject(), timeoutMs = 8_000L)
                remote.optJSONObject("domain_topology")?.let { acceptDomainTopology(db, it, wire, appCtx) }
                remote.optJSONObject("quota_usage")?.let { q ->
                    synchronized(stateLock) { saveCachedQuotaLocked(db, q) }
                }
                remote.optJSONObject("tenant_grant_cert")?.let { g ->
                    val acct = db.loadAccount()
                    if (acct != null) {
                        verifyAndAcceptGrantWithTopology(db, acct, g)
                    }
                }
            } catch (_: Throwable) {
                // Fall back gracefully to persisted local state when offline or cloud still on v2
            }
        }
        return buildLocalArrayStatusJson(appCtx, db, wire)
    }

    private fun handlePassInspect(db: SocialDatabase, params: JSONObject): JSONObject {
        val uri = LogicalArrayCodec.optCleanString(params, "uri")
            .ifBlank { LogicalArrayCodec.optCleanString(params, "pass_uri") }
        if (uri.isEmpty()) {
            throw LogicalArrayError("A1_INVALID", "通行证链接不能为空")
        }
        val decoded = LogicalArrayCodec.decodeArrayAccessPassA1(uri)
        val nowSec = System.currentTimeMillis() / 1000L
        if (decoded.issuedAtSec > nowSec + 300L) {
            return decoded.toInspectJson(
                valid = false,
                errorCode = "A1_INVALID",
                errorMessage = "通行证签发时间异常（超前于当前时间）",
            )
        }
        if (nowSec > decoded.expSec) {
            return decoded.toInspectJson(
                valid = false,
                errorCode = "PASS_EXPIRED",
                errorMessage = "该逻辑阵列通行证已过期",
            )
        }
        val opCert = decoded.operatorCert
        if (opCert != null && nowSec > opCert.expSec) {
            return decoded.toInspectJson(
                valid = false,
                errorCode = "PASS_EXPIRED",
                errorMessage = "签发该通行证的管理员运维证已过期",
            )
        }
        val acct = db.loadAccount()
        if (acct != null && decoded.boundUid != null && decoded.boundUid != acct.uid) {
            return decoded.toInspectJson(
                valid = false,
                errorCode = "PASS_BOUND_UID_MISMATCH",
                errorMessage = "该定向通行证仅限指定账号使用，与当前账号不匹配",
            )
        }
        val localTopo = loadDomainTopology(db)
        val localKickedAtMs = getKickedAtMs(db, decoded.domainId)
        checkLocalPassRevocationAndKick(decoded, localTopo, localKickedAtMs)?.let { (errCode, errMsg) ->
            return decoded.toInspectJson(
                valid = false,
                errorCode = errCode,
                errorMessage = errMsg,
            )
        }
        return decoded.toInspectJson(valid = true)
    }

    private fun handleArrayJoin(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        params: JSONObject,
    ): JSONObject {
        val uri = LogicalArrayCodec.optCleanString(params, "uri")
            .ifBlank { LogicalArrayCodec.optCleanString(params, "pass_uri") }
        if (uri.isEmpty()) {
            throw LogicalArrayError("A1_INVALID", "通行证链接不能为空")
        }
        val nowSec = System.currentTimeMillis() / 1000L
        val decoded = LogicalArrayCodec.decodeArrayAccessPassA1(uri, nowSec = nowSec, enforceExpiry = true)

        val displayName = LogicalArrayCodec.optCleanString(params, "display_name")
        val acct = SocialManager.getOrCreateAccountForArrayJoin(appCtx, db, displayName)
        if (decoded.boundUid != null && decoded.boundUid != acct.uid) {
            throw LogicalArrayError("PASS_BOUND_UID_MISMATCH", "该定向通行证与当前账号不匹配")
        }
        val localTopo = loadDomainTopology(db)
        val localKickedAtMs = getKickedAtMs(db, decoded.domainId)
        checkLocalPassRevocationAndKick(decoded, localTopo, localKickedAtMs)?.let { (errCode, errMsg) ->
            throw LogicalArrayError(errCode, errMsg)
        }

        synchronized(stateLock) {
            savePendingPassUriLocked(db, uri)
            db.putMetaValue(META_DOMAIN_ID, decoded.domainId)
            db.putMetaValue(META_DOMAIN_ROOT_PK, decoded.domainRootPk)
        }

        db.upsertRelays(decoded.bootstrapNodes, replaceActiveSet = false)
        val activeWire = wire ?: throw LogicalArrayError("CLOUD_NOT_CONNECTED", "社交云引擎尚未初始化")
        activeWire.backgroundPowerSave = !RelayPushService.isAppForeground
        activeWire.start(decoded.bootstrapNodes)
        activeWire.forceReconnect("array_join")
        if (!activeWire.awaitConnected(15_000L)) {
            throw LogicalArrayError("CLOUD_NOT_CONNECTED", "连接逻辑阵列云节点超时，请检查网络后重试")
        }

        val summary = buildArraySummaryJson(appCtx, db, activeWire, fallbackPass = decoded)
        SocialManager.emitLogicalArrayEventToUi(
            "array_status_updated",
            buildLocalArrayStatusJson(appCtx, db, activeWire),
        )
        return JSONObject().put("array_summary", summary)
    }

    private fun handleArrayLeave(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        params: JSONObject,
    ): JSONObject {
        if (!params.optBoolean("confirm", true)) {
            throw LogicalArrayError("BAD_REQUEST", "请确认退出逻辑阵列")
        }
        val purgeCloudData = params.optBoolean("purge_cloud_data", true)
        var purgedBytes = 0L
        var clearedMsgs = 0L
        var clearedBundles = 0L

        val acct = db.loadAccount()
        val configStore = RelayConfigStore(appCtx)
        val existingConnCfg = configStore.loadConnectionConfig()
        val prevTopo = loadDomainTopology(db)
        val domainId = resolveDomainId(db, existingConnCfg)
        if (acct != null && domainId.isNotEmpty() && wire != null && wire.isConnected()) {
            val targetNodeId = wire.pickConnectedNodeId()
            if (!targetNodeId.isNullOrBlank()) {
                try {
                    val deviceSeed = db.unwrapDeviceSeed(acct)
                    val signedParams = LogicalArrayCodec.signDomainControl(
                        signerSeed32 = deviceSeed,
                        domainId = domainId,
                        targetNodeId = targetNodeId,
                        action = "leave_tenant",
                        timestampMs = System.currentTimeMillis(),
                        params = JSONObject().put("purge_cloud_data", purgeCloudData),
                    )
                    val (_, res) = wire.sendDomainControl(
                        action = "leave_tenant",
                        params = signedParams,
                        preferredNodeId = targetNodeId,
                        timeoutMs = 15_000L,
                    )
                    purgedBytes = res.optLong("purged_bytes", 0L)
                    clearedMsgs = res.optLong("cleared_msgs", 0L)
                    clearedBundles = res.optLong("cleared_bundles", 0L)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "LogicalArray", "Cloud leave_tenant best-effort warning: ${t.message}")
                }
            }
        }

        // Always keep 100% of local chat history in SQLite; clear domain membership & operator certs
        synchronized(stateLock) {
            db.deleteMetaValue(META_TENANT_GRANT_CERT)
            db.deleteMetaValue(META_DOMAIN_OPERATOR_CERT)
            clearPendingPassUriLocked(db)
            db.deleteMetaValue(META_DOMAIN_TOPOLOGY)
            db.deleteMetaValue(META_QUOTA_USAGE)
            db.deleteMetaValue(META_DOMAIN_ID)
            db.deleteMetaValue(META_DOMAIN_ROOT_PK)
            db.putMetaValue(META_ADMIN_ROLE, "none")
            db.putMetaValue(META_ADMIN_PERMS, "[]")
        }

        val prevDomainNodeIds = prevTopo?.let {
            LogicalArrayCodec.extractActiveRelaysFromTopology(it).map { r -> r.nodeId }
        }.orEmpty()
        if (existingConnCfg.clusterSecret.isBlank()) {
            db.deleteRelays(null)
        } else if (prevDomainNodeIds.isNotEmpty()) {
            db.deleteRelays(prevDomainNodeIds)
        }

        if (existingConnCfg.protocolVersion == 3 ||
            (domainId.isNotEmpty() && existingConnCfg.domainId == domainId)
        ) {
            val cleanedEndpoints = if (existingConnCfg.clusterSecret.isBlank()) {
                existingConnCfg.endpoints.filterNot { it.mode == "cloud_rpc" }
            } else {
                existingConnCfg.endpoints
            }
            val cleanedCfg = existingConnCfg.copy(
                endpoints = cleanedEndpoints,
                protocolVersion = 0,
                domainId = "",
                tenantUid = "",
                bridgePeerId = "",
                manifestEpoch = 0L,
                manifestSignatureHmac = "",
            )
            configStore.saveConnectionConfig(cleanedCfg.toJsonString())
            RelayPushService.notifyConnectionConfigChangedFromNative(
                context = appCtx,
                source = "array_leave",
                reloadService = true,
            )
        }

        SocialManager.onLogicalArrayLeft(appCtx, domainId)

        SocialManager.emitLogicalArrayEventToUi(
            "array_status_updated",
            buildLocalArrayStatusJson(appCtx, db, wire),
        )
        return JSONObject()
            .put("ok", true)
            .put("local_history_preserved", true)
            .put("purged_bytes", purgedBytes)
            .put("cleared_msgs", clearedMsgs)
            .put("cleared_bundles", clearedBundles)
    }

    // ---- Mobile Direct `:443` `0x60` Domain Operator Operations (`/api/v1/admin/domain/*`) ----

    private fun requireValidOperatorContext(
        db: SocialDatabase,
        requiredPerm: String? = null,
    ): Triple<SocialAccountRow, AdminDelegationCert, ByteArray> {
        val acct = db.loadAccount()
            ?: throw LogicalArrayError("ADMIN_SIGNATURE_REQUIRED", "尚未初始化本机身份，无法执行逻辑阵列运维")
        val opCert = loadDomainOperatorCert(db, acct.deviceEd25519Pk)
            ?: throw LogicalArrayError(
                "ADMIN_SIGNATURE_REQUIRED",
                "本机尚未获得有效的手机运维授权，请在主力电脑授权后再试",
            )
        val nowSec = System.currentTimeMillis() / 1000L
        val topo = loadDomainTopology(db)
        val expectedRootPk = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
            ?.takeIf { it.length == 64 }
            ?: opCert.delegatorRootPk
        val ver = LogicalArrayCodec.verifyDelegationCert(
            cert = opCert,
            expectedDomainRootPkHex = expectedRootPk,
            nowSec = nowSec,
            requiredPerm = requiredPerm,
        )
        if (!ver.ok) {
            val (code, friendlyMsg) = when (ver.reason) {
                "DELEGATION_PERMISSION_DENIED" -> "DELEGATION_PERMISSION_DENIED" to "当前手机运维授权未包含此项操作权限"
                "EXPIRED_OR_FUTURE" -> "DELEGATION_REVOKED" to "手机运维授权已过期或尚未生效，请在主力电脑重新授权"
                else -> "ADMIN_SIGNATURE_REQUIRED" to "手机运维授权校验未通过，请在主力电脑重新授权"
            }
            throw LogicalArrayError(code, friendlyMsg)
        }
        val deviceSeed = db.unwrapDeviceSeed(acct)
        return Triple(acct, opCert, deviceSeed)
    }

    private fun requireConnectedWireAndNode(wire: SocialWireClient?): Pair<SocialWireClient, String> {
        val w = wire ?: throw LogicalArrayError("CLOUD_NOT_CONNECTED", "云通道未初始化")
        val nodeId = w.pickConnectedNodeId()
            ?: throw LogicalArrayError("CLOUD_NOT_CONNECTED", "尚未连接到逻辑阵列云节点，请稍后重试")
        return w to nodeId
    }

    private fun handleAdminOverview(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
    ): JSONObject {
        val (_, opCert, _) = requireValidOperatorContext(db)
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val (_, remote) = w.sendDomainControl(
            action = "get_domain_overview",
            params = JSONObject().put("delegation_cert", opCert.toJson()),
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        remote.optJSONObject("domain_topology")?.let { acceptDomainTopology(db, it, w, appCtx) }
        val topo = loadDomainTopology(db)
        return projectAdminOverview(remote, topo, opCert, buildNodesHealthArray(topo, w))
    }

    private fun handleAdminIssuePass(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        params: JSONObject,
    ): JSONObject {
        val (_, opCert, deviceSeed) = requireValidOperatorContext(db, requiredPerm = "issue_pass")
        val topo = loadDomainTopology(db)
        val relays = topo?.let { LogicalArrayCodec.extractActiveRelaysFromTopology(it) }
            ?.takeIf { it.isNotEmpty() }
            ?: db.listRelays()
        if (relays.isEmpty()) {
            throw LogicalArrayError("DOMAIN_NOT_INITIALIZED", "缺少可用逻辑阵列引导节点，无法签发通行证")
        }

        val scope = LogicalArrayCodec.optCleanString(params, "scope").ifBlank { "full_tenant" }
        val allowFullTenant = scope == "full_tenant"
        val allowRemoteRelay = params.optBoolean("allow_remote_relay", false)
        val maxUses = params.optInt("max_uses", 1)
        val boundUid = LogicalArrayCodec.optCleanString(params, "bound_uid").takeIf { it.isNotEmpty() }
        val defaultTtlSec = if (boundUid != null) 7L * 86_400L else 3600L
        val ttlSec = params.optLong("ttl_sec", defaultTtlSec).takeIf { it > 0L } ?: defaultTtlSec
        val label = LogicalArrayCodec.optCleanString(params, "label")
        val domainName = LogicalArrayCodec.optCleanString(params, "domain_name")
            .ifBlank { LogicalArrayCodec.optCleanString(topo, "display_name") }

        val quotaMb = when {
            params.has("quota_mb") && !params.isNull("quota_mb") -> params.optLong("quota_mb", 0L)
            params.has("quota_bytes") && !params.isNull("quota_bytes") -> {
                val qb = params.optLong("quota_bytes", 0L)
                if (qb <= 0L) 0L else (qb / (1024L * 1024L))
            }
            else -> 0L
        }

        val nowSec = System.currentTimeMillis() / 1000L
        val expSec = nowSec + ttlSec
        val encoded = LogicalArrayCodec.encodeArrayAccessPassA1(
            signerSeed32 = deviceSeed,
            operatorCert = opCert,
            issuedAtSec = nowSec,
            expSec = expSec,
            maxUses = maxUses,
            quotaMb = quotaMb,
            allowFullTenant = allowFullTenant,
            allowRemoteRelay = allowRemoteRelay,
            boundUid = boundUid,
            label = label,
            domainName = domainName,
            bootstrapNodes = relays.take(8),
        )

        val defaultQuotaBytes = topo?.optLong("default_tenant_quota_bytes", LogicalArrayCodec.DEFAULT_TENANT_QUOTA_BYTES)
            ?: LogicalArrayCodec.DEFAULT_TENANT_QUOTA_BYTES
        val effectiveQuotaBytes = if (quotaMb > 0L) quotaMb * 1024L * 1024L else defaultQuotaBytes

        val offlineOnly = params.optBoolean("offline_only", false)
        if (!offlineOnly && wire != null && wire.isConnected()) {
            val targetNodeId = wire.pickConnectedNodeId()
            if (!targetNodeId.isNullOrBlank()) {
                val regBody = JSONObject()
                    .put("pass_id", encoded.passId)
                    .put("access_pass_a1", encoded.uri)
                    .put("uri", encoded.uri)
                    .put("label", label)
                    .put("scope", if (allowFullTenant) "full_tenant" else "chat_only")
                    .put("allow_remote_relay", allowRemoteRelay)
                    .put("quota_mb", quotaMb)
                    .put("quota_bytes", effectiveQuotaBytes)
                    .put("max_uses", maxUses)
                    .put("issued_at_sec", nowSec)
                    .put("exp_sec", expSec)
                    .put("bound_uid", boundUid ?: JSONObject.NULL)
                val signedParams = LogicalArrayCodec.signDomainControl(
                    signerSeed32 = deviceSeed,
                    domainId = opCert.domainId,
                    targetNodeId = targetNodeId,
                    action = "register_access_pass",
                    timestampMs = System.currentTimeMillis(),
                    params = regBody,
                    delegationCert = opCert,
                )
                wire.sendDomainControl(
                    action = "register_access_pass",
                    params = signedParams,
                    preferredNodeId = targetNodeId,
                    timeoutMs = 15_000L,
                )
            }
        }

        val passObj = JSONObject()
            .put("pass_id", encoded.passId)
            .put("uri", encoded.uri)
            .put("label", label)
            .put("scope", if (allowFullTenant) "full_tenant" else "chat_only")
            .put("allow_remote_relay", allowRemoteRelay)
            .put("quota_bytes", effectiveQuotaBytes)
            .put("max_uses", maxUses)
            .put("used_count", 0)
            .put("bound_uid", boundUid ?: JSONObject.NULL)
            .put("issued_at_ms", nowSec * 1000L)
            .put("expires_at_ms", expSec * 1000L)
            .put("revoked", false)
            .put("revoked_at_ms", JSONObject.NULL)
            .put("signed_by_operator", true)
        return JSONObject()
            .put("uri", encoded.uri)
            .put("pass", passObj)
    }

    private fun handleAdminListPasses(db: SocialDatabase, wire: SocialWireClient?): JSONObject {
        val (_, opCert, _) = requireValidOperatorContext(db)
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val (_, remote) = w.sendDomainControl(
            action = "list_passes",
            params = JSONObject().put("delegation_cert", opCert.toJson()),
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return remote
    }

    private fun handleAdminRevokePass(
        db: SocialDatabase,
        wire: SocialWireClient?,
        passId: String,
    ): JSONObject {
        if (passId.isBlank()) throw LogicalArrayError("DOMAIN_FIELD_INVALID", "通行证编号不能为空")
        val (_, opCert, deviceSeed) = requireValidOperatorContext(db, requiredPerm = "revoke_pass")
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val signedParams = LogicalArrayCodec.signDomainControl(
            signerSeed32 = deviceSeed,
            domainId = opCert.domainId,
            targetNodeId = nodeId,
            action = "revoke_access_pass",
            timestampMs = System.currentTimeMillis(),
            params = JSONObject().put("pass_id", passId),
            delegationCert = opCert,
        )
        val (_, remote) = w.sendDomainControl(
            action = "revoke_access_pass",
            params = signedParams,
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return remote
    }

    private fun handleAdminListTenants(db: SocialDatabase, wire: SocialWireClient?): JSONObject {
        val (_, opCert, _) = requireValidOperatorContext(db)
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val (_, remote) = w.sendDomainControl(
            action = "list_tenants",
            params = JSONObject().put("delegation_cert", opCert.toJson()),
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return projectAdminTenants(remote)
    }

    private fun handleAdminUpdateTenant(
        db: SocialDatabase,
        wire: SocialWireClient?,
        uid: String,
        params: JSONObject,
    ): JSONObject {
        if (uid.isBlank()) throw LogicalArrayError("DOMAIN_FIELD_INVALID", "成员标识不能为空")
        val (_, opCert, deviceSeed) = requireValidOperatorContext(db, requiredPerm = "set_quota")
        val (w, nodeId) = requireConnectedWireAndNode(wire)

        val patch = JSONObject().put("target_uid", uid)
        val scope = LogicalArrayCodec.optCleanString(params, "scope")
        if (scope == "full_tenant" || scope == "chat_only") {
            patch.put("scope", scope)
        }
        if (params.has("allow_remote_relay") && !params.isNull("allow_remote_relay")) {
            patch.put("allow_remote_relay", params.optBoolean("allow_remote_relay", false))
        }
        val quotaBytes = when {
            params.has("quota_bytes") && !params.isNull("quota_bytes") -> params.optLong("quota_bytes", -1L)
            params.has("quota_mb") && !params.isNull("quota_mb") -> params.optLong("quota_mb", -1L) * 1024L * 1024L
            else -> -1L
        }
        if (quotaBytes >= 0L) {
            if (quotaBytes !in MIN_TENANT_QUOTA_BYTES..MAX_TENANT_QUOTA_BYTES) {
                throw LogicalArrayError("DOMAIN_FIELD_INVALID", "成员配额必须在 32 MiB 至 8192 MiB 之间")
            }
            patch.put("quota_bytes", quotaBytes)
        }

        val signedParams = LogicalArrayCodec.signDomainControl(
            signerSeed32 = deviceSeed,
            domainId = opCert.domainId,
            targetNodeId = nodeId,
            action = "update_tenant_policy",
            timestampMs = System.currentTimeMillis(),
            params = patch,
            delegationCert = opCert,
        )
        val (_, remote) = w.sendDomainControl(
            action = "update_tenant_policy",
            params = signedParams,
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return remote
    }

    private fun handleAdminKickTenant(
        db: SocialDatabase,
        wire: SocialWireClient?,
        uid: String,
        params: JSONObject,
    ): JSONObject {
        if (uid.isBlank()) throw LogicalArrayError("DOMAIN_FIELD_INVALID", "成员标识不能为空")
        val (_, opCert, deviceSeed) = requireValidOperatorContext(db, requiredPerm = "kick_tenant")
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val purgeCloudData = params.optBoolean("purge_cloud_data", true)
        val nowMs = System.currentTimeMillis()
        val rejoinEpoch = params.optLong("rejoin_epoch", 1L).coerceAtLeast(1L)

        val kickNotice = LogicalArrayCodec.signTenantKickNotice(
            signerSeed32 = deviceSeed,
            noticeWithoutSig = JSONObject()
                .put("domain_id", opCert.domainId)
                .put("target_uid", uid)
                .put("rejoin_epoch", rejoinEpoch)
                .put("kicked_at_ms", nowMs)
                .put("purge_cloud_data", purgeCloudData)
                .put("delegation_cert", opCert.toJson()),
        )

        val kickBody = JSONObject()
            .put("target_uid", uid)
            .put("purge_cloud_data", purgeCloudData)
            .put("kick_notice", kickNotice)
        val signedParams = LogicalArrayCodec.signDomainControl(
            signerSeed32 = deviceSeed,
            domainId = opCert.domainId,
            targetNodeId = nodeId,
            action = "kick_tenant",
            timestampMs = nowMs,
            params = kickBody,
            delegationCert = opCert,
        )
        val (_, remote) = w.sendDomainControl(
            action = "kick_tenant",
            params = signedParams,
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return remote
    }

    private fun handleAdminListDelegations(db: SocialDatabase, wire: SocialWireClient?): JSONObject {
        val (_, opCert, _) = requireValidOperatorContext(db)
        val (w, nodeId) = requireConnectedWireAndNode(wire)
        val (_, remote) = w.sendDomainControl(
            action = "list_delegations",
            params = JSONObject().put("delegation_cert", opCert.toJson()),
            preferredNodeId = nodeId,
            timeoutMs = 15_000L,
        )
        return remote
    }

    // ---- View Builders & Internal Helpers ----

    fun buildLocalArrayStatusJson(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
    ): JSONObject {
        val acct = db.loadAccount()
        val topo = loadDomainTopology(db)
        val grant = loadTenantGrantCert(db)
        val opCert = loadDomainOperatorCert(db, acct?.deviceEd25519Pk)
        val quota = loadCachedQuota(db)
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val domainId = resolveDomainId(db, connCfg)
        val rootPk = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
            ?.takeIf { it.length == 64 }
            ?: grant?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }?.takeIf { it.length == 64 }
            ?: opCert?.delegatorRootPk?.takeIf { it.length == 64 }
            ?: db.getMetaValue(META_DOMAIN_ROOT_PK)?.takeIf { it.length == 64 }
            ?: ""

        val safetyCode = if (rootPk.length == 64) LogicalArrayCodec.deriveDomainSafetyCodeHex(rootPk) else ""
        val displayName = LogicalArrayCodec.optCleanString(topo, "display_name")
            .ifBlank { if (domainId.isNotEmpty()) "逻辑阵列 ${domainId.removePrefix("dom_").take(6)}" else "未接入逻辑阵列" }

        // Never fall back to cached META_ADMIN_ROLE/META_ADMIN_PERMS when no valid operator cert exists
        val adminRole = if (opCert != null) "domain_operator" else "none"
        val adminPerms = if (opCert != null) {
            JSONArray().apply { opCert.permissions.forEach { put(it) } }
        } else {
            JSONArray()
        }
        val scope = grant?.let { LogicalArrayCodec.optCleanString(it, "scope") }
            ?.takeIf { it == "full_tenant" || it == "chat_only" }
            ?: if (connCfg.clusterSecret.isNotBlank() || opCert != null) "full_tenant" else "chat_only"
        val allowRemoteRelay = grant?.optBoolean("allow_remote_relay", false)
            ?: (connCfg.clusterSecret.isNotBlank() || opCert != null)
        val quotaBytes = quota?.optLong("quota_bytes", 0L)?.takeIf { it > 0L }
            ?: grant?.optLong("quota_bytes", 0L)?.takeIf { it > 0L }
            ?: topo?.optLong("default_tenant_quota_bytes", 0L) ?: 0L
        val msgBytes = quota?.optLong("msg_bytes", 0L) ?: 0L
        val bundleBytes = quota?.optLong("bundle_bytes", 0L) ?: 0L
        val usedBytes = quota?.optLong("total_bytes", msgBytes + bundleBytes) ?: (msgBytes + bundleBytes)
        val grantExpMs = grant?.optLong("exp_ms", 0L)?.takeIf { it > 0L }
        val joined = domainId.isNotEmpty() && (grant != null || opCert != null || topo != null || loadPendingPassUri(db) != null)

        val out = JSONObject()
            .put("initialized", domainId.isNotEmpty())
            .put("joined", joined)
            .put("domain_id", domainId)
            .put("display_name", displayName)
            .put("domain_safety_code", safetyCode)
            .put("scope", scope)
            .put("allow_remote_relay", allowRemoteRelay)
            .put("quota_bytes", quotaBytes)
            .put("used_bytes", usedBytes)
            .put("msg_bytes", msgBytes)
            .put("bundle_bytes", bundleBytes)
            .put("admin_role", adminRole)
            .put("admin_permissions", adminPerms)
            .put("grant_expires_at_ms", grantExpMs ?: JSONObject.NULL)
            .put("nodes", buildNodesHealthArray(topo, wire))
        if (topo != null) {
            out.put("domain_epoch", topo.optLong("epoch", 0L))
            out.put("routing_policy", LogicalArrayCodec.optCleanString(topo, "default_routing_policy").ifBlank { "home_first_failover" })
        }
        return out
    }

    private fun buildArraySummaryJson(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient?,
        fallbackPass: DecodedArrayAccessPassA1? = null,
    ): JSONObject {
        val status = buildLocalArrayStatusJson(appCtx, db, wire)
        val domainId = LogicalArrayCodec.optCleanString(status, "domain_id")
            .ifBlank { fallbackPass?.domainId.orEmpty() }
        val displayName = LogicalArrayCodec.optCleanString(status, "display_name")
            .ifBlank { fallbackPass?.domainName.orEmpty() }
            .ifBlank { if (domainId.isNotEmpty()) "逻辑阵列 ${domainId.removePrefix("dom_").take(6)}" else "" }
        val safetyCode = LogicalArrayCodec.optCleanString(status, "domain_safety_code")
            .ifBlank { fallbackPass?.domainSafetyCode.orEmpty() }
        val connectedCount = wire?.connectedNodeIds()?.size ?: 0
        return JSONObject()
            .put("domain_id", domainId)
            .put("display_name", displayName)
            .put("domain_safety_code", safetyCode)
            .put("admin_role", LogicalArrayCodec.optCleanString(status, "admin_role").ifBlank { "none" })
            .put("admin_permissions", status.optJSONArray("admin_permissions") ?: JSONArray())
            .put("scope", LogicalArrayCodec.optCleanString(status, "scope").ifBlank { fallbackPass?.scope ?: "chat_only" })
            .put("allow_remote_relay", status.optBoolean("allow_remote_relay", fallbackPass?.allowRemoteRelay ?: false))
            .put("connected_nodes_count", connectedCount)
    }

    private fun buildNodesHealthArray(topo: JSONObject?, wire: SocialWireClient?): JSONArray {
        val liveByNodeId = HashMap<String, Pair<Boolean, Long>>()
        wire?.connectedNodeSnapshots()?.forEach { (id, conn, rtt) ->
            liveByNodeId[id] = conn to rtt
        }
        val out = JSONArray()
        val seen = HashSet<String>()
        topo?.optJSONArray("nodes")?.let { nodes ->
            for (i in 0 until nodes.length()) {
                val n = nodes.optJSONObject(i) ?: continue
                val id = LogicalArrayCodec.optCleanString(n, "node_id")
                val state = LogicalArrayCodec.optCleanString(n, "state").ifBlank { "ACTIVE" }.uppercase(Locale.ROOT)
                if (state == "RETIRED" || state == "IDLE") continue
                if (id.isEmpty() || !seen.add(id)) continue
                val live = liveByNodeId[id]
                val eps = n.optJSONArray("endpoints")
                out.put(
                    JSONObject()
                        .put("node_id", id)
                        .put("state", state)
                        .put("connected", live?.first ?: false)
                        .put("rtt_ms", if (live?.first == true) live.second else JSONObject.NULL)
                        .put("priority", n.optInt("priority", 100))
                        .put("endpoints_count", eps?.length() ?: 0)
                )
            }
        }
        for ((id, live) in liveByNodeId) {
            if (!seen.add(id)) continue
            out.put(
                JSONObject()
                    .put("node_id", id)
                    .put("state", "ACTIVE")
                    .put("connected", live.first)
                    .put("rtt_ms", if (live.first) live.second else JSONObject.NULL)
            )
        }
        return out
    }

    private fun resolveDomainId(db: SocialDatabase, connCfg: ConnectionConfig): String {
        val topo = loadDomainTopology(db)
        return topo?.let { LogicalArrayCodec.optCleanString(it, "domain_id") }?.takeIf { it.isNotEmpty() }
            ?: loadTenantGrantCert(db)?.let { LogicalArrayCodec.optCleanString(it, "domain_id") }?.takeIf { it.isNotEmpty() }
            ?: loadDomainOperatorCert(db)?.domainId?.takeIf { it.isNotEmpty() }
            ?: connCfg.domainId.trim().takeIf { it.isNotEmpty() }
            ?: db.getMetaValue(META_DOMAIN_ID).orEmpty()
    }

    internal fun shouldRevokeStoredDelegation(
        rawStoredDelegationId: String?,
        incomingTopology: JSONObject,
    ): Boolean {
        val id = rawStoredDelegationId?.trim().orEmpty()
        if (id.isEmpty()) return false
        return isStringInJsonArray(incomingTopology.optJSONArray("revoked_delegations"), id)
    }

    internal fun checkLocalPassRevocationAndKick(
        decoded: DecodedArrayAccessPassA1,
        topo: JSONObject?,
        localKickedAtMs: Long,
    ): Pair<String, String>? {
        if (topo != null && LogicalArrayCodec.optCleanString(topo, "domain_id") == decoded.domainId) {
            if (isStringInJsonArray(topo.optJSONArray("revoked_passes"), decoded.passId)) {
                return "PASS_REVOKED" to "该逻辑阵列通行证已被吊销"
            }
            val opDelegId = decoded.operatorCert?.delegationId.orEmpty()
            if (opDelegId.isNotEmpty() && isStringInJsonArray(topo.optJSONArray("revoked_delegations"), opDelegId)) {
                return "DELEGATION_REVOKED" to "签发该通行证的管理员授权已被撤销"
            }
        }
        if (localKickedAtMs > 0L && decoded.issuedAtSec * 1000L <= localKickedAtMs) {
            return "TENANT_PASS_PREDATES_KICK" to "该通行证签发时间早于移出记录，已失效，请联系管理员获取新通行证"
        }
        return null
    }

    internal fun projectAdminOverview(
        remote: JSONObject,
        topo: JSONObject?,
        opCert: AdminDelegationCert,
        fallbackNodes: JSONArray,
    ): JSONObject {
        val stats = remote.optJSONObject("stats")
        val domainId = LogicalArrayCodec.optCleanString(remote, "domain_id")
            .ifBlank { LogicalArrayCodec.optCleanString(topo, "domain_id") }
            .ifBlank { opCert.domainId }
        val rootPk = topo?.let { LogicalArrayCodec.optCleanString(it, "domain_root_pk") }
            ?.takeIf { it.length == 64 }
            ?: opCert.delegatorRootPk
        val guestPoolQuota = when {
            stats != null && stats.has("guest_pool_quota_bytes") && !stats.isNull("guest_pool_quota_bytes") ->
                stats.optLong("guest_pool_quota_bytes", DEFAULT_GUEST_POOL_QUOTA_BYTES)
            remote.has("guest_pool_quota_bytes") && !remote.isNull("guest_pool_quota_bytes") ->
                remote.optLong("guest_pool_quota_bytes", DEFAULT_GUEST_POOL_QUOTA_BYTES)
            else ->
                topo?.optLong("guest_pool_quota_bytes", DEFAULT_GUEST_POOL_QUOTA_BYTES) ?: DEFAULT_GUEST_POOL_QUOTA_BYTES
        }
        val guestPoolUsed = when {
            stats != null && stats.has("guest_pool_used_bytes") && !stats.isNull("guest_pool_used_bytes") ->
                stats.optLong("guest_pool_used_bytes", 0L)
            else -> remote.optLong("guest_pool_used_bytes", 0L)
        }
        val activeTenantsCount = when {
            stats != null && stats.has("tenants") && !stats.isNull("tenants") -> stats.optInt("tenants", 0)
            remote.has("active_tenants_count") && !remote.isNull("active_tenants_count") -> remote.optInt("active_tenants_count", 0)
            else -> 0
        }
        val activePassesCount = when {
            stats != null && stats.has("passes") && !stats.isNull("passes") -> stats.optInt("passes", 0)
            remote.has("active_passes_count") && !remote.isNull("active_passes_count") -> remote.optInt("active_passes_count", 0)
            else -> 0
        }
        val activeDelegationsCount = when {
            remote.has("active_delegations_count") && !remote.isNull("active_delegations_count") ->
                remote.optInt("active_delegations_count", 1)
            stats != null && stats.has("delegations") && !stats.isNull("delegations") ->
                stats.optInt("delegations", 1)
            else -> 1
        }
        return JSONObject()
            .put("initialized", true)
            .put("domain_id", domainId)
            .put(
                "display_name",
                LogicalArrayCodec.optCleanString(remote, "display_name")
                    .ifBlank { LogicalArrayCodec.optCleanString(topo, "display_name") }
                    .ifBlank { "我的逻辑阵列" }
            )
            .put(
                "domain_safety_code",
                LogicalArrayCodec.optCleanString(remote, "domain_safety_code")
                    .ifBlank { LogicalArrayCodec.deriveDomainSafetyCodeHex(rootPk) }
            )
            .put("domain_epoch", remote.optLong("domain_epoch", remote.optLong("epoch", topo?.optLong("epoch", 0L) ?: 0L)))
            .put("admin_role", "domain_operator")
            .put("admin_permissions", JSONArray().apply { opCert.permissions.forEach { put(it) } })
            .put(
                "default_routing_policy",
                LogicalArrayCodec.optCleanString(remote, "default_routing_policy")
                    .ifBlank { LogicalArrayCodec.optCleanString(topo, "default_routing_policy") }
                    .ifBlank { "home_first_failover" }
            )
            .put(
                "default_tenant_quota_bytes",
                remote.optLong(
                    "default_tenant_quota_bytes",
                    topo?.optLong("default_tenant_quota_bytes", LogicalArrayCodec.DEFAULT_TENANT_QUOTA_BYTES)
                        ?: LogicalArrayCodec.DEFAULT_TENANT_QUOTA_BYTES,
                )
            )
            .put("guest_pool_quota_bytes", guestPoolQuota)
            .put("guest_pool_used_bytes", guestPoolUsed)
            .put("active_tenants_count", activeTenantsCount)
            .put("active_passes_count", activePassesCount)
            .put("active_delegations_count", activeDelegationsCount)
            .put("nodes", remote.optJSONArray("nodes") ?: fallbackNodes)
            .put("expires_at_ms", remote.optLong("expires_at_ms", topo?.optLong("expires_at_ms", 0L) ?: 0L))
    }

    internal fun projectAdminTenants(remote: JSONObject): JSONObject {
        val rawArr = remote.optJSONArray("tenants") ?: JSONArray()
        val projected = JSONArray()
        for (i in 0 until rawArr.length()) {
            val entry = rawArr.optJSONObject(i) ?: continue
            val tObj = entry.optJSONObject("tenant") ?: entry
            val qObj = entry.optJSONObject("quota_usage") ?: tObj.optJSONObject("quota_usage")
            val uid = LogicalArrayCodec.optCleanString(tObj, "uid")
            if (uid.isEmpty()) continue
            val scope = LogicalArrayCodec.optCleanString(tObj, "scope").ifBlank { "chat_only" }
            val allowRemoteRelay = tObj.optBoolean("allow_remote_relay", false)
            val quotaBytes = qObj?.optLong("quota_bytes", 0L)?.takeIf { it > 0L }
                ?: tObj.optLong("quota_bytes", 0L)
            val msgBytes = qObj?.optLong("msg_bytes", tObj.optLong("msg_bytes", 0L)) ?: tObj.optLong("msg_bytes", 0L)
            val bundleBytes = qObj?.optLong("bundle_bytes", tObj.optLong("bundle_bytes", 0L)) ?: tObj.optLong("bundle_bytes", 0L)
            val usedBytes = when {
                qObj != null && qObj.has("total_bytes") && !qObj.isNull("total_bytes") -> qObj.optLong("total_bytes", msgBytes + bundleBytes)
                qObj != null && qObj.has("used_bytes") && !qObj.isNull("used_bytes") -> qObj.optLong("used_bytes", msgBytes + bundleBytes)
                tObj.has("used_bytes") && !tObj.isNull("used_bytes") -> tObj.optLong("used_bytes", msgBytes + bundleBytes)
                entry.has("used_bytes") && !entry.isNull("used_bytes") -> entry.optLong("used_bytes", msgBytes + bundleBytes)
                else -> msgBytes + bundleBytes
            }
            val onlineDevices = when {
                entry.has("online_devices") && !entry.isNull("online_devices") -> entry.optInt("online_devices", 0)
                tObj.has("online_devices") && !tObj.isNull("online_devices") -> tObj.optInt("online_devices", 0)
                else -> 0
            }
            val rejoinEpoch = tObj.optLong("rejoin_epoch", entry.optLong("rejoin_epoch", 1L))
            val status = LogicalArrayCodec.optCleanString(tObj, "status")
                .ifBlank { LogicalArrayCodec.optCleanString(entry, "status") }
                .ifBlank { "active" }
            val joinedAtMs = tObj.optLong("joined_at_ms", entry.optLong("joined_at_ms", 0L))
            val updatedAtMs = tObj.optLong("updated_at_ms", entry.optLong("updated_at_ms", joinedAtMs))
            val flat = JSONObject()
                .put("uid", uid)
                .put("scope", scope)
                .put("allow_remote_relay", allowRemoteRelay)
                .put("quota_bytes", quotaBytes)
                .put("used_bytes", usedBytes)
                .put("msg_bytes", msgBytes)
                .put("bundle_bytes", bundleBytes)
                .put("online_devices", onlineDevices)
                .put("rejoin_epoch", rejoinEpoch)
                .put("status", status)
                .put("joined_at_ms", joinedAtMs)
                .put("updated_at_ms", updatedAtMs)
            val passId = LogicalArrayCodec.optCleanString(tObj, "pass_id").ifBlank { LogicalArrayCodec.optCleanString(entry, "pass_id") }
            if (passId.isNotEmpty()) flat.put("pass_id", passId)
            val displayName = LogicalArrayCodec.optCleanString(tObj, "display_name").ifBlank { LogicalArrayCodec.optCleanString(entry, "display_name") }
            if (displayName.isNotEmpty()) flat.put("display_name", displayName)
            val alias = LogicalArrayCodec.optCleanString(tObj, "alias").ifBlank { LogicalArrayCodec.optCleanString(entry, "alias") }
            if (alias.isNotEmpty()) flat.put("alias", alias)
            projected.put(flat)
        }
        return JSONObject().put("tenants", projected)
    }

    private fun extractStringSet(arr: JSONArray?): Set<String> {
        if (arr == null || arr.length() == 0) return emptySet()
        val out = LinkedHashSet<String>()
        for (i in 0 until arr.length()) {
            if (arr.isNull(i)) continue
            val v = arr.optString(i, "").trim()
            if (v.isNotEmpty()) out.add(v)
        }
        return out
    }

    private fun parseQueryMap(rawQuery: String): Map<String, String> {
        if (rawQuery.isBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isBlank()) continue
            val eqIdx = pair.indexOf('=')
            val k = if (eqIdx >= 0) decodePathSeg(pair.substring(0, eqIdx)) else decodePathSeg(pair)
            val v = if (eqIdx >= 0) decodePathSeg(pair.substring(eqIdx + 1)) else ""
            if (k.isNotEmpty()) out[k] = v
        }
        return out
    }

    private fun isStringInJsonArray(arr: JSONArray?, target: String): Boolean {
        if (arr == null || target.isBlank()) return false
        for (i in 0 until arr.length()) {
            val v = if (arr.isNull(i)) "" else arr.optString(i, "").trim()
            if (v == target) return true
        }
        return false
    }

    private fun parseBodyObject(bodyJson: String?): JSONObject {
        val trimmed = bodyJson?.trim().orEmpty()
        if (trimmed.isEmpty()) return JSONObject()
        return try {
            LogicalArrayCodec.parseStrictJsonObject(trimmed, LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 2)
        } catch (e: Throwable) {
            throw LogicalArrayError("INVALID_BODY", "请求 JSON 格式无效", e)
        }
    }

    private fun decodePathSeg(raw: String): String = try {
        URLDecoder.decode(raw, "UTF-8").trim()
    } catch (_: Throwable) {
        raw.trim()
    }

    private fun extractRemoteErrorCode(t: Throwable): Pair<String, String> {
        val rawMsg = t.message?.trim().orEmpty()
        val match = Regex("^\\[([A-Z0-9_]+)]\\s*(.*)$").matchEntire(rawMsg)
        return if (match != null) {
            match.groupValues[1] to match.groupValues[2].ifBlank { match.groupValues[1] }
        } else {
            "INTERNAL_ERROR" to rawMsg.ifBlank { t.javaClass.simpleName }
        }
    }
}
