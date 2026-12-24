package io.github.jurybu.catlink.social

import android.content.Context
import android.os.Build
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkRelayCrypto
import io.github.jurybu.catlink.ConnectionConfig
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayPushService
import io.github.jurybu.catlink.RpcHttpResponse
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.URI
import java.util.Base64
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Process-wide facade for CatLink v0.7.0 Android native social engine.
 *
 * Bridges JS (`CatLinkAndroid.socialInvoke`), local SQLite (`SocialDatabase`),
 * multi-cloud CRLY\x02 wire connections (`SocialWireClient`), decrypted media asset serving
 * (`/social-media/`), and `RelayPushService` notifications/events.
 */
object SocialManager {

    const val SOCIAL_MEDIA_PATH_PREFIX = "/social-media/"
    const val SOCIAL_MEDIA_ORIGIN_URL = "https://appassets.androidplatform.net/social-media/"
    private const val SOCIAL_MEDIA_DIR_NAME = "social-media"
    private const val MAX_AVATAR_BYTES = 24 * 1024
    private const val MAX_STICKER_B64_CHARS = 48 * 1024
    private const val MAX_FUTURE_ENVELOPE_SKEW_MS = 300_000L
    private const val MAX_FUTURE_READ_RECEIPT_SKEW_MS = 60_000L
    private val SAFE_BUNDLE_ID_RE = Regex("^[A-Za-z0-9_.-]{4,96}$")
    private val SAFE_INLINE_MEDIA_MIMES: Set<String> = setOf(
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/avif",
        "video/mp4",
        "video/webm",
        "application/pdf",
        "text/plain",
    )
    private val SAFE_AUDIO_MIME_RE = Regex("^audio/[a-z0-9.+\\-]{1,64}$")
    private val SAFE_IMAGE_DATA_URL_PREFIX_RE = Regex(
        "^data:image/(?:webp|png|jpe?g|gif|avif);base64,",
        RegexOption.IGNORE_CASE,
    )
    private val DANGEROUS_MEDIA_SNIFF_RE = Regex(
        "<(?:svg|html|script|!doctype|\\?xml)\\b",
        RegexOption.IGNORE_CASE,
    )

    private val initLock = Any()

    @Volatile
    private var appContextRef: Context? = null

    @Volatile
    private var dbRef: SocialDatabase? = null

    @Volatile
    private var wireRef: SocialWireClient? = null

    @Volatile
    private var cachedDeviceId: String = ""

    @Volatile
    private var cachedUid: String = ""

    @Volatile
    private var cachedHasConfiguredAccount: Boolean = false

    @Volatile
    private var cachedQuotaJson: JSONObject? = null

    private val bgExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "catlink-social-bg").apply { isDaemon = true }
    }

    private val lifecycleExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-social-lifecycle").apply { isDaemon = true }
    }

    /** Dedicated single-thread executor serializing all inbound topology updates to prevent epoch races. */
    private val topologyExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-topology-sync").apply { isDaemon = true }
    }

    fun currentDeviceId(): String = cachedDeviceId

    fun currentUid(): String = cachedUid

    fun hasCachedSocialAccount(): Boolean = cachedHasConfiguredAccount

    fun isConnected(): Boolean = wireRef?.isConnected() == true

    fun isRunning(): Boolean = wireRef?.isRunning() == true

    fun connectedNodeIds(): List<String> = wireRef?.connectedNodeIds().orEmpty()

    fun ensureInitialized(context: Context): SocialDatabase {
        val existing = dbRef
        if (existing != null) return existing
        synchronized(initLock) {
            dbRef?.let { return it }
            val appCtx = context.applicationContext
            appContextRef = appCtx
            val mediaDir = File(appCtx.filesDir, SOCIAL_MEDIA_DIR_NAME)
            if (!mediaDir.exists()) mediaDir.mkdirs()

            val db = SocialDatabase(appCtx)
            dbRef = db
            db.loadAccount()?.let { acct ->
                cachedDeviceId = acct.deviceId
                cachedUid = acct.uid
                val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
                val relays = resolveEffectiveRelays(db, connCfg)
                cachedHasConfiguredAccount = acct.uid.isNotBlank() && relays.isNotEmpty()
            }

            val wire = SocialWireClient(
                credentialsProvider = { buildAuthCredentials(appCtx, db) },
                listener = createWireListener(appCtx, db),
            )
            wireRef = wire
            return db
        }
    }

    fun ensureInitializedAsync(context: Context) {
        val appCtx = context.applicationContext
        lifecycleExecutor.execute {
            try {
                ensureInitialized(appCtx)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Async ensureInitialized failed: ${t.javaClass.simpleName}: ${t.message}")
            }
        }
    }

    fun onCloudManifestEndpointsUpdatedAsync(context: Context, activeRelays: List<SocialRelayEndpoint>) {
        if (activeRelays.isEmpty()) return
        val appCtx = context.applicationContext
        topologyExecutor.execute {
            try {
                val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
                if (connCfg.clusterSecret.isBlank()) return@execute
                val db = ensureInitialized(appCtx)
                val valid = activeRelays.filter {
                    SocialCrypto.isHexExact(it.certSha256, 32) &&
                        it.nodeId.isNotBlank() &&
                        it.host.isNotBlank() &&
                        it.port in 1..65535
                }
                if (valid.isNotEmpty()) {
                    db.upsertRelays(valid, replaceActiveSet = true, source = "home")
                    wireRef?.updateRelays(valid)
                }
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "onCloudManifestEndpointsUpdatedAsync error: ${t.message}")
            }
        }
    }

    fun onDomainTopologyFrom5gAsync(context: Context, topology: JSONObject) {
        val appCtx = context.applicationContext
        topologyExecutor.execute {
            try {
                val db = ensureInitialized(appCtx)
                LogicalArrayManager.onDomainTopologyUpdated(appCtx, db, wireRef, topology)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "onDomainTopologyFrom5gAsync error: ${t.message}")
            }
        }
    }

    fun onPublicTopologyFrom5gAsync(context: Context, pubTopo: JSONObject) {
        val appCtx = context.applicationContext
        topologyExecutor.execute {
            try {
                val db = ensureInitialized(appCtx)
                val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
                // In logical-array v3 mode, root-signed DomainTopology is authoritative (enforces compromised_node_pks)
                if (connCfg.protocolVersion == 3 ||
                    connCfg.domainId.isNotBlank() ||
                    LogicalArrayManager.loadDomainTopology(db) != null
                ) {
                    return@execute
                }
                val pkHex = if (connCfg.clusterSecret.isNotBlank()) {
                    SocialCrypto.deriveClusterAuthorityKeys(connCfg.clusterSecret).topologyEdPkHex
                } else {
                    db.getPinnedTopologyPkHex().orEmpty().trim().lowercase(Locale.ROOT)
                }
                if (!SocialCrypto.isHexExact(pkHex, 32)) return@execute
                if (!SocialCrypto.verifyPublicTopology(pubTopo, pkHex)) {
                    CatLinkDiagLogger.log("WARN", "SocialMgr", "Rejected 5G public_topology with invalid Ed25519 signature")
                    return@execute
                }
                val epoch = pubTopo.optLong("epoch", 0L)
                val minPubEpoch = db.getMinPublicTopologyEpoch()
                if (epoch <= 0L || epoch < minPubEpoch) {
                    return@execute
                }
                val nodesArr = pubTopo.optJSONArray("nodes") ?: return@execute
                val activeRelays = ArrayList<SocialRelayEndpoint>()
                val drainingIds = LinkedHashSet<String>()
                for (i in 0 until nodesArr.length()) {
                    val n = nodesArr.optJSONObject(i) ?: continue
                    val nodeId = LogicalArrayCodec.optCleanString(n, "node_id")
                    val state = LogicalArrayCodec.optCleanString(n, "state").ifBlank { "ACTIVE" }.uppercase(Locale.ROOT)
                    if (state == "DRAINING") {
                        if (nodeId.isNotEmpty()) drainingIds.add(nodeId)
                        continue
                    }
                    if (state != "ACTIVE") continue
                    val cert = ConnectionConfig.normalizeSha256(LogicalArrayCodec.optCleanString(n, "cert_sha256"))
                    val eps = n.optJSONArray("endpoints") ?: continue
                    if (nodeId.isEmpty() || !SocialCrypto.isHexExact(cert, 32) || eps.length() == 0) continue
                    val ep0 = LogicalArrayCodec.selectPreferredEndpointJson(eps) ?: continue
                    val host = LogicalArrayCodec.optCleanString(ep0, "host")
                    val port = ep0.optInt("port", 443)
                    val sni = LogicalArrayCodec.optCleanString(ep0, "servername")
                        .ifBlank { LogicalArrayCodec.optCleanString(ep0, "sni") }
                        .ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                    if (host.isNotEmpty() && port in 1..65535) {
                        activeRelays.add(SocialRelayEndpoint(nodeId, host, port, cert, sni))
                    }
                }
                if (activeRelays.isEmpty()) return@execute
                // In cluster_secret Owner mode, never let an older public_topology bypass manifestEpoch
                if (connCfg.clusterSecret.isNotBlank() && connCfg.manifestEpoch > 0L && epoch < connCfg.manifestEpoch) {
                    return@execute
                }
                db.updateMinPublicTopologyEpoch(epoch)
                db.upsertRelays(activeRelays, replaceActiveSet = true, source = "home")
                wireRef?.updateRelays(activeRelays)
                RelayPushService.onExternalCloudTopologySynced(
                    context = appCtx,
                    activeRelays = activeRelays,
                    drainingNodeIds = drainingIds,
                    source = "public_topology_5g",
                    manifestEpoch = epoch,
                )
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "onPublicTopologyFrom5gAsync error: ${t.message}")
            }
        }
    }

    fun hasConfiguredSocialAccount(context: Context): Boolean {
        return try {
            val db = ensureInitialized(context)
            val acct = db.loadAccount() ?: run {
                cachedHasConfiguredAccount = false
                return false
            }
            val connCfg = RelayConfigStore(context.applicationContext).loadConnectionConfig()
            val relays = resolveEffectiveRelays(db, connCfg)
            val configured = acct.uid.isNotBlank() && relays.isNotEmpty()
            cachedHasConfiguredAccount = configured
            configured
        } catch (_: Throwable) {
            false
        }
    }

    fun startIfConfigured(context: Context, connCfg: ConnectionConfig? = null): Boolean {
        val db = ensureInitialized(context)
        val wire = wireRef ?: return false
        val cfg = connCfg ?: RelayConfigStore(context.applicationContext).loadConnectionConfig()
        val relays = resolveEffectiveRelays(db, cfg)
        val acct = db.loadAccount() ?: run {
            cachedHasConfiguredAccount = false
            return false
        }
        cachedDeviceId = acct.deviceId
        cachedUid = acct.uid
        if (relays.isEmpty()) {
            cachedHasConfiguredAccount = false
            return false
        }
        cachedHasConfiguredAccount = true
        wire.backgroundPowerSave = !RelayPushService.isAppForeground
        wire.start(relays)
        return true
    }

    fun startIfConfiguredAsync(
        context: Context,
        connCfg: ConnectionConfig? = null,
        onDone: ((Boolean) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        lifecycleExecutor.execute {
            val started = try {
                startIfConfigured(appCtx, connCfg)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Async startIfConfigured failed: ${t.javaClass.simpleName}: ${t.message}")
                false
            }
            try {
                onDone?.invoke(started)
            } catch (_: Throwable) {
            }
        }
    }

    fun onConfigOrNetworkChanged(context: Context, connCfg: ConnectionConfig, reason: String) {
        val db = ensureInitialized(context)
        val wire = wireRef ?: return
        val relays = resolveEffectiveRelays(db, connCfg)
        val acct = db.loadAccount() ?: run {
            cachedHasConfiguredAccount = false
            return
        }
        cachedDeviceId = acct.deviceId
        cachedUid = acct.uid
        if (relays.isEmpty()) {
            cachedHasConfiguredAccount = false
            wire.stop()
            return
        }
        cachedHasConfiguredAccount = true
        wire.backgroundPowerSave = !RelayPushService.isAppForeground
        if (wire.isConnected() || relays.isNotEmpty()) {
            wire.start(relays)
            wire.forceReconnect(reason)
        }
    }

    fun onConfigOrNetworkChangedAsync(context: Context, connCfg: ConnectionConfig, reason: String) {
        val appCtx = context.applicationContext
        lifecycleExecutor.execute {
            try {
                onConfigOrNetworkChanged(appCtx, connCfg, reason)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Async onConfigOrNetworkChanged($reason) failed: ${t.javaClass.simpleName}")
            }
        }
    }

    fun reconnectIfConfiguredAsync(context: Context, connCfg: ConnectionConfig, reason: String) {
        val appCtx = context.applicationContext
        lifecycleExecutor.execute {
            try {
                if (hasConfiguredSocialAccount(appCtx)) {
                    startIfConfigured(appCtx, connCfg)
                    forceReconnect(reason)
                }
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Async reconnectIfConfigured($reason) failed: ${t.javaClass.simpleName}")
            }
        }
    }

    fun setPowerSaveMode(enabled: Boolean) {
        wireRef?.setPowerSaveMode(enabled)
        if (!enabled) {
            val ctx = appContextRef ?: return
            lifecycleExecutor.execute {
                try {
                    if (!isConnected() && hasConfiguredSocialAccount(ctx)) {
                        wireRef?.forceReconnect("app_foreground")
                    }
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun setPowerSaveModeAsync(enabled: Boolean) {
        lifecycleExecutor.execute {
            try {
                setPowerSaveMode(enabled)
            } catch (_: Throwable) {
            }
        }
    }

    fun pauseForNoNetwork() {
        wireRef?.pauseForNoNetwork()
    }

    fun pauseForNoNetworkAsync() {
        lifecycleExecutor.execute {
            try {
                pauseForNoNetwork()
            } catch (_: Throwable) {
            }
        }
    }

    fun forceReconnect(reason: String) {
        wireRef?.forceReconnect(reason)
    }

    fun stop() {
        wireRef?.stop()
    }

    fun stopAsync() {
        lifecycleExecutor.execute {
            try {
                stop()
            } catch (_: Throwable) {
            }
        }
    }

    // ---- WebView Asset PathHandler & Local Decrypted Media Access for /social-media/<bundle_id> ----

    internal fun sanitizeSocialMediaResponseMime(rawMime: String?): Pair<String, Boolean> {
        val clean = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (clean in SAFE_INLINE_MEDIA_MIMES) {
            return clean to false
        }
        if (SAFE_AUDIO_MIME_RE.matches(clean) &&
            !clean.contains("html") &&
            !clean.contains("xml") &&
            !clean.contains("svg") &&
            !clean.contains("script")
        ) {
            return clean to false
        }
        return "application/octet-stream" to true
    }

    private fun resolveSafeMediaTargetFile(appCtx: Context, bundleId: String): File {
        val raw = bundleId.trim()
        if (raw.isEmpty() || raw.contains("..") || raw.contains('/') || raw.contains('\\') || !SAFE_BUNDLE_ID_RE.matches(raw)) {
            throw IOException("非法的社交附件 ID")
        }
        val mediaDir = File(appCtx.filesDir, SOCIAL_MEDIA_DIR_NAME).apply { if (!exists()) mkdirs() }
        val targetFile = File(mediaDir, raw)
        val canonicalBase = mediaDir.canonicalFile.path
        val canonicalTarget = targetFile.canonicalFile.path
        if (!canonicalTarget.startsWith(canonicalBase + File.separator)) {
            throw IOException("非法的社交媒体文件路径")
        }
        return targetFile
    }

    fun hasLocalMediaFile(context: Context, bundleId: String): Boolean {
        return try {
            val f = resolveSafeMediaTargetFile(context.applicationContext, bundleId)
            f.isFile && f.length() > 0L
        } catch (_: Throwable) {
            false
        }
    }

    fun lookupMediaCacheMeta(context: Context, bundleId: String): Pair<String?, String?> {
        return try {
            val raw = bundleId.trim()
            if (!SAFE_BUNDLE_ID_RE.matches(raw)) return null to null
            val db = ensureInitialized(context.applicationContext)
            val cached = db.getMediaCache(raw)
            if (cached != null) {
                return cached.fileName.takeIf { it.isNotBlank() } to cached.mimeType.takeIf { it.isNotBlank() }
            }
            val found = db.findAttachmentDescriptorByBundleId(raw)?.second
            if (found != null) {
                val name = found.optString("name", "").trim().takeIf { it.isNotEmpty() }
                val mime = found.optString("mime", found.optString("mime_type", "")).trim().takeIf { it.isNotEmpty() }
                return name to mime
            }
            null to null
        } catch (_: Throwable) {
            null to null
        }
    }

    @Throws(IOException::class)
    fun resolveOrDownloadLocalMediaFile(context: Context, bundleId: String): File {
        val appCtx = context.applicationContext
        val raw = bundleId.trim()
        val targetFile = resolveSafeMediaTargetFile(appCtx, raw)
        if (targetFile.isFile && targetFile.length() > 0L) {
            return targetFile
        }
        val db = ensureInitialized(appCtx)
        val found = db.findAttachmentDescriptorByBundleId(raw)
            ?: throw IOException("未找到该社交附件的加密元数据")
        val (entityId, attObj) = found
        try {
            downloadAttachmentToMediaCache(appCtx, db, entityId, attObj)
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            throw IOException("社交附件解密下载失败：${t.message ?: t.javaClass.simpleName}", t)
        }
        if (!targetFile.isFile || targetFile.length() <= 0L) {
            throw IOException("社交附件未能成功写入本地缓存")
        }
        return targetFile
    }

    fun createMediaAssetPathHandler(context: Context): WebViewAssetLoader.PathHandler {
        val appCtx = context.applicationContext
        return WebViewAssetLoader.PathHandler { relPath ->
            val raw = relPath.trimStart('/').substringBefore('?').substringBefore('#').trim()
            if (raw.isEmpty() || raw.contains("..") || raw.contains('/') || raw.contains('\\') || !SAFE_BUNDLE_ID_RE.matches(raw)) {
                return@PathHandler buildNotFoundWebResponse()
            }
            val targetFile = try {
                resolveSafeMediaTargetFile(appCtx, raw)
            } catch (_: Throwable) {
                return@PathHandler buildNotFoundWebResponse()
            }
            val db = ensureInitialized(appCtx)
            var mimeType = "application/octet-stream"

            val cachedMeta = db.getMediaCache(raw)
            if (cachedMeta != null) {
                mimeType = cachedMeta.mimeType.ifBlank { mimeType }
            }

            if (!targetFile.isFile) {
                val found = db.findAttachmentDescriptorByBundleId(raw)
                if (found != null) {
                    val (entityId, attObj) = found
                    mimeType = attObj.optString("mime", attObj.optString("mime_type", mimeType)).ifBlank { mimeType }
                    try {
                        downloadAttachmentToMediaCache(appCtx, db, entityId, attObj)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "SocialMedia",
                            "On-demand fetch $raw failed: ${t.javaClass.simpleName}: ${t.message}"
                        )
                    }
                }
            }

            if (!targetFile.isFile) {
                return@PathHandler buildNotFoundWebResponse()
            }
            try {
                val (safeMime, forceAttachment) = sanitizeSocialMediaResponseMime(mimeType)
                val headers = hashMapOf(
                    "Cache-Control" to "private, max-age=31536000",
                    "Content-Length" to targetFile.length().toString(),
                    "X-Content-Type-Options" to "nosniff",
                    "Content-Security-Policy" to "default-src 'none'; sandbox",
                )
                if (forceAttachment) {
                    headers["Content-Disposition"] = "attachment"
                }
                WebResourceResponse(
                    safeMime,
                    null,
                    200,
                    "OK",
                    headers,
                    FileInputStream(targetFile),
                )
            } catch (_: Throwable) {
                buildNotFoundWebResponse()
            }
        }
    }

    private fun buildNotFoundWebResponse(): WebResourceResponse = WebResourceResponse(
        "text/plain",
        "UTF-8",
        404,
        "Not Found",
        hashMapOf(
            "Cache-Control" to "no-store",
            "X-Content-Type-Options" to "nosniff",
            "Content-Security-Policy" to "default-src 'none'; sandbox",
        ),
        ByteArrayInputStream(ByteArray(0)),
    )

    // ---- JS Bridge Dispatch (20 Actions) ----

    fun invoke(context: Context, method: String, paramsJson: String?): String {
        return try {
            val db = ensureInitialized(context)
            val appCtx = context.applicationContext
            val params = if (paramsJson.isNullOrBlank()) {
                JSONObject()
            } else {
                try {
                    JSONObject(paramsJson)
                } catch (_: Throwable) {
                    JSONObject()
                }
            }
            val data: Any = when (method.trim()) {
                "get_identity" -> handleGetIdentity(appCtx, db)
                "init_identity" -> handleInitIdentity(appCtx, db, params)
                "create_friend_card" -> handleCreateFriendCard(appCtx, db, params)
                "add_friend" -> handleAddFriend(appCtx, db, params)
                "list_friends" -> handleListFriends(db, params)
                "update_settings" -> handleUpdateSettings(appCtx, db, params)
                "update_friend_alias" -> handleUpdateFriendAlias(appCtx, db, params)
                "block_friend" -> handleBlockFriend(appCtx, db, params)
                "remove_friend" -> handleRemoveFriend(appCtx, db, params)
                "list_devices" -> handleListDevices(db)
                "revoke_device" -> handleRevokeDevice(db, params)
                "export_recovery_code" -> handleExportRecoveryCode(db)
                "import_recovery_code" -> handleImportRecoveryCode(appCtx, db, params)
                "create_migration_qr" -> handleCreateMigrationQr(appCtx, db)
                "apply_migration_qr" -> handleApplyMigrationQr(appCtx, db, params)
                "get_quota" -> handleGetQuota()
                "fetch_messages" -> handleFetchMessages(db, params)
                "send_message" -> handleSendMessage(appCtx, db, params)
                "mark_read" -> handleMarkRead(appCtx, db, params)
                "search_messages" -> handleSearchMessages(db, params)
                "update_friend_pref" -> handleUpdateFriendPref(appCtx, db, params)
                "recall_message" -> handleRecallMessage(db, params)
                else -> LogicalArrayManager.invokeAction(appCtx, db, wireRef, method.trim(), params)
                    ?: throw IllegalArgumentException("未知的社交接口方法: $method")
            }
            JSONObject()
                .put("ok", true)
                .put("data", data)
                .toString()
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "SocialMgr",
                "socialInvoke($method) failed: ${t.javaClass.simpleName}: ${t.message ?: "error"}"
            )
            JSONObject()
                .put("ok", false)
                .put("error", t.message?.takeIf { it.isNotBlank() } ?: "社交操作 $method 失败")
                .toString()
        }
    }

    // ---- Action Implementations ----

    private fun handleGetIdentity(appCtx: Context, db: SocialDatabase): JSONObject {
        val acct = db.loadAccount() ?: return JSONObject()
            .put("initialized", false)
            .put("uid", "")
            .put("safety_code", "")
            .put("device_id", "")
            .put("display_name", "")
            .put("social_connected", false)
            .put("connected_relays", JSONArray())
            .put(
                "settings",
                JSONObject()
                    .put("allow_direct_add", true)
                    .put("show_online_presence", true)
                    .put("send_read_receipts", true)
                    .put("min_card_ver", 1),
            )
            .put("devices", JSONArray())
        cachedDeviceId = acct.deviceId
        cachedUid = acct.uid
        if (!isConnected()) {
            startIfConfigured(appCtx)
        }
        return buildIdentityProfileJson(db, acct)
    }

    private fun handleInitIdentity(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val displayName = params.optString("display_name", "").trim()
            .ifBlank { Build.MODEL?.trim().orEmpty().ifBlank { "CatLink 好友" } }
            .take(32)
        val existing = db.loadAccount()
        if (existing != null) {
            val updated = existing.copy(
                displayName = displayName,
                updatedAtMs = System.currentTimeMillis(),
            )
            db.saveAccount(updated)
            startIfConfigured(appCtx)
            return buildIdentityProfileJson(db, updated)
        }

        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val isOwner = connCfg.clusterSecret.isNotBlank()
        val acct = createAndPersistAccount(
            db = db,
            masterSeed32 = SocialCrypto.randomBytes(32),
            displayName = displayName,
            deviceLabel = defaultDeviceLabel(),
            role = if (isOwner) "owner" else "friend",
            pendingAdmissionCardB64 = null,
            pendingEnrollToken = null,
            pendingRecoveryEnroll = false,
        )
        resolveEffectiveRelays(db, connCfg)
        startIfConfigured(appCtx, connCfg)
        return buildIdentityProfileJson(db, acct)
    }

    private fun handleCreateFriendCard(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        var acct = db.loadAccount()
            ?: throw IllegalStateException("请先初始化社交身份后再生成名片码")
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val relays = resolveEffectiveRelays(db, connCfg)
        if (relays.isEmpty()) {
            throw IllegalStateException("尚未获取到云中继入口节点，请先连接或扫码配对")
        }

        val reusable = params.optBoolean("reusable", false)
        val rotate = params.optBoolean("rotate", false)
        val ttlHours = params.optInt("ttl_hours", 24).coerceIn(1, 24 * 365)
        val maxUses = params.optInt("max_uses", if (reusable) 10 else 1).coerceIn(1, 1000)
        val includeAdmission = params.optBoolean("include_admission", acct.role == "owner")

        if (rotate) {
            val nextVer = acct.cardVer + 1
            acct = acct.copy(
                cardVer = nextVer,
                minCardVer = maxOf(acct.minCardVer, nextVer),
                updatedAtMs = System.currentTimeMillis(),
            )
            db.saveAccount(acct)
            try {
                if (isConnected()) {
                    wireRef?.sendSocialControl(
                        "update_privacy",
                        JSONObject().put("min_card_ver", acct.minCardVer),
                    )
                }
            } catch (_: Throwable) {
            }
        }

        val masterSeed = db.unwrapMasterSeed(acct)
        val identity = SocialCrypto.deriveAccountIdentity(masterSeed)
        val nowSec = System.currentTimeMillis() / 1000L
        val expSec = nowSec + ttlHours.toLong() * 3600L
        val cidRaw8 = SocialCrypto.randomBytes(8)

        val admissionInput = if (includeAdmission && acct.role == "owner") {
            AdmissionTicketInput(
                tidRaw8 = SocialCrypto.randomBytes(8),
                issuerNodeId = relays.first().nodeId,
                expSec = expSec,
                maxUses = maxUses,
                ownerEd25519Seed = identity.ed25519Seed,
            )
        } else {
            null
        }

        val encoded = SocialCrypto.encodeFriendCardF1(
            accountIdentity = identity,
            displayName = acct.displayName,
            cardVer = acct.cardVer.toLong(),
            cidRaw8 = cidRaw8,
            cardExpSec = expSec,
            reusable = reusable,
            homeRelays = relays,
            admission = admissionInput,
        )

        return JSONObject()
            .put("uri", encoded.uri)
            .put("uid", identity.uid)
            .put("safety_code", identity.safetyCode)
            .put("display_name", acct.displayName)
            .put("card_ver", acct.cardVer)
            .put("cid_hex", "cp_${SocialCrypto.toHex(cidRaw8)}")
            .put("expires_at_ms", expSec * 1000L)
            .put("reusable", reusable)
            .put("has_admission", admissionInput != null)
            .put("relays_count", relays.size)
            .put("char_length", encoded.uri.length)
    }

    private fun handleAddFriend(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val cardUri = params.optString("card_uri", "").trim()
        if (cardUri.isEmpty()) throw IllegalArgumentException("好友名片码不能为空")
        val alias = params.optString("alias", "").trim().takeIf { it.isNotEmpty() }

        // 1. Decode & strictly verify Ed25519 card_sig BEFORE connecting to any relay in the card
        val (decoded, rawCardBytes) = SocialCrypto.decodeFriendCardF1Uri(cardUri)
        val nowMs = System.currentTimeMillis()
        if (decoded.cardExpSec > 0L && (nowMs / 1000L) > decoded.cardExpSec) {
            throw IllegalStateException("该好友名片码已过期，请让对方重新生成")
        }

        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        var acct = db.loadAccount()
        val rawCardB64 = Base64.getEncoder().encodeToString(rawCardBytes)

        // 2. Auto-bootstrap pure friend account if user has never initialized social identity
        if (acct == null) {
            val defaultName = params.optString("self_display_name", "").trim()
                .ifBlank { Build.MODEL?.trim().orEmpty().ifBlank { "CatLink 好友" } }
                .take(32)
            val isOwner = connCfg.clusterSecret.isNotBlank()
            acct = createAndPersistAccount(
                db = db,
                masterSeed32 = SocialCrypto.randomBytes(32),
                displayName = defaultName,
                deviceLabel = defaultDeviceLabel(),
                role = if (isOwner) "owner" else "friend",
                pendingAdmissionCardB64 = if (!isOwner && decoded.admission != null) rawCardB64 else null,
                pendingEnrollToken = null,
                pendingRecoveryEnroll = false,
            )
        } else if (acct.accountCertJson.isNullOrBlank() && acct.role != "owner" && decoded.admission != null) {
            db.setPendingAdmissionCardB64(rawCardB64)
            acct = db.loadAccount() ?: acct
        }

        if (decoded.uid == acct.uid) {
            throw IllegalArgumentException("不能添加自己为好友")
        }

        // 3. Persist card relays tagged as friend_card so authoritative home topology pruning never drops them
        db.upsertRelays(decoded.homeRelays, replaceActiveSet = false, source = "friend_card")
        val relays = resolveEffectiveRelays(db, connCfg)
        val wire = wireRef ?: throw IllegalStateException("社交网络引擎未初始化")
        cachedHasConfiguredAccount = true
        wire.backgroundPowerSave = !RelayPushService.isAppForeground
        wire.start(relays)
        if (!wire.isConnected()) {
            wire.forceReconnect("add_friend")
        }
        if (!wire.awaitConnected(12_000L)) {
            throw IllegalStateException("连接云中继超时，请检查网络后重试")
        }

        // 4. Call 0x50 open_dm on cloud relay
        val openData = wire.sendSocialControl(
            action = "open_dm",
            params = JSONObject()
                .put("target_uid", decoded.uid)
                .put("card_bytes_b64", rawCardB64),
            timeoutMs = 15_000L,
        )

        val dmId = SocialCrypto.canonicalDmId(acct.uid, decoded.uid)
        val serverRoomId = openData.optString("room_id", "").trim()
        if (serverRoomId.isNotEmpty() && serverRoomId != dmId) {
            throw SecurityException("DM_ROOM_ID_MISMATCH: 云端返回 room_id ($serverRoomId) 与本地规范 dmId ($dmId) 不一致")
        }
        val peerEdPk = decoded.accountEd25519Pk.trim().lowercase(Locale.ROOT)
        val peerXPk = decoded.accountX25519Pk.trim().lowercase(Locale.ROOT)
        val serverPeerEdPk = openData.optString("peer_ed_pk", "").trim().lowercase(Locale.ROOT)
        if (serverPeerEdPk.isNotEmpty() && serverPeerEdPk != peerEdPk) {
            throw SecurityException("PEER_ED_PK_MISMATCH: 云端返回 peer_ed_pk 与已验签名片公钥不一致")
        }
        val serverPeerXPk = openData.optString("peer_x_pk", "").trim().lowercase(Locale.ROOT)
        if (serverPeerXPk.isNotEmpty() && serverPeerXPk != peerXPk) {
            throw SecurityException("PEER_X_PK_MISMATCH: 云端返回 peer_x_pk 与已验签名片公钥不一致")
        }
        val keyEpoch = openData.optLong("key_epoch", 1L).coerceAtLeast(1L)
        val dmGrantJson = openData.optJSONObject("dm_grant_cert")?.toString()

        val existingFriend = db.getFriendByEntity(dmId, acct.uid)
        val alreadyAdded = existingFriend != null && existingFriend.status == "active"

        val friendRow = SocialFriendRow(
            entityId = dmId,
            peerUid = decoded.uid,
            peerEd25519Pk = peerEdPk,
            peerX25519Pk = peerXPk,
            safetyCode = SocialCrypto.deriveSafetyCodeHex(peerEdPk, peerXPk),
            displayName = decoded.displayName.ifBlank { existingFriend?.displayName ?: "好友" },
            alias = alias ?: existingFriend?.alias,
            avatarWebpB64 = existingFriend?.avatarWebpB64,
            profileVer = existingFriend?.profileVer ?: 0,
            online = existingFriend?.online ?: false,
            blocked = false,
            muted = existingFriend?.muted ?: false,
            pinned = existingFriend?.pinned ?: false,
            status = "active",
            keyEpoch = keyEpoch,
            readUntilTsMs = existingFriend?.readUntilTsMs ?: 0L,
            lastMessageAtMs = existingFriend?.lastMessageAtMs ?: nowMs,
            lastPreview = existingFriend?.lastPreview ?: "",
            dmGrantCertJson = dmGrantJson ?: existingFriend?.dmGrantCertJson,
            updatedAtMs = nowMs,
            unreadCount = existingFriend?.unreadCount ?: 0,
        )
        db.upsertFriend(friendRow, acct.uid)

        // 5. Derive & cache epoch=1 dm_root_key
        val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
        val rootKey = SocialCrypto.deriveDmRootKey(
            selfX25519Sk = identity.x25519Sk,
            peerX25519Pk = SocialCrypto.fromHexExact(peerXPk, 32, "peer_x_pk"),
            selfUid = acct.uid,
            peerUid = decoded.uid,
            selfX25519Pk = identity.x25519Pk,
        )
        db.saveEpochKey(dmId, 1L, rootKey)

        // 6. Hot-subscribe on all active cloud nodes + sync friend book + announce profile card
        wire.updateSubscriptions(add = listOf(dmId))
        bgExecutor.execute {
            try {
                sendAccountSyncFriendBook(db, acct)
            } catch (_: Throwable) {
            }
            try {
                sendProfileCardToFriend(db, acct, friendRow)
            } catch (_: Throwable) {
            }
            try {
                wire.triggerRangeSyncAll()
            } catch (_: Throwable) {
            }
        }

        val fresh = db.getFriendByEntity(dmId, acct.uid) ?: friendRow
        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())

        return JSONObject()
            .put("entity_id", dmId)
            .put("peer_uid", decoded.uid)
            .put("friend", fresh.toApiJson())
            .put("already_added", alreadyAdded)
    }

    private fun handleListFriends(db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount()
        val arr = JSONArray()
        if (acct != null) {
            val includeBlocked = params.optBoolean("include_blocked", true)
            for (f in db.listFriends(acct.uid, includeBlocked = includeBlocked, includeLeft = false)) {
                arr.put(f.toApiJson())
            }
        }
        return JSONObject().put("friends", arr)
    }

    private fun handleUpdateSettings(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val nextAllowDirect = if (params.has("allow_direct_add")) params.optBoolean("allow_direct_add", acct.allowDirectAdd) else acct.allowDirectAdd
        val nextShowPresence = if (params.has("show_online_presence")) params.optBoolean("show_online_presence", acct.showOnlinePresence) else acct.showOnlinePresence
        val nextReadReceipts = if (params.has("send_read_receipts")) params.optBoolean("send_read_receipts", acct.sendReadReceipts) else acct.sendReadReceipts
        val nextMinCardVer = if (params.has("min_card_ver")) maxOf(acct.minCardVer, params.optInt("min_card_ver", acct.minCardVer)) else acct.minCardVer

        var profileChanged = false
        val nextDisplayName = if (params.has("display_name")) {
            val n = params.optString("display_name", "").trim().take(32)
            if (n.isNotEmpty() && n != acct.displayName) {
                profileChanged = true
                n
            } else {
                acct.displayName
            }
        } else {
            acct.displayName
        }

        val nextAvatar: String? = if (params.has("avatar_webp_b64")) {
            if (params.isNull("avatar_webp_b64")) {
                if (acct.avatarWebpB64 != null) profileChanged = true
                null
            } else {
                val raw = params.optString("avatar_webp_b64", "").trim()
                if (raw.isEmpty()) {
                    if (acct.avatarWebpB64 != null) profileChanged = true
                    null
                } else {
                    val sanitized = sanitizeAvatarWebpB64(raw)
                        ?: throw IllegalArgumentException("头像数据无效、包含不安全格式或超过 24 KiB 上限")
                    if (sanitized != acct.avatarWebpB64) profileChanged = true
                    sanitized
                }
            }
        } else {
            acct.avatarWebpB64
        }

        val updated = acct.copy(
            displayName = nextDisplayName,
            avatarWebpB64 = nextAvatar,
            profileVer = if (profileChanged) acct.profileVer + 1 else acct.profileVer,
            allowDirectAdd = nextAllowDirect,
            showOnlinePresence = nextShowPresence,
            sendReadReceipts = nextReadReceipts,
            minCardVer = nextMinCardVer,
            updatedAtMs = System.currentTimeMillis(),
        )
        db.saveAccount(updated)

        if (isConnected()) {
            try {
                wireRef?.sendSocialControl(
                    action = "update_privacy",
                    params = JSONObject()
                        .put("allow_direct_add", updated.allowDirectAdd)
                        .put("show_online_presence", updated.showOnlinePresence)
                        .put("send_read_receipts", updated.sendReadReceipts)
                        .put("min_card_ver", updated.minCardVer),
                )
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "update_privacy cloud sync failed: ${t.message}")
            }
        }

        if (profileChanged && isConnected()) {
            bgExecutor.execute {
                val activeFriends = db.listFriends(updated.uid, includeBlocked = false, includeLeft = false)
                for (f in activeFriends) {
                    try {
                        sendProfileCardToFriend(db, updated, f)
                    } catch (_: Throwable) {
                    }
                }
                try {
                    sendAccountSyncPayload(
                        db,
                        updated,
                        JSONObject()
                            .put("v", 2)
                            .put("op", "sync_profile")
                            .put("profile_ver", updated.profileVer)
                            .put("display_name", updated.displayName)
                            .put("avatar_webp_b64", updated.avatarWebpB64 ?: JSONObject.NULL)
                            .put("updated_at_ms", updated.updatedAtMs),
                    )
                } catch (_: Throwable) {
                }
            }
        }

        if (!isConnected()) {
            startIfConfigured(appCtx)
        }
        return buildIdentityProfileJson(db, updated)
    }

    private fun handleUpdateFriendAlias(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val peerUid = params.optString("peer_uid", "").trim()
        if (peerUid.isEmpty()) throw IllegalArgumentException("缺少 peer_uid")
        val friend = db.getFriendByPeerUid(peerUid, acct.uid)
            ?: throw IllegalArgumentException("未找到该好友: $peerUid")
        val nextAlias = if (params.isNull("alias")) null else params.optString("alias", "").trim().take(32).ifBlank { null }
        val updated = friend.copy(
            alias = nextAlias,
            updatedAtMs = System.currentTimeMillis(),
        )
        db.upsertFriend(updated, acct.uid)
        bgExecutor.execute {
            try {
                sendAccountSyncFriendBook(db, acct)
            } catch (_: Throwable) {
            }
        }
        val fresh = db.getFriendByEntity(updated.entityId, acct.uid) ?: updated
        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
        if (!isConnected()) startIfConfigured(appCtx)
        return fresh.toApiJson()
    }

    private fun handleBlockFriend(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val peerUid = params.optString("peer_uid", "").trim()
        if (peerUid.isEmpty()) throw IllegalArgumentException("缺少 peer_uid")
        val blocked = params.optBoolean("blocked", true)

        if (isConnected()) {
            wireRef?.sendSocialControl(
                action = "block_user",
                params = JSONObject()
                    .put("target_uid", peerUid)
                    .put("blocked", blocked),
            )
        }
        val friend = db.getFriendByPeerUid(peerUid, acct.uid)
        if (friend != null) {
            val updated = friend.copy(
                blocked = blocked,
                status = if (blocked) "blocked" else "active",
                updatedAtMs = System.currentTimeMillis(),
            )
            db.upsertFriend(updated, acct.uid)
            val fresh = db.getFriendByEntity(updated.entityId, acct.uid) ?: updated
            emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
        }
        bgExecutor.execute {
            try {
                sendAccountSyncFriendBook(db, acct)
            } catch (_: Throwable) {
            }
        }
        if (!isConnected()) startIfConfigured(appCtx)
        return JSONObject()
            .put("ok", true)
            .put("peer_uid", peerUid)
            .put("blocked", blocked)
    }

    private fun handleRemoveFriend(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val peerUid = params.optString("peer_uid", "").trim()
        if (peerUid.isEmpty()) throw IllegalArgumentException("缺少 peer_uid")

        if (isConnected()) {
            try {
                wireRef?.sendSocialControl(
                    action = "remove_friend",
                    params = JSONObject().put("target_uid", peerUid),
                )
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Cloud remove_friend warning: ${t.message}")
            }
        }
        val dmId = try {
            SocialCrypto.canonicalDmId(acct.uid, peerUid)
        } catch (_: Throwable) {
            db.getFriendByPeerUid(peerUid, acct.uid)?.entityId.orEmpty()
        }
        val existing = db.getFriendByPeerUid(peerUid, acct.uid)
        if (existing != null) {
            db.upsertFriend(
                existing.copy(
                    status = "left",
                    online = false,
                    updatedAtMs = System.currentTimeMillis(),
                ),
                acct.uid,
            )
        }
        if (dmId.isNotEmpty()) {
            wireRef?.updateSubscriptions(remove = listOf(dmId))
            RelayPushService.clearNotificationsForEntity(appCtx, dmId)
        }
        bgExecutor.execute {
            try {
                sendAccountSyncFriendBook(db, acct)
            } catch (_: Throwable) {
            }
        }
        emitSocialEventToUi(
            "social_friend_removed",
            JSONObject().put("entity_id", dmId).put("peer_uid", peerUid),
        )
        return JSONObject()
            .put("ok", true)
            .put("entity_id", dmId)
            .put("peer_uid", peerUid)
    }

    private fun handleListDevices(db: SocialDatabase): JSONObject {
        val acct = db.loadAccount() ?: return JSONObject().put("devices", JSONArray())
        val outArr = JSONArray()
        if (isConnected()) {
            try {
                val res = wireRef?.sendSocialControl("list_devices", JSONObject())
                val arr = res?.optJSONArray("devices")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val d = arr.optJSONObject(i) ?: continue
                        val devId = d.optString("device_id", "")
                        val item = JSONObject(d.toString())
                            .put("is_current", devId == acct.deviceId)
                        outArr.put(item)
                    }
                    return JSONObject().put("devices", outArr)
                }
            } catch (_: Throwable) {
            }
        }
        for (d in db.listDevices(acct.uid)) {
            outArr.put(d.toApiJson(acct.deviceId))
        }
        return JSONObject().put("devices", outArr)
    }

    private fun handleRevokeDevice(db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val targetDeviceId = params.optString("device_id", "").trim()
        if (targetDeviceId.isEmpty()) throw IllegalArgumentException("缺少 device_id")
        val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
        val nowMs = System.currentTimeMillis()
        val notice = SocialCrypto.signDeviceRevocationNotice(identity, targetDeviceId, nowMs)
        db.recordRevokedDevice(acct.uid, targetDeviceId, nowMs, notice.ownerSigHex)

        if (isConnected()) {
            wireRef?.sendSocialControl(
                action = "revoke_device",
                params = JSONObject()
                    .put("device_id", targetDeviceId)
                    .put("revocation_notice", notice.toJson()),
            )
        }
        emitSocialEventToUi(
            "social_device_revoked",
            JSONObject()
                .put("uid", acct.uid)
                .put("device_id", targetDeviceId)
                .put("revoked_at_ms", nowMs),
        )
        return JSONObject()
            .put("ok", true)
            .put("device_id", targetDeviceId)
    }

    private fun handleExportRecoveryCode(db: SocialDatabase): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val seed = db.unwrapMasterSeed(acct)
        val code = SocialCrypto.encodeRecoveryCode(seed)
        val groups = JSONArray()
        for (g in code.split('-')) groups.put(g)
        return JSONObject()
            .put("recovery_code", code)
            .put("uid", acct.uid)
            .put("safety_code", acct.safetyCode)
            .put("word_groups", groups)
    }

    private fun handleImportRecoveryCode(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val rawCode = params.optString("recovery_code", "").trim()
        if (rawCode.isEmpty()) throw IllegalArgumentException("恢复码不能为空")
        val seed = SocialCrypto.decodeRecoveryCode(rawCode)
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val isOwner = connCfg.clusterSecret.isNotBlank()
        val displayName = params.optString("display_name", "").trim()
            .ifBlank { db.loadAccount()?.displayName.orEmpty() }
            .ifBlank { Build.MODEL?.trim().orEmpty().ifBlank { "CatLink 用户" } }
            .take(32)

        val acct = createAndPersistAccount(
            db = db,
            masterSeed32 = seed,
            displayName = displayName,
            deviceLabel = defaultDeviceLabel(),
            role = if (isOwner) "owner" else "friend",
            pendingAdmissionCardB64 = null,
            pendingEnrollToken = null,
            pendingRecoveryEnroll = !isOwner,
        )
        val relays = resolveEffectiveRelays(db, connCfg)
        if (relays.isNotEmpty()) {
            cachedHasConfiguredAccount = true
            wireRef?.start(relays)
            wireRef?.forceReconnect("import_recovery_code")
        }
        return buildIdentityProfileJson(db, acct)
    }

    private fun handleCreateMigrationQr(appCtx: Context, db: SocialDatabase): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val relays = resolveEffectiveRelays(db, connCfg)
        if (relays.isEmpty()) throw IllegalStateException("缺少云中继节点信息，无法生成迁移码")
        val wire = wireRef ?: throw IllegalStateException("社交网络引擎未初始化")
        if (!wire.isConnected() && !wire.awaitConnected(8_000L)) {
            throw IllegalStateException("请先连接云中继再生成新设备迁移码")
        }
        val enrollRes = wire.sendSocialControl(
            action = "authorize_new_device",
            params = JSONObject().put("ttl_sec", 180),
        )
        val enrollToken = enrollRes.optString("device_enroll_token", "").trim()
        if (enrollToken.isEmpty()) throw IllegalStateException("云端未返回 device_enroll_token")
        val expiresAtMs = enrollRes.optLong("expires_at_ms", System.currentTimeMillis() + 180_000L)
        val expSec = expiresAtMs / 1000L

        val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
        val d1 = SocialCrypto.encodeDeviceMigrationD1(
            accountIdentity = identity,
            homeRelays = relays,
            deviceEnrollToken = enrollToken,
            expSec = expSec,
        )
        return JSONObject()
            .put("uri", d1.uri)
            .put("confirm_code", d1.confirm6)
            .put("expires_at_ms", expSec * 1000L)
            .put("device_enroll_token_prefix", enrollToken.take(12))
    }

    private fun handleApplyMigrationQr(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val uri = params.optString("migration_uri", "").trim()
        if (uri.isEmpty()) throw IllegalArgumentException("设备迁移码不能为空")
        val decoded = SocialCrypto.decodeDeviceMigrationD1Uri(uri)
        val nowSec = System.currentTimeMillis() / 1000L
        if (decoded.expSec > 0L && nowSec > decoded.expSec) {
            throw IllegalStateException("设备迁移码已过期（有效期 180 秒），请在老设备上重新生成")
        }
        val seed = SocialCrypto.fromHexExact(decoded.accountMasterSeedHex, 32, "account_master_seed")
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val isOwner = connCfg.clusterSecret.isNotBlank()
        val deviceLabel = params.optString("device_label", "").trim().ifBlank { defaultDeviceLabel() }.take(40)
        val displayName = db.loadAccount()?.displayName?.takeIf { it.isNotBlank() } ?: deviceLabel

        db.upsertRelays(decoded.homeRelays, replaceActiveSet = false)
        val acct = createAndPersistAccount(
            db = db,
            masterSeed32 = seed,
            displayName = displayName,
            deviceLabel = deviceLabel,
            role = if (isOwner) "owner" else "friend",
            pendingAdmissionCardB64 = null,
            pendingEnrollToken = decoded.deviceEnrollToken,
            pendingRecoveryEnroll = false,
        )

        val relays = resolveEffectiveRelays(db, connCfg)
        val wire = wireRef ?: throw IllegalStateException("社交网络引擎未初始化")
        cachedHasConfiguredAccount = true
        wire.backgroundPowerSave = !RelayPushService.isAppForeground
        wire.start(relays)
        wire.forceReconnect("apply_migration_qr")
        wire.awaitConnected(10_000L)
        return buildIdentityProfileJson(db, db.loadAccount() ?: acct)
    }

    private fun handleGetQuota(): JSONObject {
        if (isConnected()) {
            try {
                val res = wireRef?.sendSocialControl("get_quota", JSONObject())
                if (res != null) {
                    cachedQuotaJson = res
                    return res
                }
            } catch (_: Throwable) {
            }
        }
        return cachedQuotaJson ?: JSONObject()
            .put("user_used_bytes", 0L)
            .put("user_quota_bytes", 134_217_728L)
            .put("max_bundle_plain_bytes", SocialCrypto.CBIN_V2_MAX_PLAIN_BYTES)
            .put("max_bundle_wire_bytes", SocialCrypto.CBIN_V2_MAX_WIRE_BYTES)
            .put("retention_ms", 14L * 86_400_000L)
    }

    private fun handleFetchMessages(db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: return JSONObject().put("messages", JSONArray())
        val entityId = params.optString("entity_id", params.optString("target_entity", "")).trim()
        if (entityId.isEmpty()) return JSONObject().put("messages", JSONArray())
        val limit = params.optInt("limit", 60).coerceIn(1, 200)
        val beforeTs = params.optLong("before_ts", 0L).takeIf { it > 0L }
        val rows = db.fetchMessages(entityId, limit, beforeTs)
        val friend = db.getFriendByEntity(entityId, acct.uid)
        val arr = JSONArray()
        for (row in rows) {
            arr.put(messageRowToCleanView(row, acct, friend))
        }
        return JSONObject().put("messages", arr)
    }

    private fun handleSendMessage(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("社交账号尚未初始化")
        val targetEntity = params.optString("target_entity", params.optString("entity_id", "")).trim()
        if (!targetEntity.startsWith("dm:")) {
            throw IllegalArgumentException("仅支持向 dm:<min>:<max> 好友发送社交端到端加密消息")
        }
        val friend = db.getFriendByEntity(targetEntity, acct.uid)
            ?: throw IllegalStateException("未找到该好友会话，请重新添加好友")
        if (friend.blocked) {
            throw IllegalStateException("你已拉黑该好友，解除拉黑后方可继续发送")
        }
        if (friend.status == "left") {
            throw IllegalStateException("该好友已移除，重新互扫名片即可恢复聊天")
        }

        val contextRefsTop = params.optJSONArray("context_refs")
        val metaIn = params.optJSONObject("meta") ?: JSONObject()
        val contextRefsMeta = metaIn.optJSONArray("context_refs")
        if ((contextRefsTop != null && contextRefsTop.length() > 0) ||
            (contextRefsMeta != null && contextRefsMeta.length() > 0)
        ) {
            throw SecurityException("CONTEXT_REF_NOT_ALLOWED_FOR_EXTERNAL: 外部好友聊天禁止携带内部上下文引用")
        }

        val bodyText = params.optString("body", "")
        val inReplyTo = params.optString("in_reply_to", "").trim().takeIf { it.isNotEmpty() && !params.isNull("in_reply_to") }
        val stickerObj = (params.optJSONObject("sticker") ?: metaIn.optJSONObject("sticker"))?.let { rawSticker ->
            sanitizeStickerObject(rawSticker, strict = true)
        }

        val mediaDir = File(appCtx.filesDir, SOCIAL_MEDIA_DIR_NAME).apply { if (!exists()) mkdirs() }
        val uploadedAtts = JSONArray()
        val rawAtts = params.optJSONArray("attachments") ?: metaIn.optJSONArray("attachments")
        if (rawAtts != null) {
            val wire = wireRef ?: throw IllegalStateException("社交通道未初始化")
            for (i in 0 until rawAtts.length()) {
                val item = rawAtts.optJSONObject(i) ?: continue
                val attJson = uploadSingleSocialAttachment(appCtx, db, wire, targetEntity, item, mediaDir)
                uploadedAtts.put(attJson)
            }
        }

        if (bodyText.isBlank() && stickerObj == null && uploadedAtts.length() == 0) {
            throw IllegalArgumentException("消息内容不能为空")
        }

        val nowMs = System.currentTimeMillis()
        val msgId = "msg_${nowMs}_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        val dedupeKey = params.optString("dedupe_key", "").trim().ifBlank { "dedupe_$msgId" }

        val replyPreviewObj = if (inReplyTo != null) {
            db.getMessageById(inReplyTo)
                ?.takeIf { ref -> ref.entityId == targetEntity && !ref.recalled }
                ?.let { ref ->
                    JSONObject()
                        .put("msg_id", ref.msgId)
                        .put("sender_uid", ref.fromUid)
                        .put("excerpt", ref.body.take(120))
                }
        } else {
            null
        }

        val plainPayload = JSONObject()
            .put("v", 2)
            .put("op", "dm_msg")
            .put("body", bodyText)
            .put("in_reply_to", inReplyTo ?: JSONObject.NULL)
            .put("reply_preview", replyPreviewObj ?: JSONObject.NULL)
            .put("sticker", stickerObj ?: JSONObject.NULL)
            .put("attachments", uploadedAtts)
            .put(
                "sender_profile",
                JSONObject()
                    .put("name", acct.displayName)
                    .put("profile_ver", acct.profileVer),
            )

        val epochKey = resolveOrDeriveDmEpochKey(db, acct, friend, friend.keyEpoch)
        val deviceSeed = db.unwrapDeviceSeed(acct)
        val deviceCert = DeviceCert.fromJson(JSONObject(acct.deviceCertJson))
            ?: throw IllegalStateException("本机 DeviceCert 损坏")

        val encRes = SocialCrypto.encryptSocialEnvelope(
            encScheme = SocialCrypto.SCHEME_DM_E2EE_V2,
            epochKey32 = epochKey,
            keyEpoch = friend.keyEpoch,
            msgId = msgId,
            dedupeKey = dedupeKey,
            fromUid = acct.uid,
            fromPeer = "${acct.uid}:${acct.deviceId}",
            fromMachine = "android",
            targetEntity = targetEntity,
            originKind = "human_peer",
            createdAtMs = nowMs,
            plainPayloadJson = plainPayload.toString(),
            deviceEd25519Seed = deviceSeed,
            senderDeviceCert = deviceCert,
        )

        val senderDisplay = JSONObject()
            .put("title", acct.displayName)
            .put("host", "catlink_android")
            .put("machine_id", "")

        val msgMeta = buildCleanMetaFromPlain(plainPayload, metaIn)
        val msgRow = SocialMessageRow(
            msgId = msgId,
            entityId = targetEntity,
            dedupeKey = dedupeKey,
            fromUid = acct.uid,
            fromPeer = "${acct.uid}:${acct.deviceId}",
            fromMachine = "android",
            senderDeviceId = acct.deviceId,
            originKind = "human_owner",
            op = "dm_msg",
            body = bodyText,
            inReplyTo = inReplyTo,
            metaJson = msgMeta.toString(),
            attachmentsJson = uploadedAtts.toString(),
            senderDisplayJson = senderDisplay.toString(),
            plainSha256 = encRes.cipherSha256,
            socialReceipt = "sending",
            recalled = false,
            createdAtMs = nowMs,
            localSeq = 0L,
        )
        db.insertOrIgnoreMessage(msgRow)
        db.recordEnvelopeDigest(msgId, targetEntity, encRes.cipherSha256, nowMs)

        val wire = wireRef ?: throw IllegalStateException("社交云通道未初始化")
        if (!wire.isConnected() && !wire.awaitConnected(6_000L)) {
            db.updateMessageReceipt(msgId, "failed")
            throw IllegalStateException("社交云通道离线，发送失败")
        }
        try {
            wire.sendSocialEnvelope(encRes.envelope, fanoutAllNodes = true, timeoutMs = 15_000L)
            db.updateMessageReceipt(msgId, "sent")
        } catch (t: Throwable) {
            db.updateMessageReceipt(msgId, "failed")
            throw t
        }

        val preview = buildMessagePreviewText(bodyText, stickerObj != null, uploadedAtts)
        db.updateFriendLastPreview(targetEntity, nowMs, preview)
        db.updateFriendReadUntil(targetEntity, nowMs)

        val storedRow = db.getMessageById(msgId) ?: msgRow.copy(socialReceipt = "sent")
        val freshFriend = db.getFriendByEntity(targetEntity, acct.uid) ?: friend
        val cleanView = messageRowToCleanView(storedRow, acct, freshFriend)

        emitSocialEventToUi("message", cleanView)
        emitSocialEventToUi("social_friend_updated", freshFriend.toApiJson())

        return JSONObject()
            .put("msg_id", msgId)
            .put("message", cleanView)
    }

    private fun handleMarkRead(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: return JSONObject().put("ok", true)
        val entityId = params.optString("entity_id", "").trim()
        if (entityId.isEmpty()) return JSONObject().put("ok", true)
        val readUntil = params.optLong("read_until_ts_ms", System.currentTimeMillis())
        val readMsgId = params.optString("read_msg_id", "").trim().takeIf { it.isNotEmpty() }

        db.updateFriendReadUntil(entityId, readUntil)
        RelayPushService.clearNotificationsForEntity(appCtx, entityId)
        db.getFriendByEntity(entityId, acct.uid)?.let { fresh ->
            emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
        }

        if (isConnected()) {
            bgExecutor.execute {
                // 1. Multi-device account self-sync via u:<self_uid>
                try {
                    val syncPayload = JSONObject()
                        .put("v", 2)
                        .put("op", "sync_read")
                        .put("entity_id", entityId)
                        .put("read_until_ts_ms", readUntil)
                        .put("updated_at_ms", System.currentTimeMillis())
                    if (readMsgId != null) syncPayload.put("read_msg_id", readMsgId)
                    sendAccountSyncPayload(db, acct, syncPayload)
                } catch (_: Throwable) {
                }
                // 2. Peer E2EE read receipt (if privacy toggle enabled)
                if (acct.sendReadReceipts && entityId.startsWith("dm:")) {
                    try {
                        val friend = db.getFriendByEntity(entityId, acct.uid)
                        if (friend != null && !friend.blocked && friend.status == "active") {
                            val receiptPayload = JSONObject()
                                .put("v", 2)
                                .put("op", "dm_read_receipt")
                                .put("read_until_ts_ms", readUntil)
                            if (readMsgId != null) receiptPayload.put("read_msg_id", readMsgId)
                            sendControlDmPayload(db, acct, friend, receiptPayload)
                        }
                    } catch (_: Throwable) {
                    }
                }
            }
        }
        return JSONObject().put("ok", true)
    }

    private fun handleSearchMessages(db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: return JSONObject().put("hits", JSONArray())
        val q = params.optString("q", "").trim()
        if (q.isEmpty()) return JSONObject().put("hits", JSONArray())
        val entityId = params.optString("entity_id", "").trim().takeIf { it.isNotEmpty() }
        val limit = params.optInt("limit", 40).coerceIn(1, 100)
        val rows = db.searchMessages(q, entityId, limit)
        val arr = JSONArray()
        for (row in rows) {
            val senderTitle = try {
                JSONObject(row.senderDisplayJson).optString("title", "")
            } catch (_: Throwable) {
                ""
            }.ifBlank { if (row.fromUid == acct.uid) acct.displayName else row.fromUid }
            val snippet = buildSearchSnippet(row.body, q)
            arr.put(
                JSONObject()
                    .put("msg_id", row.msgId)
                    .put("entity_id", row.entityId)
                    .put("body", row.body)
                    .put("snippet", snippet)
                    .put("sender_title", senderTitle)
                    .put("origin_kind", row.originKind)
                    .put("created_at_ms", row.createdAtMs)
                    .put("local_cursor_seq", row.localSeq)
            )
        }
        return JSONObject().put("hits", arr)
    }

    private fun handleUpdateFriendPref(appCtx: Context, db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("尚未初始化社交身份")
        val rawEntityId = params.optString("entity_id", "").trim()
        val rawPeerUid = params.optString("peer_uid", "").trim()
        if (rawEntityId.isEmpty() && rawPeerUid.isEmpty()) {
            throw IllegalArgumentException("缺少 entity_id 或 peer_uid")
        }
        val muted = if (params.has("muted") && !params.isNull("muted")) params.optBoolean("muted") else null
        val pinned = if (params.has("pinned") && !params.isNull("pinned")) params.optBoolean("pinned") else null
        val existing = when {
            rawEntityId.isNotEmpty() -> db.getFriendByEntity(rawEntityId, acct.uid)
            else -> db.getFriendByPeerUid(rawPeerUid, acct.uid)
        } ?: throw IllegalArgumentException("未找到好友会话：${rawEntityId.ifBlank { rawPeerUid }}")
        val nowMs = System.currentTimeMillis()
        db.updateFriendPref(existing.entityId, muted, pinned, nowMs)
        val updated = db.getFriendByEntity(existing.entityId, acct.uid)
            ?: existing.copy(
                muted = muted ?: existing.muted,
                pinned = pinned ?: existing.pinned,
                updatedAtMs = nowMs,
            )
        bgExecutor.execute {
            try {
                sendAccountSyncPayload(
                    db,
                    acct,
                    JSONObject()
                        .put("v", 2)
                        .put("op", "sync_pref")
                        .put("entity_id", updated.entityId)
                        .put("muted", updated.muted)
                        .put("pinned", updated.pinned)
                        .put("updated_at_ms", nowMs),
                )
            } catch (_: Throwable) {
            }
        }
        val fj = updated.toApiJson()
        emitSocialEventToUi("social_friend_updated", fj)
        if (!isConnected()) startIfConfigured(appCtx)
        return JSONObject(fj.toString()).put("ok", true)
    }

    private fun handleRecallMessage(db: SocialDatabase, params: JSONObject): JSONObject {
        val acct = db.loadAccount() ?: throw IllegalStateException("尚未初始化社交身份")
        val entityId = params.optString("entity_id", params.optString("target_entity", "")).trim()
        val msgId = params.optString("msg_id", "").trim()
        if (entityId.isEmpty()) throw IllegalArgumentException("缺少 entity_id")
        if (msgId.isEmpty()) throw IllegalArgumentException("缺少 msg_id")
        val recalledOk = db.markMessageRecalled(entityId, msgId, acct.uid)
        if (!recalledOk) {
            throw IllegalStateException("仅支持撤回自己发送的消息或消息不存在")
        }
        val friend = db.getFriendByEntity(entityId, acct.uid)
        if (friend != null && isConnected()) {
            try {
                val recallPayload = JSONObject()
                    .put("v", 2)
                    .put("op", "dm_recall")
                    .put("target_msg_id", msgId)
                sendControlDmPayload(db, acct, friend, recallPayload)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "SocialMgr", "Cloud dm_recall dispatch failed: ${t.message}")
            }
        }
        emitSocialEventToUi(
            "social_message_recalled",
            JSONObject()
                .put("entity_id", entityId)
                .put("msg_id", msgId),
        )
        return JSONObject().put("ok", true)
    }

    // ---- Incoming Wire Events & Envelope Verification / Decryption ----

    private fun createWireListener(appCtx: Context, db: SocialDatabase): SocialWireListener =
        object : SocialWireListener {
            override fun onAuthSucceeded(nodeId: String, authOk: JSONObject) {
                LogicalArrayManager.onAuthSucceeded(appCtx, db, wireRef, authOk)
                val socialCtx = authOk.optJSONObject("social_context") ?: return
                val role = socialCtx.optString("role", "").trim()
                val acctCert = socialCtx.optJSONObject("account_cert")?.toString()
                db.updateAccountAuthState(
                    role = role.ifBlank { null },
                    accountCertJson = acctCert,
                    clearPendingAdmission = true,
                    clearPendingEnrollToken = true,
                    clearPendingRecoveryEnroll = true,
                )

                val policy = socialCtx.optJSONObject("quota_policy")
                val usage = socialCtx.optJSONObject("quota_usage")
                val limits = authOk.optJSONObject("limits")
                if (policy != null && usage != null) {
                    val used = usage.optLong("msg_bytes", 0L) + usage.optLong("bundle_bytes", 0L)
                    cachedQuotaJson = JSONObject()
                        .put("user_used_bytes", used)
                        .put("user_quota_bytes", policy.optLong("max_disk_bytes", 134_217_728L))
                        .put("max_bundle_plain_bytes", policy.optLong("max_bundle_plain_bytes", SocialCrypto.CBIN_V2_MAX_PLAIN_BYTES))
                        .put("max_bundle_wire_bytes", policy.optLong("max_bundle_wire_bytes", SocialCrypto.CBIN_V2_MAX_WIRE_BYTES))
                        .put("retention_ms", limits?.optLong("social_retention_ms", 14L * 86_400_000L) ?: (14L * 86_400_000L))
                }

                // Sync authorized DM rooms from cloud
                val acct = db.loadAccount() ?: return
                val roomsArr = socialCtx.optJSONArray("authorized_rooms") ?: return
                for (i in 0 until roomsArr.length()) {
                    val rm = roomsArr.optJSONObject(i) ?: continue
                    if (rm.optString("room_kind", "") != "dm") continue
                    val roomId = rm.optString("room_id", "").trim()
                    val peerUid = rm.optString("peer_uid", "").trim()
                    val peerEd = rm.optString("peer_ed25519_pk", "").trim().lowercase(Locale.ROOT)
                    val peerX = rm.optString("peer_x25519_pk", "").trim().lowercase(Locale.ROOT)
                    if (roomId.isEmpty() || peerUid.isEmpty() || peerEd.length != 64 || peerX.length != 64) continue
                    try {
                        ensureFriendFromCloudSummary(db, acct, roomId, peerUid, peerEd, peerX, rm)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialSec", "Skipped invalid authorized_rooms entry $roomId: ${t.message}")
                    }
                }
            }

            override fun onAuthFatalError(nodeId: String, code: String, message: String) {
                CatLinkDiagLogger.log("ERROR", "SocialMgr", "Fatal auth error on $nodeId: [$code] $message")
                if (code == "DEVICE_REVOKED") {
                    emitSocialEventToUi(
                        "social_device_revoked",
                        JSONObject()
                            .put("uid", cachedUid)
                            .put("device_id", cachedDeviceId)
                            .put("revoked_at_ms", System.currentTimeMillis())
                            .put("self_revoked", true),
                    )
                }
            }

            override fun onConnectionChanged(connectedNodeIds: List<String>) {
                RelayPushService.onSocialConnectionChanged(connectedNodeIds)
            }

            override fun onClusterManifestReceived(nodeId: String, manifest: JSONObject) {
                topologyExecutor.execute {
                    try {
                        RelayPushService.applyClusterManifestFromAnyTransport(
                            context = appCtx,
                            manifest = manifest,
                            source = "social_wire_0x04",
                        )
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMgr", "onClusterManifestReceived($nodeId) error: ${t.message}")
                    }
                }
            }

            override fun onPublicTopologyUpdated(
                relays: List<SocialRelayEndpoint>,
                epoch: Long,
                drainingNodeIds: Set<String>,
            ) {
                topologyExecutor.execute {
                    try {
                        val valid = relays.filter {
                            SocialCrypto.isHexExact(it.certSha256, 32) &&
                                it.nodeId.isNotBlank() &&
                                it.host.isNotBlank() &&
                                it.port in 1..65535
                        }
                        if (valid.isEmpty()) return@execute
                        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
                        if (connCfg.protocolVersion == 3 ||
                            connCfg.domainId.isNotBlank() ||
                            LogicalArrayManager.loadDomainTopology(db) != null
                        ) {
                            return@execute
                        }
                        val minPubEpoch = db.getMinPublicTopologyEpoch()
                        if (epoch > 0L && epoch < minPubEpoch) {
                            return@execute
                        }
                        if (connCfg.clusterSecret.isNotBlank() && connCfg.manifestEpoch > 0L && epoch > 0L && epoch < connCfg.manifestEpoch) {
                            return@execute
                        }
                        if (epoch > 0L) {
                            db.updateMinPublicTopologyEpoch(epoch)
                        }
                        db.upsertRelays(valid, replaceActiveSet = true, source = "home")
                        RelayPushService.onExternalCloudTopologySynced(
                            context = appCtx,
                            activeRelays = valid,
                            drainingNodeIds = drainingNodeIds,
                            source = "public_topology",
                            manifestEpoch = epoch.takeIf { it > 0L },
                        )
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMgr", "onPublicTopologyUpdated error: ${t.message}")
                    }
                }
            }

            override fun onTopologyPkPinned(pkHex: String) {
                db.pinTopologyPkHexIfAbsent(pkHex)
            }

            override fun knownPinnedCertSha256s(): Set<String> {
                val out = HashSet<String>()
                for (r in db.listRelays()) {
                    val c = r.certSha256.trim().lowercase(Locale.ROOT)
                    if (SocialCrypto.isHexExact(c, 32)) out.add(c)
                }
                return out
            }

            override fun onEnvelopeReceived(nodeId: String, envelope: JSONObject) {
                bgExecutor.execute {
                    try {
                        processIncomingEnvelope(appCtx, db, envelope, allowFetchDevices = true)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log(
                            "WARN",
                            "SocialMgr",
                            "processIncomingEnvelope error: ${t.javaClass.simpleName}: ${t.message}"
                        )
                    }
                }
            }

            override fun onStateTrackReceived(nodeId: String, stateUpdate: JSONObject) {
                val msgId = stateUpdate.optString("msg_id", "").trim()
                val stage = stateUpdate.optInt("stage", 0)
                if (msgId.isEmpty() || stage < 2) return
                val reporter = stateUpdate.optString("reporter_peer", "")
                if (reporter.startsWith("${cachedUid}:")) return
                db.updateMessageReceipt(msgId, "delivered")
                emitSocialEventToUi("state_update", stateUpdate)
            }

            override fun onPeerPresenceReceived(nodeId: String, presence: JSONObject) {
                val peerId = presence.optString("peer_id", "").trim()
                val online = presence.optBoolean("online", false)
                val peerUid = peerId.substringBefore(':').trim()
                if (!peerUid.startsWith("u_") || peerUid == cachedUid) return
                val acct = db.loadAccount() ?: return
                if (db.updateFriendPresence(peerUid, online)) {
                    val friend = db.getFriendByPeerUid(peerUid, acct.uid)
                    emitSocialEventToUi(
                        "social_presence_updated",
                        JSONObject()
                            .put("peer_uid", peerUid)
                            .put("entity_id", friend?.entityId ?: "")
                            .put("online", online)
                            .put("observed_at_ms", presence.optLong("observed_at_ms", System.currentTimeMillis())),
                    )
                }
            }

            override fun onSocialEventReceived(nodeId: String, event: String, data: JSONObject) {
                bgExecutor.execute {
                    try {
                        handleCloudSocialEvent(appCtx, db, event, data)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMgr", "handleCloudSocialEvent($event) error: ${t.message}")
                    }
                }
            }

            override fun onDomainTopologyUpdated(nodeId: String, topology: JSONObject) {
                topologyExecutor.execute {
                    try {
                        LogicalArrayManager.onDomainTopologyUpdated(appCtx, db, wireRef, topology)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMgr", "onDomainTopologyUpdated error: ${t.message}")
                    }
                }
            }

            override fun onDomainEventReceived(nodeId: String, event: String, data: JSONObject) {
                bgExecutor.execute {
                    try {
                        LogicalArrayManager.onDomainEventReceived(appCtx, db, wireRef, event, data)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMgr", "onDomainEventReceived($event) error: ${t.message}")
                    }
                }
            }

            override fun buildRangeSyncSummary(entities: List<String>, retentionMs: Long): SocialRangeSyncSummary =
                db.buildRangeSyncSummary(entities, retentionMs)

            override fun listSocialSyncEntities(): List<String> {
                val acct = db.loadAccount() ?: return emptyList()
                val list = ArrayList<String>()
                list.add(SocialCrypto.normalizeUserMailbox(acct.uid))
                for (f in db.listFriends(acct.uid, includeBlocked = false, includeLeft = false)) {
                    list.add(f.entityId)
                }
                return list
            }
        }

    private fun processIncomingEnvelope(
        appCtx: Context,
        db: SocialDatabase,
        envelope: JSONObject,
        allowFetchDevices: Boolean,
    ) {
        val acct = db.loadAccount() ?: return
        val msgId = envelope.optString("msg_id", "").trim()
        val targetEntity = envelope.optString("target_entity", "").trim()
        val fromUid = envelope.optString("from_uid", "").trim()
        val fromPeer = envelope.optString("from_peer", "").trim()
        val encScheme = envelope.optString("enc_scheme", "").trim()
        val keyEpoch = envelope.optLong("key_epoch", 1L)
        val createdAtMs = envelope.optLong("created_at_ms", 0L)
        val plainSha256 = envelope.optString("plain_sha256", "").trim().lowercase(Locale.ROOT)
        if (msgId.isEmpty() || targetEntity.isEmpty() || fromUid.isEmpty()) return

        val nowMs = System.currentTimeMillis()
        if (createdAtMs <= 0L || createdAtMs > nowMs + MAX_FUTURE_ENVELOPE_SKEW_MS) {
            CatLinkDiagLogger.log("WARN", "SocialSec", "Dropped envelope $msgId with invalid/future created_at_ms=$createdAtMs")
            return
        }

        val senderDeviceId = fromPeer.substringAfter(':', "").trim()
        val selfMailbox = SocialCrypto.normalizeUserMailbox(acct.uid)
        val isAccountSync = targetEntity == selfMailbox || targetEntity == acct.uid

        // Determine expected account Ed25519 public key for sender
        val dmFriend = if (targetEntity.startsWith("dm:")) db.getFriendByEntity(targetEntity, acct.uid) else null
        val expectedAccountEdPk = when {
            fromUid == acct.uid -> {
                if (targetEntity.startsWith("dm:") && dmFriend != null && (dmFriend.blocked || dmFriend.status == "left")) {
                    return
                }
                acct.accountEd25519Pk
            }
            targetEntity.startsWith("dm:") -> {
                val friend = dmFriend
                if (friend == null) {
                    db.savePendingEnvelope(msgId, targetEntity, fromUid, envelope.toString(), "missing_friend")
                    return
                }
                if (friend.blocked || friend.status == "left") return
                if (friend.peerUid != fromUid) {
                    CatLinkDiagLogger.log("WARN", "SocialSec", "Dropped envelope $msgId with mismatched from_uid=$fromUid for $targetEntity")
                    return
                }
                friend.peerEd25519Pk
            }
            else -> return
        }

        // Reject permanently revoked devices before verification
        if (senderDeviceId.isNotEmpty() && db.isDeviceRevoked(fromUid, senderDeviceId)) {
            CatLinkDiagLogger.log("WARN", "SocialSec", "Dropped envelope $msgId from revoked device $fromUid:$senderDeviceId")
            return
        }

        // Resolve & verify sender DeviceCert (embedded or cached)
        var senderDeviceEdPk: String? = null
        val embeddedCertObj = envelope.optJSONObject("sender_device_cert")
        if (embeddedCertObj != null) {
            val cert = DeviceCert.fromJson(embeddedCertObj)
            if (cert != null &&
                cert.uid == fromUid &&
                (senderDeviceId.isEmpty() || cert.deviceId == senderDeviceId) &&
                cert.accountEd25519Pk.equals(expectedAccountEdPk, ignoreCase = true) &&
                !db.isDeviceRevoked(cert.uid, cert.deviceId) &&
                SocialCrypto.verifyDeviceCertJson(embeddedCertObj)
            ) {
                senderDeviceEdPk = cert.deviceEd25519Pk
                db.upsertDevice(
                    SocialDeviceRow(
                        uid = cert.uid,
                        deviceId = cert.deviceId,
                        deviceEd25519Pk = cert.deviceEd25519Pk,
                        label = cert.label,
                        platform = cert.platform,
                        issuedAtMs = cert.issuedAtMs,
                        lastSeenMs = createdAtMs,
                        online = true,
                        revoked = false,
                        certJson = embeddedCertObj.toString(),
                    )
                )
            }
        }
        if (senderDeviceEdPk == null && senderDeviceId.isNotEmpty()) {
            val cachedDev = db.getDevice(fromUid, senderDeviceId)
            if (cachedDev != null && !cachedDev.revoked) {
                senderDeviceEdPk = cachedDev.deviceEd25519Pk
            }
        }
        if (senderDeviceEdPk == null) {
            db.savePendingEnvelope(msgId, targetEntity, fromUid, envelope.toString(), "missing_device_cert")
            if (allowFetchDevices && isConnected()) {
                fetchPeerDevicesAndReplay(appCtx, db, fromUid, expectedAccountEdPk)
            }
            return
        }

        // Resolve epoch key
        val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
        val epochKey: ByteArray? = when {
            isAccountSync && encScheme == SocialCrypto.SCHEME_ACCOUNT_SYNC_V2 -> identity.accountSyncKey
            targetEntity.startsWith("dm:") && encScheme == SocialCrypto.SCHEME_DM_E2EE_V2 -> {
                val friend = dmFriend ?: db.getFriendByEntity(targetEntity, acct.uid)
                if (friend == null || friend.blocked || friend.status == "left") {
                    null
                } else {
                    resolveOrDeriveDmEpochKeyOrNull(db, acct, friend, keyEpoch)
                }
            }
            else -> null
        }
        if (epochKey == null) {
            db.savePendingEnvelope(msgId, targetEntity, fromUid, envelope.toString(), "missing_epoch_key_$keyEpoch")
            return
        }

        val plainObj = try {
            SocialCrypto.decryptSocialEnvelope(envelope, epochKey, senderDeviceEdPk)
        } catch (se: SecurityException) {
            CatLinkDiagLogger.log("WARN", "SocialSec", "Decrypt/verify failed for $msgId: ${se.message}")
            db.savePendingEnvelope(msgId, targetEntity, fromUid, envelope.toString(), "decrypt_failed")
            return
        }

        // Record envelope digest ONLY AFTER Ed25519 signature + AEAD decryption succeeded
        if (plainSha256.length == 64) {
            db.recordEnvelopeDigest(msgId, targetEntity, plainSha256, createdAtMs)
        }
        db.deletePendingEnvelope(msgId)
        if (isAccountSync) {
            handleAccountSyncPlainPayload(appCtx, db, acct, senderDeviceId, plainObj)
        } else {
            handleDmPlainPayload(appCtx, db, acct, envelope, senderDeviceId, plainObj)
        }
    }

    private fun handleAccountSyncPlainPayload(
        appCtx: Context,
        db: SocialDatabase,
        acct: SocialAccountRow,
        senderDeviceId: String,
        plain: JSONObject,
    ) {
        if (senderDeviceId == acct.deviceId) return
        when (plain.optString("op", "")) {
            "sync_read" -> {
                val eid = plain.optString("entity_id", "").trim()
                val rawReadUntil = plain.optLong("read_until_ts_ms", 0L)
                if (eid.isNotEmpty() && rawReadUntil > 0L) {
                    val readUntil = minOf(rawReadUntil, System.currentTimeMillis() + MAX_FUTURE_READ_RECEIPT_SKEW_MS)
                    db.updateFriendReadUntil(eid, readUntil)
                    RelayPushService.clearNotificationsForEntity(appCtx, eid)
                    db.getFriendByEntity(eid, acct.uid)?.let { fresh ->
                        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
                    }
                    RelayPushService.onSocialRealtimeEvent(
                        JSONObject()
                            .put("type", "read_sync")
                            .put(
                                "data",
                                JSONObject()
                                    .put("entity_id", eid)
                                    .put("read_until_ts_ms", readUntil)
                            )
                            .toString(),
                        allowNativeNotify = false,
                    )
                }
            }
            "sync_pref" -> {
                val eid = plain.optString("entity_id", "").trim()
                if (eid.isNotEmpty()) {
                    val muted = if (plain.has("muted") && !plain.isNull("muted")) plain.optBoolean("muted") else null
                    val pinned = if (plain.has("pinned") && !plain.isNull("pinned")) plain.optBoolean("pinned") else null
                    val updatedAt = plain.optLong("updated_at_ms", System.currentTimeMillis())
                    db.updateFriendPref(eid, muted, pinned, updatedAt)
                    db.getFriendByEntity(eid, acct.uid)?.let { fresh ->
                        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
                    }
                }
            }
            "sync_profile" -> {
                val fresh = db.loadAccount() ?: return
                val pver = plain.optInt("profile_ver", 0)
                if (pver > fresh.profileVer) {
                    val nextName = plain.optString("display_name", "").trim().take(32)
                        .ifBlank { fresh.displayName }
                    val nextAvatar = if (plain.has("avatar_webp_b64")) {
                        if (plain.isNull("avatar_webp_b64")) {
                            null
                        } else {
                            val rawAv = plain.optString("avatar_webp_b64", "").trim()
                            if (rawAv.isEmpty()) null else sanitizeAvatarWebpB64(rawAv) ?: fresh.avatarWebpB64
                        }
                    } else {
                        fresh.avatarWebpB64
                    }
                    val updated = fresh.copy(
                        displayName = nextName,
                        avatarWebpB64 = nextAvatar,
                        profileVer = pver,
                        updatedAtMs = System.currentTimeMillis(),
                    )
                    db.saveAccount(updated)
                    emitSocialEventToUi("social_profile_updated", buildIdentityProfileJson(db, updated))
                }
            }
            "sync_friend_book" -> {
                val arr = plain.optJSONArray("friends") ?: return
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val peerUid = item.optString("peer_uid", "").trim()
                    val dmId = try {
                        SocialCrypto.canonicalDmId(acct.uid, peerUid)
                    } catch (_: Throwable) {
                        continue
                    }
                    val edPk = item.optString("ed_pk", "").trim().lowercase(Locale.ROOT)
                    val xPk = item.optString("x_pk", "").trim().lowercase(Locale.ROOT)
                    val updatedAt = item.optLong("updated_at_ms", 0L)
                    if (!SocialCrypto.isHexExact(edPk, 32) || !SocialCrypto.isHexExact(xPk, 32)) continue
                    if (SocialCrypto.deriveUidFromEd25519PkHex(edPk) != peerUid) continue
                    val cur = db.getFriendByEntity(dmId, acct.uid)
                    if (cur != null && cur.updatedAtMs > updatedAt) continue
                    val blocked = item.optBoolean("blocked", cur?.blocked ?: false)
                    val removed = item.optBoolean("removed", false)
                    val nextStatus = when {
                        removed -> "left"
                        blocked -> "blocked"
                        else -> "active"
                    }
                    val aliasVal = if (item.has("alias") && !item.isNull("alias")) {
                        item.optString("alias", "").trim().ifBlank { null }
                    } else if (item.has("alias") && item.isNull("alias")) {
                        null
                    } else {
                        cur?.alias
                    }
                    val nextRow = SocialFriendRow(
                        entityId = dmId,
                        peerUid = peerUid,
                        peerEd25519Pk = edPk,
                        peerX25519Pk = xPk,
                        safetyCode = SocialCrypto.deriveSafetyCodeHex(edPk, xPk),
                        displayName = item.optString("display_name", "").ifBlank { cur?.displayName ?: "好友" },
                        alias = aliasVal,
                        avatarWebpB64 = cur?.avatarWebpB64,
                        profileVer = cur?.profileVer ?: 0,
                        online = cur?.online ?: false,
                        blocked = blocked,
                        muted = cur?.muted ?: false,
                        pinned = cur?.pinned ?: false,
                        status = nextStatus,
                        keyEpoch = cur?.keyEpoch ?: 1L,
                        readUntilTsMs = cur?.readUntilTsMs ?: 0L,
                        lastMessageAtMs = cur?.lastMessageAtMs ?: 0L,
                        lastPreview = cur?.lastPreview ?: "",
                        dmGrantCertJson = cur?.dmGrantCertJson,
                        updatedAtMs = maxOf(updatedAt, System.currentTimeMillis()),
                    )
                    db.upsertFriend(nextRow, acct.uid)
                    if (removed) {
                        emitSocialEventToUi(
                            "social_friend_removed",
                            JSONObject().put("entity_id", dmId).put("peer_uid", peerUid),
                        )
                    } else {
                        val fresh = db.getFriendByEntity(dmId, acct.uid) ?: nextRow
                        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
                    }
                }
            }
            "sync_domain_operator_cert" -> {
                LogicalArrayManager.handleAccountSyncOperatorCert(appCtx, db, acct, plain, wireRef)
            }
            "revoke_domain_operator_cert" -> {
                LogicalArrayManager.handleAccountSyncOperatorRevoke(db, acct, plain)
            }
        }
    }

    private fun handleDmPlainPayload(
        appCtx: Context,
        db: SocialDatabase,
        acct: SocialAccountRow,
        envelope: JSONObject,
        senderDeviceId: String,
        plain: JSONObject,
    ) {
        val msgId = envelope.optString("msg_id", "").trim()
        val dedupeKey = envelope.optString("dedupe_key", msgId).trim()
        val targetEntity = envelope.optString("target_entity", "").trim()
        val fromUid = envelope.optString("from_uid", "").trim()
        val fromPeer = envelope.optString("from_peer", "").trim()
        val fromMachine = envelope.optString("from_machine", "").trim()
        val createdAtMs = envelope.optLong("created_at_ms", System.currentTimeMillis())
        val plainSha256 = envelope.optString("plain_sha256", "").trim().lowercase(Locale.ROOT)
        val isSelf = fromUid == acct.uid
        val op = plain.optString("op", "dm_msg").trim()
        val friend = db.getFriendByEntity(targetEntity, acct.uid)

        when (op) {
            "dm_typing" -> {
                if (!isSelf) {
                    emitSocialEventToUi(
                        "social_presence_updated",
                        JSONObject()
                            .put("peer_uid", fromUid)
                            .put("entity_id", targetEntity)
                            .put("online", true)
                            .put("typing", true)
                            .put("observed_at_ms", System.currentTimeMillis()),
                    )
                }
                return
            }

            "dm_read_receipt" -> {
                val rawReadUntil = plain.optLong("read_until_ts_ms", 0L)
                if (!isSelf && rawReadUntil > 0L) {
                    val readUntil = minOf(rawReadUntil, System.currentTimeMillis() + MAX_FUTURE_READ_RECEIPT_SKEW_MS)
                    val readMsgId = plain.optString("read_msg_id", "").trim()
                    db.markOwnMessagesReadUntil(targetEntity, acct.uid, readUntil)
                    emitSocialEventToUi(
                        "social_read_receipt",
                        JSONObject()
                            .put("entity_id", targetEntity)
                            .put("read_until_ts_ms", readUntil)
                            .put("read_msg_id", if (readMsgId.isNotEmpty()) readMsgId else JSONObject.NULL)
                            .put("is_peer", true),
                    )
                }
                return
            }

            "dm_profile_card" -> {
                if (!isSelf && friend != null) {
                    val pVer = plain.optInt("profile_ver", 0)
                    if (pVer >= friend.profileVer) {
                        val nextName = plain.optString("display_name", "").trim().take(32).ifBlank { friend.displayName }
                        val rawAvatar = if (plain.has("avatar_webp_b64")) {
                            if (plain.isNull("avatar_webp_b64")) {
                                null
                            } else {
                                val raw = plain.optString("avatar_webp_b64", "").trim()
                                if (raw.isEmpty()) {
                                    null
                                } else {
                                    val sanitized = sanitizeAvatarWebpB64(raw)
                                    if (sanitized == null) {
                                        CatLinkDiagLogger.log("WARN", "SocialSec", "Rejected unsafe/oversized peer avatar from $fromUid")
                                        friend.avatarWebpB64
                                    } else {
                                        sanitized
                                    }
                                }
                            }
                        } else {
                            friend.avatarWebpB64
                        }
                        val updated = friend.copy(
                            displayName = nextName,
                            avatarWebpB64 = rawAvatar,
                            profileVer = pVer,
                            updatedAtMs = System.currentTimeMillis(),
                        )
                        db.upsertFriend(updated, acct.uid)
                        val fresh = db.getFriendByEntity(targetEntity, acct.uid) ?: updated
                        emitSocialEventToUi("social_friend_updated", fresh.toApiJson())
                    }
                }
                return
            }

            "dm_recall" -> {
                val targetMsgId = plain.optString("target_msg_id", "").trim()
                if (targetMsgId.isNotEmpty() && db.markMessageRecalled(targetEntity, targetMsgId, fromUid)) {
                    emitSocialEventToUi(
                        "social_message_recalled",
                        JSONObject()
                            .put("entity_id", targetEntity)
                            .put("msg_id", targetMsgId),
                    )
                }
                return
            }
        }

        // Strict inbound persistence op allowlist: only dm_msg / room_msg may be stored as chat messages
        if (op != "dm_msg" && op != "room_msg") {
            CatLinkDiagLogger.log("WARN", "SocialSec", "Ignored unsupported inbound DM op='$op' msgId=$msgId")
            return
        }

        // Standard chat message (dm_msg / room_msg)
        val body = plain.optString("body", "")
        val inReplyTo = plain.optString("in_reply_to", "").trim().takeIf { it.isNotEmpty() && !plain.isNull("in_reply_to") }
        val attachments = plain.optJSONArray("attachments") ?: JSONArray()
        val stickerObj = plain.optJSONObject("sticker")?.let { sanitizeStickerObject(it, strict = false) }
        val senderProfile = plain.optJSONObject("sender_profile")

        if (!isSelf && friend != null && senderProfile != null) {
            val pVer = senderProfile.optInt("profile_ver", 0)
            val pName = senderProfile.optString("name", "").trim().take(32)
            if (pName.isNotEmpty() && pVer >= friend.profileVer && pName != friend.displayName) {
                db.upsertFriend(
                    friend.copy(displayName = pName, profileVer = pVer, updatedAtMs = System.currentTimeMillis()),
                    acct.uid,
                )
            }
        }

        val senderTitle = if (isSelf) {
            acct.displayName
        } else {
            friend?.alias?.takeIf { it.isNotBlank() }
                ?: friend?.displayName?.takeIf { it.isNotBlank() }
                ?: senderProfile?.optString("name", "")?.takeIf { it.isNotBlank() }
                ?: "好友"
        }
        val senderDisplay = JSONObject()
            .put("title", senderTitle)
            .put("host", "catlink_social")
            .put("machine_id", "")

        // Security hardening: never trust remote peer's plaintext `reply_preview` (could spoof owner quotes);
        // derive authoritative reply_preview solely from local decrypted SocialDatabase when `inReplyTo` exists.
        val localReplyPreview = if (inReplyTo != null) {
            db.getMessageById(inReplyTo)
                ?.takeIf { ref -> ref.entityId == targetEntity && !ref.recalled }
                ?.let { ref ->
                    JSONObject()
                        .put("msg_id", ref.msgId)
                        .put("sender_uid", ref.fromUid)
                        .put("excerpt", ref.body.take(120))
                }
        } else {
            null
        }
        val cleanMeta = buildCleanMetaFromPlain(plain, JSONObject(), includePlainReplyPreview = false)
        if (localReplyPreview != null) {
            cleanMeta.put("reply_preview", localReplyPreview)
        }
        val normalizedOrigin = if (isSelf) "human_owner" else "human_peer"

        val row = SocialMessageRow(
            msgId = msgId,
            entityId = targetEntity,
            dedupeKey = dedupeKey,
            fromUid = fromUid,
            fromPeer = fromPeer,
            fromMachine = fromMachine,
            senderDeviceId = senderDeviceId,
            originKind = normalizedOrigin,
            op = op.ifBlank { "dm_msg" },
            body = body,
            inReplyTo = inReplyTo,
            metaJson = cleanMeta.toString(),
            attachmentsJson = attachments.toString(),
            senderDisplayJson = senderDisplay.toString(),
            plainSha256 = plainSha256,
            socialReceipt = if (isSelf) "sent" else "delivered",
            recalled = false,
            createdAtMs = createdAtMs,
            localSeq = 0L,
        )
        val inserted = db.insertOrIgnoreMessage(row)
        if (!inserted) return

        val preview = buildMessagePreviewText(body, stickerObj != null, attachments)
        db.updateFriendLastPreview(targetEntity, createdAtMs, preview)
        if (isSelf) {
            db.updateFriendReadUntil(targetEntity, createdAtMs)
        } else {
            // Send delivery ack stage=2 back to peer
            wireRef?.sendStateTrackUpdate(msgId, targetEntity, fromPeer, 2)
        }

        // Background download & decrypt any CBIN\x02 attachments into filesDir/social-media/
        if (attachments.length() > 0) {
            for (i in 0 until attachments.length()) {
                val att = attachments.optJSONObject(i) ?: continue
                bgExecutor.execute {
                    try {
                        downloadAttachmentToMediaCache(appCtx, db, targetEntity, att)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialMedia", "Background attachment prefetch failed: ${t.message}")
                    }
                }
            }
        }

        val freshFriend = db.getFriendByEntity(targetEntity, acct.uid) ?: friend
        val storedRow = db.getMessageById(msgId) ?: row
        val cleanView = messageRowToCleanView(storedRow, acct, freshFriend)

        val allowNotify = !isSelf && senderDeviceId != acct.deviceId
        RelayPushService.onSocialRealtimeEvent(
            JSONObject().put("type", "message").put("data", cleanView).toString(),
            allowNativeNotify = allowNotify,
        )
        if (freshFriend != null) {
            emitSocialEventToUi("social_friend_updated", freshFriend.toApiJson())
        }
    }

    private fun handleCloudSocialEvent(appCtx: Context, db: SocialDatabase, event: String, data: JSONObject) {
        val acct = db.loadAccount() ?: return
        when (event) {
            "dm_opened" -> {
                val roomId = data.optString("room_id", "").trim()
                val peerUid = data.optString("peer_uid", "").trim()
                val peerEd = data.optString("peer_ed_pk", "").trim().lowercase(Locale.ROOT)
                val peerX = data.optString("peer_x_pk", "").trim().lowercase(Locale.ROOT)
                if (roomId.isEmpty() || peerUid.isEmpty() || peerEd.length != 64 || peerX.length != 64) return
                val friend = ensureFriendFromCloudSummary(db, acct, roomId, peerUid, peerEd, peerX, data)
                wireRef?.updateSubscriptions(add = listOf(roomId))
                emitSocialEventToUi("social_friend_updated", friend.toApiJson())
                replayPendingEnvelopesForEntity(appCtx, db, roomId)
            }

            "rekey_committed" -> {
                val roomId = data.optString("room_id", "").trim()
                val newEpoch = data.optLong("new_epoch", 0L)
                val senderUid = data.optString("sender_uid", "").trim()
                val wrappedObj = data.optJSONObject("wrapped_key") ?: return
                val wrapped = KeyWrapV2.fromJson(wrappedObj) ?: return
                if (roomId.isEmpty() || newEpoch <= 1L || wrapped.recipientUid != acct.uid) return
                val friend = db.getFriendByEntity(roomId, acct.uid) ?: return
                val senderDevices = db.listDevices(senderUid).filter { !it.revoked }
                val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
                var unwrapped: ByteArray? = null
                for (dev in senderDevices) {
                    try {
                        unwrapped = SocialCrypto.unwrapEpochKeyV2(
                            wrapped = wrapped,
                            recipientX25519Sk = identity.x25519Sk,
                            recipientX25519PkHex = identity.x25519PkHex,
                            senderDeviceEd25519PkHex = dev.deviceEd25519Pk,
                        )
                        break
                    } catch (_: Throwable) {
                    }
                }
                if (unwrapped != null) {
                    db.saveEpochKey(roomId, newEpoch, unwrapped)
                    db.updateFriendKeyEpoch(roomId, newEpoch)
                    replayPendingEnvelopesForEntity(appCtx, db, roomId)
                } else if (isConnected()) {
                    fetchPeerDevicesAndReplay(appCtx, db, senderUid, friend.peerEd25519Pk)
                }
            }

            "device_revoked" -> {
                val uid = data.optString("uid", "").trim()
                val deviceId = data.optString("device_id", "").trim()
                val revokedAtMs = data.optLong("revoked_at_ms", System.currentTimeMillis())
                val sigHex = data.optString("owner_sig_hex", "").trim()
                if (uid.isEmpty() || deviceId.isEmpty() || sigHex.length != 128) return
                val acctEdPk = if (uid == acct.uid) acct.accountEd25519Pk else db.getFriendByPeerUid(uid, acct.uid)?.peerEd25519Pk
                if (acctEdPk != null) {
                    val notice = DeviceRevocationNotice(2, uid, deviceId, revokedAtMs, sigHex)
                    if (SocialCrypto.verifyDeviceRevocationNotice(notice, acctEdPk)) {
                        db.recordRevokedDevice(uid, deviceId, revokedAtMs, sigHex)
                        emitSocialEventToUi("social_device_revoked", data)
                        if (uid == acct.uid && deviceId == acct.deviceId) {
                            wireRef?.stop()
                        }
                    }
                }
            }

            "recovery_enroll_alert", "quota_warning", "room_updated" -> {
                val uiType = if (event == "room_updated") "social_room_updated" else event
                emitSocialEventToUi(uiType, data)
            }
        }
    }

    // ---- Helpers ----

    private fun createAndPersistAccount(
        db: SocialDatabase,
        masterSeed32: ByteArray,
        displayName: String,
        deviceLabel: String,
        role: String,
        pendingAdmissionCardB64: String?,
        pendingEnrollToken: String?,
        pendingRecoveryEnroll: Boolean,
    ): SocialAccountRow {
        val identity = SocialCrypto.deriveAccountIdentity(masterSeed32)
        val deviceSeed = SocialCrypto.randomBytes(32)
        val devicePkHex = SocialCrypto.toHex(SocialCrypto.ed25519PublicFromSeed(deviceSeed))
        val deviceId = "d_${SocialCrypto.toHex(SocialCrypto.randomBytes(8))}"
        val nowMs = System.currentTimeMillis()
        val cert = SocialCrypto.signDeviceCert(
            accountIdentity = identity,
            deviceId = deviceId,
            deviceEd25519PkHex = devicePkHex,
            label = deviceLabel,
            platform = "android",
            issuedAtMs = nowMs,
        )
        val row = SocialAccountRow(
            uid = identity.uid,
            safetyCode = identity.safetyCode,
            deviceId = deviceId,
            deviceLabel = deviceLabel,
            role = role,
            displayName = displayName,
            avatarWebpB64 = null,
            profileVer = 1,
            accountEd25519Pk = identity.ed25519PkHex,
            accountX25519Pk = identity.x25519PkHex,
            deviceEd25519Pk = devicePkHex,
            wrappedMasterSeed = db.protector.wrap(masterSeed32, "account_master_seed"),
            wrappedDeviceSeed = db.protector.wrap(deviceSeed, "device_ed25519_seed"),
            deviceCertJson = cert.toJson().toString(),
            accountCertJson = null,
            pendingAdmissionCardB64 = pendingAdmissionCardB64,
            pendingEnrollToken = pendingEnrollToken,
            pendingRecoveryEnroll = pendingRecoveryEnroll,
            allowDirectAdd = true,
            showOnlinePresence = true,
            sendReadReceipts = true,
            minCardVer = 1,
            cardVer = 1,
            updatedAtMs = nowMs,
        )
        db.saveAccount(row)
        db.upsertDevice(
            SocialDeviceRow(
                uid = identity.uid,
                deviceId = deviceId,
                deviceEd25519Pk = devicePkHex,
                label = deviceLabel,
                platform = "android",
                issuedAtMs = nowMs,
                lastSeenMs = nowMs,
                online = true,
                revoked = false,
                certJson = cert.toJson().toString(),
            )
        )
        cachedDeviceId = deviceId
        cachedUid = identity.uid
        return row
    }

    private fun buildAuthCredentials(appCtx: Context, db: SocialDatabase): SocialAuthCredentials? {
        val acct = db.loadAccount() ?: return null
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val isOwnerDual = connCfg.clusterSecret.isNotBlank()
        val cert = DeviceCert.fromJson(JSONObject(acct.deviceCertJson)) ?: return null
        val masterSeed = db.unwrapMasterSeed(acct)
        val identity = SocialCrypto.deriveAccountIdentity(masterSeed)
        val deviceSeed = db.unwrapDeviceSeed(acct)
        val acctCertJson = acct.accountCertJson?.takeIf { it.isNotBlank() }?.let {
            try {
                JSONObject(it)
            } catch (_: Throwable) {
                null
            }
        }
        val baseCreds = SocialAuthCredentials(
            authMode = if (isOwnerDual) "owner_dual_v2" else "user_ed25519_v2",
            clusterSecret = if (isOwnerDual) connCfg.clusterSecret else "",
            ownerPeerId = if (isOwnerDual) "P_owner_android_s_${acct.deviceId.takeLast(6)}" else "",
            uid = acct.uid,
            deviceId = acct.deviceId,
            deviceEd25519Seed = deviceSeed,
            accountEd25519Seed = identity.ed25519Seed,
            deviceCert = cert,
            accountCertJson = acctCertJson,
            admissionCardB64 = acct.pendingAdmissionCardB64,
            deviceEnrollToken = acct.pendingEnrollToken,
            recoveryEnroll = acct.pendingRecoveryEnroll,
            pinnedTopologyEd25519PkHex = db.getPinnedTopologyPkHex().orEmpty(),
        )
        return LogicalArrayManager.enrichAuthCredentials(db, acct, connCfg, baseCreds)
    }

    private fun resolveEffectiveRelays(db: SocialDatabase, connCfg: ConnectionConfig): List<SocialRelayEndpoint> {
        val fromCfg = ArrayList<SocialRelayEndpoint>()
        for ((idx, ep) in connCfg.cloudRpcEndpoints().withIndex()) {
            try {
                val uri = URI(ep.url)
                val host = uri.host?.trim().orEmpty()
                val port = if (uri.port > 0) uri.port else 443
                val cert = ConnectionConfig.normalizeSha256(ep.certSha256)
                val nodeId = ep.nodeId.trim().ifBlank { "cloud-node-${idx + 1}" }
                val sni = ep.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                if (host.isNotEmpty() && cert.length == 64) {
                    fromCfg.add(SocialRelayEndpoint(nodeId, host, port, cert, sni))
                }
            } catch (_: Throwable) {
            }
        }
        val existing = db.listRelays()
        val plan = SocialRelayDeduper.planMerge(existingRelays = existing, configRelays = fromCfg)
        if (plan.staleNodeIdsToDelete.isNotEmpty()) {
            CatLinkDiagLogger.log(
                "INFO",
                "SocialMgr",
                "Purging shadowed synthetic relay rows: ${plan.staleNodeIdsToDelete.joinToString(",")}"
            )
            db.deleteRelays(plan.staleNodeIdsToDelete)
        }
        if (plan.toUpsert.isNotEmpty()) {
            db.upsertRelays(plan.toUpsert, replaceActiveSet = false)
        }
        return plan.effectiveRelays
    }

    private fun buildIdentityProfileJson(db: SocialDatabase, acct: SocialAccountRow): JSONObject {
        val devicesArr = JSONArray()
        for (d in db.listDevices(acct.uid)) {
            devicesArr.put(d.toApiJson(acct.deviceId))
        }
        val connNodes = connectedNodeIds()
        val connRelaysArr = JSONArray().apply { connNodes.forEach { put(it) } }
        val avatarUrl = acct.avatarWebpB64?.takeIf { it.isNotBlank() }?.let {
            if (it.startsWith("data:")) it else "data:image/webp;base64,$it"
        }
        return JSONObject()
            .put("initialized", true)
            .put("uid", acct.uid)
            .put("safety_code", acct.safetyCode)
            .put("device_id", acct.deviceId)
            .put("display_name", acct.displayName)
            .put("avatar_webp_b64", acct.avatarWebpB64 ?: JSONObject.NULL)
            .put("avatar_url", avatarUrl ?: JSONObject.NULL)
            .put("ed25519_pk", acct.accountEd25519Pk)
            .put("x25519_pk", acct.accountX25519Pk)
            .put("role", acct.role)
            .put("social_connected", connNodes.isNotEmpty())
            .put("connected_relays", connRelaysArr)
            .put(
                "settings",
                JSONObject()
                    .put("allow_direct_add", acct.allowDirectAdd)
                    .put("show_online_presence", acct.showOnlinePresence)
                    .put("send_read_receipts", acct.sendReadReceipts)
                    .put("min_card_ver", acct.minCardVer),
            )
            .put("devices", devicesArr)
    }

    private fun ensureFriendFromCloudSummary(
        db: SocialDatabase,
        acct: SocialAccountRow,
        roomId: String,
        peerUid: String,
        peerEdPk: String,
        peerXPk: String,
        metaObj: JSONObject,
    ): SocialFriendRow {
        val canonicalRoomId = SocialCrypto.canonicalDmId(acct.uid, peerUid)
        if (roomId != canonicalRoomId) {
            throw SecurityException("CLOUD_DM_ROOM_MISMATCH: expected $canonicalRoomId got $roomId")
        }
        val normEdPk = peerEdPk.trim().lowercase(Locale.ROOT)
        val normXPk = peerXPk.trim().lowercase(Locale.ROOT)
        if (!SocialCrypto.isHexExact(normEdPk, 32) || !SocialCrypto.isHexExact(normXPk, 32)) {
            throw SecurityException("CLOUD_DM_PUBKEY_INVALID: peer pubkeys must be 64-hex")
        }
        if (SocialCrypto.deriveUidFromEd25519PkHex(normEdPk) != peerUid) {
            throw SecurityException("CLOUD_DM_UID_MISMATCH: peer_ed_pk does not derive peer_uid=$peerUid")
        }
        val existing = db.getFriendByEntity(canonicalRoomId, acct.uid)
        // Never allow cloud summaries to overwrite locally pinned peer public keys
        val pinnedEdPk = if (existing != null) {
            if (!existing.peerEd25519Pk.equals(normEdPk, ignoreCase = true) ||
                !existing.peerX25519Pk.equals(normXPk, ignoreCase = true)
            ) {
                CatLinkDiagLogger.log("WARN", "SocialSec", "Blocked cloud key override for existing friend $peerUid")
                return existing
            }
            existing.peerEd25519Pk
        } else {
            normEdPk
        }
        val pinnedXPk = existing?.peerX25519Pk ?: normXPk
        val nowMs = System.currentTimeMillis()
        val keyEpoch = maxOf(existing?.keyEpoch ?: 1L, metaObj.optLong("key_epoch", 1L))
        val peerName = metaObj.optString("peer_name", "").trim()
            .ifBlank { existing?.displayName.orEmpty() }
            .ifBlank { "好友 · ${peerUid.removePrefix("u_").take(6).uppercase(Locale.ROOT)}" }
        val row = SocialFriendRow(
            entityId = canonicalRoomId,
            peerUid = peerUid,
            peerEd25519Pk = pinnedEdPk,
            peerX25519Pk = pinnedXPk,
            safetyCode = SocialCrypto.deriveSafetyCodeHex(pinnedEdPk, pinnedXPk),
            displayName = peerName,
            alias = existing?.alias,
            avatarWebpB64 = existing?.avatarWebpB64,
            profileVer = existing?.profileVer ?: 0,
            online = existing?.online ?: false,
            blocked = metaObj.optBoolean("blocked", existing?.blocked ?: false),
            muted = existing?.muted ?: false,
            pinned = existing?.pinned ?: false,
            status = metaObj.optString("status", existing?.status ?: "active").ifBlank { "active" },
            keyEpoch = keyEpoch,
            readUntilTsMs = existing?.readUntilTsMs ?: 0L,
            lastMessageAtMs = existing?.lastMessageAtMs ?: nowMs,
            lastPreview = existing?.lastPreview ?: "",
            dmGrantCertJson = existing?.dmGrantCertJson,
            updatedAtMs = nowMs,
            unreadCount = existing?.unreadCount ?: 0,
        )
        db.upsertFriend(row, acct.uid)
        if (db.loadEpochKey(canonicalRoomId, 1L) == null) {
            val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
            val rootKey = SocialCrypto.deriveDmRootKey(
                selfX25519Sk = identity.x25519Sk,
                peerX25519Pk = SocialCrypto.fromHexExact(pinnedXPk, 32, "peer_x_pk"),
                selfUid = acct.uid,
                peerUid = peerUid,
                selfX25519Pk = identity.x25519Pk,
            )
            db.saveEpochKey(canonicalRoomId, 1L, rootKey)
        }
        return db.getFriendByEntity(canonicalRoomId, acct.uid) ?: row
    }

    private fun resolveOrDeriveDmEpochKey(
        db: SocialDatabase,
        acct: SocialAccountRow,
        friend: SocialFriendRow,
        keyEpoch: Long,
    ): ByteArray = resolveOrDeriveDmEpochKeyOrNull(db, acct, friend, keyEpoch)
        ?: throw IllegalStateException("缺少会话 ${friend.entityId} 的密钥版本 epoch=$keyEpoch")

    private fun resolveOrDeriveDmEpochKeyOrNull(
        db: SocialDatabase,
        acct: SocialAccountRow,
        friend: SocialFriendRow,
        keyEpoch: Long,
    ): ByteArray? {
        db.loadEpochKey(friend.entityId, keyEpoch)?.let { return it }
        if (keyEpoch == 1L) {
            val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
            val rootKey = SocialCrypto.deriveDmRootKey(
                selfX25519Sk = identity.x25519Sk,
                peerX25519Pk = SocialCrypto.fromHexExact(friend.peerX25519Pk, 32, "peer_x_pk"),
                selfUid = acct.uid,
                peerUid = friend.peerUid,
                selfX25519Pk = identity.x25519Pk,
            )
            db.saveEpochKey(friend.entityId, 1L, rootKey)
            return rootKey
        }
        return null
    }

    private fun sendAccountSyncPayload(db: SocialDatabase, acct: SocialAccountRow, payload: JSONObject) {
        val wire = wireRef ?: return
        if (!wire.isConnected()) return
        val identity = SocialCrypto.deriveAccountIdentity(db.unwrapMasterSeed(acct))
        val deviceSeed = db.unwrapDeviceSeed(acct)
        val deviceCert = DeviceCert.fromJson(JSONObject(acct.deviceCertJson)) ?: return
        val nowMs = System.currentTimeMillis()
        val msgId = "sync_${nowMs}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val mailbox = SocialCrypto.normalizeUserMailbox(acct.uid)
        val enc = SocialCrypto.encryptSocialEnvelope(
            encScheme = SocialCrypto.SCHEME_ACCOUNT_SYNC_V2,
            epochKey32 = identity.accountSyncKey,
            keyEpoch = 1L,
            msgId = msgId,
            dedupeKey = "dedupe_$msgId",
            fromUid = acct.uid,
            fromPeer = "${acct.uid}:${acct.deviceId}",
            fromMachine = "android",
            targetEntity = mailbox,
            originKind = "account_sync",
            createdAtMs = nowMs,
            plainPayloadJson = payload.toString(),
            deviceEd25519Seed = deviceSeed,
            senderDeviceCert = deviceCert,
        )
        db.recordEnvelopeDigest(msgId, mailbox, enc.cipherSha256, nowMs)
        wire.sendSocialEnvelope(enc.envelope, fanoutAllNodes = true, timeoutMs = 10_000L)
    }

    private fun sendAccountSyncFriendBook(db: SocialDatabase, acct: SocialAccountRow) {
        val friendsArr = JSONArray()
        for (f in db.listFriends(acct.uid, includeBlocked = true, includeLeft = true)) {
            friendsArr.put(
                JSONObject()
                    .put("peer_uid", f.peerUid)
                    .put("dm_id", f.entityId)
                    .put("ed_pk", f.peerEd25519Pk)
                    .put("x_pk", f.peerX25519Pk)
                    .put("alias", f.alias ?: JSONObject.NULL)
                    .put("display_name", f.displayName)
                    .put("blocked", f.blocked)
                    .put("removed", f.status == "left")
                    .put("updated_at_ms", f.updatedAtMs)
            )
        }
        sendAccountSyncPayload(
            db,
            acct,
            JSONObject()
                .put("v", 2)
                .put("op", "sync_friend_book")
                .put("friends", friendsArr),
        )
    }

    private fun sendProfileCardToFriend(db: SocialDatabase, acct: SocialAccountRow, friend: SocialFriendRow) {
        val payload = JSONObject()
            .put("v", 2)
            .put("op", "dm_profile_card")
            .put("profile_ver", acct.profileVer)
            .put("display_name", acct.displayName)
            .put("avatar_webp_b64", acct.avatarWebpB64 ?: JSONObject.NULL)
        sendControlDmPayload(db, acct, friend, payload)
    }

    private fun sendControlDmPayload(
        db: SocialDatabase,
        acct: SocialAccountRow,
        friend: SocialFriendRow,
        payload: JSONObject,
    ) {
        val wire = wireRef ?: return
        if (!wire.isConnected()) return
        val epochKey = resolveOrDeriveDmEpochKey(db, acct, friend, friend.keyEpoch)
        val deviceSeed = db.unwrapDeviceSeed(acct)
        val deviceCert = DeviceCert.fromJson(JSONObject(acct.deviceCertJson)) ?: return
        val nowMs = System.currentTimeMillis()
        val msgId = "ctl_${nowMs}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val enc = SocialCrypto.encryptSocialEnvelope(
            encScheme = SocialCrypto.SCHEME_DM_E2EE_V2,
            epochKey32 = epochKey,
            keyEpoch = friend.keyEpoch,
            msgId = msgId,
            dedupeKey = "dedupe_$msgId",
            fromUid = acct.uid,
            fromPeer = "${acct.uid}:${acct.deviceId}",
            fromMachine = "android",
            targetEntity = friend.entityId,
            originKind = "human_peer",
            createdAtMs = nowMs,
            plainPayloadJson = payload.toString(),
            deviceEd25519Seed = deviceSeed,
            senderDeviceCert = deviceCert,
        )
        db.recordEnvelopeDigest(msgId, friend.entityId, enc.cipherSha256, nowMs)
        wire.sendSocialEnvelope(enc.envelope, fanoutAllNodes = true, timeoutMs = 10_000L)
    }

    private fun fetchPeerDevicesAndReplay(
        appCtx: Context,
        db: SocialDatabase,
        targetUid: String,
        expectedAccountEdPk: String,
    ) {
        val wire = wireRef ?: return
        try {
            val res = wire.sendSocialControl(
                action = "get_peer_devices",
                params = JSONObject().put("target_uid", targetUid),
                timeoutMs = 10_000L,
            )
            val revokedArr = res.optJSONArray("revoked_devices")
            if (revokedArr != null) {
                for (i in 0 until revokedArr.length()) {
                    val rv = revokedArr.optJSONObject(i) ?: continue
                    val devId = rv.optString("device_id", "").trim()
                    val ts = rv.optLong("revoked_at_ms", 0L)
                    val sig = rv.optString("owner_sig_hex", "").trim()
                    if (devId.isNotEmpty() && sig.length == 128) {
                        val notice = DeviceRevocationNotice(2, targetUid, devId, ts, sig)
                        if (SocialCrypto.verifyDeviceRevocationNotice(notice, expectedAccountEdPk)) {
                            db.recordRevokedDevice(targetUid, devId, ts, sig)
                        }
                    }
                }
            }
            val devsArr = res.optJSONArray("devices")
            if (devsArr != null) {
                for (i in 0 until devsArr.length()) {
                    val certObj = devsArr.optJSONObject(i) ?: continue
                    val cert = DeviceCert.fromJson(certObj) ?: continue
                    if (cert.uid == targetUid &&
                        cert.accountEd25519Pk.equals(expectedAccountEdPk, ignoreCase = true) &&
                        !db.isDeviceRevoked(cert.uid, cert.deviceId) &&
                        SocialCrypto.verifyDeviceCertJson(certObj)
                    ) {
                        db.upsertDevice(
                            SocialDeviceRow(
                                uid = cert.uid,
                                deviceId = cert.deviceId,
                                deviceEd25519Pk = cert.deviceEd25519Pk,
                                label = cert.label,
                                platform = cert.platform,
                                issuedAtMs = cert.issuedAtMs,
                                lastSeenMs = System.currentTimeMillis(),
                                online = false,
                                revoked = false,
                                certJson = certObj.toString(),
                            )
                        )
                    }
                }
            }
            for (pending in db.listPendingEnvelopesForSender(targetUid)) {
                try {
                    processIncomingEnvelope(appCtx, db, JSONObject(pending.envelopeJson), allowFetchDevices = false)
                } catch (_: Throwable) {
                }
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "SocialMgr", "get_peer_devices($targetUid) failed: ${t.message}")
        }
    }

    private fun replayPendingEnvelopesForEntity(appCtx: Context, db: SocialDatabase, entityId: String) {
        for (pending in db.listPendingEnvelopesForEntity(entityId)) {
            try {
                processIncomingEnvelope(appCtx, db, JSONObject(pending.envelopeJson), allowFetchDevices = true)
            } catch (_: Throwable) {
            }
        }
    }

    private fun uploadSingleSocialAttachment(
        appCtx: Context,
        db: SocialDatabase,
        wire: SocialWireClient,
        targetEntity: String,
        item: JSONObject,
        mediaDir: File,
    ): JSONObject {
        val name = item.optString("name", "file.bin").ifBlank { "file.bin" }
        val mime = item.optString("mime", item.optString("mime_type", "application/octet-stream"))
            .ifBlank { "application/octet-stream" }
        val kind = item.optString("kind", inferAttachmentKind(mime)).ifBlank { inferAttachmentKind(mime) }
        val fileKey = SocialCrypto.randomBytes(32)
        val baseNonce = SocialCrypto.randomBytes(12)

        val rawBytes: ByteArray?
        val sourceFile: File?
        val dataB64 = item.optString("data_b64", "").trim()
        val localPath = item.optString("local_path", item.optString("file_path", "")).trim()
        if (dataB64.isNotEmpty()) {
            rawBytes = Base64.getDecoder().decode(dataB64.substringAfter("base64,"))
            sourceFile = null
        } else if (localPath.isNotEmpty()) {
            val f = File(localPath).canonicalFile
            val allowedHyphenPrefix = File(appCtx.cacheDir, "shared-inbox").canonicalFile.path + File.separator
            val allowedUnderscorePrefix = File(appCtx.cacheDir, "shared_inbox").canonicalFile.path + File.separator
            if (!f.path.startsWith(allowedHyphenPrefix) && !f.path.startsWith(allowedUnderscorePrefix)) {
                throw SecurityException("ATTACHMENT_LOCAL_PATH_FORBIDDEN: 仅允许上传 shared-inbox 暂存文件或 data_b64")
            }
            if (!f.isFile) throw IllegalArgumentException("附件本地文件不存在")
            sourceFile = f
            rawBytes = null
        } else {
            throw IllegalArgumentException("社交附件缺少 data_b64")
        }

        val plainLen = sourceFile?.length() ?: rawBytes!!.size.toLong()
        val uploaded = if (sourceFile != null) {
            FileInputStream(sourceFile).use { fis ->
                wire.uploadSocialBundle(targetEntity, fis, plainLen, fileKey, baseNonce, appCtx.cacheDir)
            }
        } else {
            ByteArrayInputStream(rawBytes!!).use { bis ->
                wire.uploadSocialBundle(targetEntity, bis, plainLen, fileKey, baseNonce, appCtx.cacheDir)
            }
        }

        // Persist decrypted local copy immediately under filesDir/social-media/<bundle_id>
        val cachedFile = File(mediaDir, uploaded.bundleId)
        if (sourceFile != null) {
            sourceFile.copyTo(cachedFile, overwrite = true)
        } else {
            cachedFile.writeBytes(rawBytes!!)
        }
        db.saveMediaCache(
            SocialMediaCacheRow(
                bundleId = uploaded.bundleId,
                entityId = targetEntity,
                fileName = name,
                mimeType = mime,
                bytes = plainLen,
                plainSha256 = uploaded.plainSha256,
                localPath = cachedFile.absolutePath,
                createdAtMs = System.currentTimeMillis(),
            )
        )

        return JSONObject()
            .put("att_id", "att_${UUID.randomUUID().toString().replace("-", "").take(8)}")
            .put("kind", kind)
            .put("bundle_id", uploaded.bundleId)
            .put("node_id", uploaded.nodeId)
            .put("file_key_b64", Base64.getEncoder().encodeToString(fileKey))
            .put("base_nonce_hex", SocialCrypto.toHex(baseNonce))
            .put("plain_sha256", uploaded.plainSha256)
            .put("bundle_sha256", uploaded.bundleSha256)
            .put("name", name)
            .put("mime", mime)
            .put("bytes", plainLen)
            .apply {
                if (item.has("width") && !item.isNull("width")) put("width", item.optInt("width"))
                if (item.has("height") && !item.isNull("height")) put("height", item.optInt("height"))
                if (item.has("duration_ms") && !item.isNull("duration_ms")) put("duration_ms", item.optLong("duration_ms"))
                if (item.has("thumb_webp_b64") && !item.isNull("thumb_webp_b64")) {
                    put("thumb_webp_b64", item.optString("thumb_webp_b64"))
                }
            }
    }

    private fun downloadAttachmentToMediaCache(
        appCtx: Context,
        db: SocialDatabase,
        entityId: String,
        attObj: JSONObject,
    ) {
        val bundleId = attObj.optString("bundle_id", "").trim()
        if (bundleId.isEmpty() || !SAFE_BUNDLE_ID_RE.matches(bundleId)) {
            throw IllegalArgumentException("SOCIAL_ATTACHMENT_INVALID: invalid bundle_id")
        }
        val destFile = resolveSafeMediaTargetFile(appCtx, bundleId)
        if (destFile.isFile && destFile.length() > 0L) return

        val fileKeyB64 = attObj.optString("file_key_b64", "").trim()
        if (fileKeyB64.isEmpty()) {
            throw SecurityException("SOCIAL_ATTACHMENT_INVALID: missing file_key_b64")
        }
        val fileKey = try {
            Base64.getDecoder().decode(fileKeyB64)
        } catch (e: Throwable) {
            throw SecurityException("SOCIAL_ATTACHMENT_INVALID: malformed file_key_b64", e)
        }
        if (fileKey.size != 32) {
            throw SecurityException("SOCIAL_ATTACHMENT_INVALID: file_key must be 32 bytes")
        }
        val baseNonceHex = attObj.optString("base_nonce_hex", "").trim().lowercase(Locale.ROOT)
        SocialCrypto.fromHexExact(baseNonceHex, 12, "base_nonce_hex")
        val bundleSha = attObj.optString("bundle_sha256", "").trim().lowercase(Locale.ROOT)
        SocialCrypto.fromHexExact(bundleSha, 32, "bundle_sha256")
        val plainSha = attObj.optString("plain_sha256", "").trim().lowercase(Locale.ROOT)
        SocialCrypto.fromHexExact(plainSha, 32, "plain_sha256")
        val nodeId = attObj.optString("node_id", "").trim().takeIf { it.isNotEmpty() }
        val wire = wireRef ?: throw IllegalStateException("社交云通道未初始化")

        val stats = wire.downloadSocialBundle(
            bundleId = bundleId,
            preferredNodeId = nodeId,
            fileKey32 = fileKey,
            expectedBaseNonceHex = baseNonceHex,
            expectedBundleSha256 = bundleSha,
            expectedPlainSha256 = plainSha,
            destPlainFile = destFile,
            tempDir = appCtx.cacheDir,
        )
        db.saveMediaCache(
            SocialMediaCacheRow(
                bundleId = bundleId,
                entityId = entityId,
                fileName = attObj.optString("name", bundleId).ifBlank { bundleId },
                mimeType = attObj.optString("mime", "application/octet-stream").ifBlank { "application/octet-stream" },
                bytes = stats.plainTotalBytes,
                plainSha256 = stats.plainSha256,
                localPath = destFile.absolutePath,
                createdAtMs = System.currentTimeMillis(),
            )
        )
    }

    private fun sanitizeAvatarWebpB64(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val lower = trimmed.lowercase(Locale.ROOT)
        if (lower.startsWith("data:")) {
            if (lower.contains("svg") || lower.contains("html") || lower.contains("xml") || lower.contains("javascript")) {
                return null
            }
            if (!SAFE_IMAGE_DATA_URL_PREFIX_RE.containsMatchIn(trimmed)) {
                return null
            }
        }
        val b64 = if (lower.startsWith("data:")) {
            trimmed.substringAfter("base64,", "")
        } else {
            trimmed
        }.replace(Regex("\\s+"), "")
        if (b64.isEmpty() || b64.length > (MAX_AVATAR_BYTES * 4) / 3 + 32) {
            return null
        }
        val decoded = try {
            Base64.getDecoder().decode(b64)
        } catch (_: Throwable) {
            return null
        }
        if (decoded.isEmpty() || decoded.size > MAX_AVATAR_BYTES) return null
        val sniffLen = minOf(decoded.size, 96)
        val sniff = String(decoded, 0, sniffLen, Charsets.ISO_8859_1)
        if (DANGEROUS_MEDIA_SNIFF_RE.containsMatchIn(sniff)) return null
        return b64
    }

    private fun sanitizeStickerObject(raw: JSONObject, strict: Boolean): JSONObject? {
        val dataUrl = raw.optString("data_url", "").trim()
        if (dataUrl.length > MAX_STICKER_B64_CHARS) {
            if (strict) throw IllegalArgumentException("内联表情包大小超过 32 KiB 限制")
            return null
        }
        if (dataUrl.isNotEmpty()) {
            val lower = dataUrl.lowercase(Locale.ROOT)
            if (!SAFE_IMAGE_DATA_URL_PREFIX_RE.containsMatchIn(dataUrl) ||
                lower.contains("svg") ||
                lower.contains("html") ||
                lower.contains("xml") ||
                lower.contains("javascript")
            ) {
                if (strict) throw SecurityException("STICKER_MEDIA_UNSAFE: 仅允许安全位图表情包 DataURL")
                return null
            }
        }
        val clean = JSONObject()
        val id = raw.optString("id", "").trim().take(64)
        val label = raw.optString("label", "").trim().take(64)
        if (id.isNotEmpty()) clean.put("id", id)
        if (label.isNotEmpty()) clean.put("label", label)
        if (dataUrl.isNotEmpty()) clean.put("data_url", dataUrl)
        return if (clean.length() > 0) clean else null
    }

    private fun sanitizeVoiceMetaObject(raw: JSONObject): JSONObject? {
        val clean = JSONObject()
        if (raw.has("duration_ms") && !raw.isNull("duration_ms")) {
            clean.put("duration_ms", raw.optLong("duration_ms", 0L).coerceAtLeast(0L))
        }
        val mime = raw.optString("mime_type", "").trim()
        if (mime.isNotEmpty() && SAFE_AUDIO_MIME_RE.matches(mime.lowercase(Locale.ROOT))) {
            clean.put("mime_type", mime.lowercase(Locale.ROOT))
        }
        val fileId = raw.optString("file_id", "").trim()
        if (fileId.isNotEmpty() && SAFE_BUNDLE_ID_RE.matches(fileId)) {
            clean.put("file_id", fileId)
        }
        val url = raw.optString("url", "").trim()
        if (url.startsWith(SOCIAL_MEDIA_ORIGIN_URL)) {
            clean.put("url", url)
        }
        raw.optJSONArray("waveform")?.let { wf ->
            val capped = JSONArray()
            for (i in 0 until minOf(wf.length(), 128)) {
                capped.put(wf.optDouble(i, 0.0).coerceIn(0.0, 1.0))
            }
            clean.put("waveform", capped)
        }
        return if (clean.length() > 0) clean else null
    }

    private fun buildCleanMetaFromPlain(
        plain: JSONObject,
        extraMeta: JSONObject,
        includePlainReplyPreview: Boolean = true,
    ): JSONObject {
        val out = JSONObject()
        // Allowlist only safe UI metadata keys (never forward arbitrary/internal keys like context_refs)
        extraMeta.optJSONObject("sticker")?.let { sanitizeStickerObject(it, strict = false) }?.let {
            out.put("sticker", it)
        }
        extraMeta.optJSONObject("voice")?.let { sanitizeVoiceMetaObject(it) }?.let {
            out.put("voice", it)
        }
        if (includePlainReplyPreview) {
            plain.optJSONObject("reply_preview")?.let { out.put("reply_preview", it) }
        }
        plain.optJSONObject("sticker")?.let { sanitizeStickerObject(it, strict = false) }?.let {
            out.put("sticker", it)
        }
        val rawAtts = plain.optJSONArray("attachments")
        if (rawAtts != null && rawAtts.length() > 0) {
            val uiAtts = JSONArray()
            for (i in 0 until rawAtts.length()) {
                val a = rawAtts.optJSONObject(i) ?: continue
                val bundleId = a.optString("bundle_id", "")
                val kind = a.optString("kind", inferAttachmentKind(a.optString("mime", "")))
                val mediaUrl = if (bundleId.isNotEmpty()) "$SOCIAL_MEDIA_ORIGIN_URL$bundleId" else ""
                val uiItem = JSONObject()
                    .put("file_id", bundleId)
                    .put("bundle_id", bundleId)
                    .put("name", a.optString("name", "attachment"))
                    .put("mime_type", a.optString("mime", "application/octet-stream"))
                    .put("bytes", a.optLong("bytes", 0L))
                    .put("sha256", a.optString("plain_sha256", ""))
                    .put("kind", kind)
                    .put("preview_url", mediaUrl)
                    .put("url", mediaUrl)
                if (a.has("duration_ms") && !a.isNull("duration_ms")) {
                    val dur = a.optLong("duration_ms", 0L)
                    uiItem.put("duration_ms", dur)
                    if (kind == "voice" && !out.has("voice")) {
                        out.put(
                            "voice",
                            JSONObject()
                                .put("duration_ms", dur)
                                .put("mime_type", a.optString("mime", "audio/mp4"))
                                .put("file_id", bundleId)
                                .put("url", mediaUrl)
                        )
                    }
                }
                if (a.has("thumb_webp_b64") && !a.isNull("thumb_webp_b64")) {
                    uiItem.put("thumb_webp_b64", a.optString("thumb_webp_b64"))
                }
                uiAtts.put(uiItem)
            }
            out.put("attachments", uiAtts)
        }
        return out
    }

    private fun messageRowToCleanView(
        row: SocialMessageRow,
        acct: SocialAccountRow,
        friend: SocialFriendRow?,
    ): JSONObject {
        val isSelf = row.fromUid == acct.uid
        val originKind = when {
            row.originKind == "agent_in_room" -> "agent_in_room"
            isSelf -> "human_owner"
            else -> "human_peer"
        }
        val metaObj = try {
            JSONObject(row.metaJson)
        } catch (_: Throwable) {
            JSONObject()
        }
        val senderObj = try {
            JSONObject(row.senderDisplayJson)
        } catch (_: Throwable) {
            JSONObject()
        }
        val resolvedTitle = if (isSelf) {
            acct.displayName
        } else {
            friend?.alias?.takeIf { it.isNotBlank() }
                ?: friend?.displayName?.takeIf { it.isNotBlank() }
                ?: senderObj.optString("title", "好友")
        }
        senderObj.put("title", resolvedTitle)
        if (!senderObj.has("host")) senderObj.put("host", "catlink_social")
        senderObj.put("machine_id", "")

        return JSONObject()
            .put("msg_id", row.msgId)
            .put("dedupe_key", row.dedupeKey)
            .put("target_entity", row.entityId)
            .put("from_peer", row.fromPeer)
            .put("from_machine", "")
            .put("origin_kind", originKind)
            .put("is_self", isSelf)
            .put("sender_uid", row.fromUid)
            .put("sender_device_id", row.senderDeviceId)
            .put("social_receipt", row.socialReceipt)
            .put("created_at_ms", row.createdAtMs)
            .put("local_cursor_seq", row.localSeq)
            .put("plain_sha256", row.plainSha256)
            .put("op", row.op)
            .put("recipients", JSONArray().put(row.entityId))
            .put("in_reply_to", row.inReplyTo ?: JSONObject.NULL)
            .put("body", if (row.recalled) "[消息已撤回]" else row.body)
            .put("meta", metaObj)
            .put("bundle_ref", JSONObject.NULL)
            .put("sender_display", senderObj)
            .put("states", JSONArray())
    }

    private fun buildMessagePreviewText(body: String, hasSticker: Boolean, attachments: JSONArray): String {
        val clean = body.trim()
        if (clean.isNotEmpty()) return clean.take(120)
        if (hasSticker) return "[表情包]"
        if (attachments.length() > 0) {
            val firstKind = attachments.optJSONObject(0)?.optString("kind", "file").orEmpty()
            return when (firstKind) {
                "image" -> "[图片]"
                "voice" -> "[语音]"
                "video" -> "[视频]"
                else -> "[文件]"
            }
        }
        return "[新消息]"
    }

    private fun inferAttachmentKind(mime: String): String {
        val m = mime.lowercase(Locale.ROOT)
        return when {
            m.startsWith("image/") -> "image"
            m.startsWith("audio/") -> "voice"
            else -> "file"
        }
    }

    private fun buildSearchSnippet(body: String, query: String): String {
        val idx = body.indexOf(query, ignoreCase = true)
        if (idx < 0) return body.take(120)
        val start = (idx - 24).coerceAtLeast(0)
        val end = (idx + query.length + 60).coerceAtMost(body.length)
        val prefix = if (start > 0) "…" else ""
        val suffix = if (end < body.length) "…" else ""
        return prefix + body.substring(start, end) + suffix
    }

    private fun defaultDeviceLabel(): String {
        val model = Build.MODEL?.trim().orEmpty()
        return model.ifBlank { "Android 设备" }.take(40)
    }

    internal fun onLogicalArrayLeft(appCtx: Context, domainId: String) {
        val ctx = appCtx.applicationContext
        try {
            val db = ensureInitialized(ctx)
            val connCfg = RelayConfigStore(ctx).loadConnectionConfig()
            val wire = wireRef
            if (wire != null) {
                val remainingRelays = resolveEffectiveRelays(db, connCfg)
                if (connCfg.clusterSecret.isBlank() || remainingRelays.isEmpty()) {
                    wire.stop()
                } else {
                    wire.updateRelays(remainingRelays)
                    wire.forceReconnect("array_left_${domainId.take(12)}")
                }
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "SocialMgr", "onLogicalArrayLeft wire cleanup failed: ${t.javaClass.simpleName}")
        }
        try {
            val intent = android.content.Intent(ctx, RelayPushService::class.java).apply {
                action = RelayPushService.ACTION_RELOAD_CONFIG
            }
            ctx.startService(intent)
        } catch (_: Throwable) {
            // Foreground service may not be running in headless/unit-test context
        }
    }

    internal fun getOrCreateAccountForArrayJoin(
        appCtx: Context,
        db: SocialDatabase,
        preferredDisplayName: String,
    ): SocialAccountRow {
        db.loadAccount()?.let { return it }
        val connCfg = RelayConfigStore(appCtx).loadConnectionConfig()
        val isOwner = connCfg.clusterSecret.isNotBlank()
        val name = preferredDisplayName.trim()
            .ifBlank { Build.MODEL?.trim().orEmpty().ifBlank { "CatLink 成员" } }
            .take(32)
        return createAndPersistAccount(
            db = db,
            masterSeed32 = SocialCrypto.randomBytes(32),
            displayName = name,
            deviceLabel = defaultDeviceLabel(),
            role = if (isOwner) "owner" else "friend",
            pendingAdmissionCardB64 = null,
            pendingEnrollToken = null,
            pendingRecoveryEnroll = false,
        )
    }

    internal fun emitLogicalArrayEventToUi(type: String, data: JSONObject) {
        emitSocialEventToUi(type, data)
    }

    private fun emitSocialEventToUi(type: String, data: JSONObject) {
        val raw = JSONObject()
            .put("type", type)
            .put("data", data)
            .toString()
        RelayPushService.onSocialRealtimeEvent(raw, allowNativeNotify = false)
    }
}
