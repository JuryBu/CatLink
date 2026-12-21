package io.github.jurybu.catlink.social

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkRelayCrypto
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import java.util.Locale
import java.util.TreeMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class SocialAccountRow(
    val uid: String,
    val safetyCode: String,
    val deviceId: String,
    val deviceLabel: String,
    val role: String,
    val displayName: String,
    val avatarWebpB64: String?,
    val profileVer: Int,
    val accountEd25519Pk: String,
    val accountX25519Pk: String,
    val deviceEd25519Pk: String,
    val wrappedMasterSeed: String,
    val wrappedDeviceSeed: String,
    val deviceCertJson: String,
    val accountCertJson: String?,
    val pendingAdmissionCardB64: String?,
    val pendingEnrollToken: String?,
    val pendingRecoveryEnroll: Boolean,
    val allowDirectAdd: Boolean,
    val showOnlinePresence: Boolean,
    val sendReadReceipts: Boolean,
    val minCardVer: Int,
    val cardVer: Int,
    val updatedAtMs: Long,
)

data class SocialFriendRow(
    val entityId: String,
    val peerUid: String,
    val peerEd25519Pk: String,
    val peerX25519Pk: String,
    val safetyCode: String,
    val displayName: String,
    val alias: String?,
    val avatarWebpB64: String?,
    val profileVer: Int,
    val online: Boolean,
    val blocked: Boolean,
    val muted: Boolean,
    val pinned: Boolean,
    val status: String,
    val keyEpoch: Long,
    val readUntilTsMs: Long,
    val lastMessageAtMs: Long,
    val lastPreview: String,
    val dmGrantCertJson: String?,
    val updatedAtMs: Long,
    val unreadCount: Int = 0,
) {
    fun toApiJson(): JSONObject {
        val obj = JSONObject()
            .put("entity_id", entityId)
            .put("peer_uid", peerUid)
            .put("display_name", displayName.ifBlank { "好友 · ${peerUid.removePrefix("u_").take(6).uppercase(Locale.ROOT)}" })
            .put("safety_code", safetyCode)
            .put("online", online)
            .put("blocked", blocked)
            .put("muted", muted)
            .put("pinned", pinned)
            .put("unread_count", unreadCount)
            .put("key_epoch", keyEpoch)
            .put("status", status)
        if (!alias.isNullOrBlank()) {
            obj.put("alias", alias)
        }
        if (!avatarWebpB64.isNullOrBlank()) {
            val url = if (avatarWebpB64.startsWith("data:")) {
                avatarWebpB64
            } else {
                "data:image/webp;base64,$avatarWebpB64"
            }
            obj.put("avatar_url", url)
        }
        if (lastMessageAtMs > 0L) {
            obj.put("last_message_at_ms", lastMessageAtMs)
        }
        if (lastPreview.isNotBlank()) {
            obj.put("last_preview", lastPreview)
        }
        return obj
    }
}

data class SocialDeviceRow(
    val uid: String,
    val deviceId: String,
    val deviceEd25519Pk: String,
    val label: String,
    val platform: String,
    val issuedAtMs: Long,
    val lastSeenMs: Long,
    val online: Boolean,
    val revoked: Boolean,
    val certJson: String,
) {
    fun toApiJson(currentDeviceId: String): JSONObject = JSONObject()
        .put("device_id", deviceId)
        .put("label", label)
        .put("platform", platform)
        .put("issued_at_ms", issuedAtMs)
        .put("last_seen_ms", lastSeenMs)
        .put("online", online)
        .put("revoked", revoked)
        .put("is_current", deviceId == currentDeviceId)
}

data class SocialMessageRow(
    val msgId: String,
    val entityId: String,
    val dedupeKey: String,
    val fromUid: String,
    val fromPeer: String,
    val fromMachine: String,
    val senderDeviceId: String,
    val originKind: String,
    val op: String,
    val body: String,
    val inReplyTo: String?,
    val metaJson: String,
    val attachmentsJson: String,
    val senderDisplayJson: String,
    val plainSha256: String,
    val socialReceipt: String,
    val recalled: Boolean,
    val createdAtMs: Long,
    val localSeq: Long,
)

data class SocialPendingEnvelopeRow(
    val msgId: String,
    val entityId: String,
    val fromUid: String,
    val envelopeJson: String,
    val reason: String,
    val createdAtMs: Long,
    val retryCount: Int,
)

data class SocialMediaCacheRow(
    val bundleId: String,
    val entityId: String,
    val fileName: String,
    val mimeType: String,
    val bytes: Long,
    val plainSha256: String,
    val localPath: String,
    val createdAtMs: Long,
)

data class SocialRangeSyncBucket(
    val bucketId: Long,
    val count: Long,
    val xorHex: String,
)

data class SocialRangeSyncSummary(
    val totalCount: Long,
    val totalXorHex: String,
    val buckets: List<SocialRangeSyncBucket>,
    val knownMsgIds: Set<String>,
)

/**
 * Hardware-backed Android Keystore AES-256-GCM wrapper for protecting sensitive social seed bytes
 * at rest, with an app-private 0600 key-file ChaCha20-Poly1305 fallback if Keystore is unavailable.
 * Never persists secrets to SharedPreferences or diagnostic logs.
 */
internal class SocialKeystoreProtector(context: Context) {
    private val appCtx = context.applicationContext
    private val fallbackKeyFile = File(appCtx.filesDir, ".catlink_social_wrap_v2.key")
    private val lock = Any()

    fun wrap(plainBytes: ByteArray, contextLabel: String): String {
        synchronized(lock) {
            try {
                val key = getOrCreateKeystoreSecretKey()
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key)
                cipher.updateAAD(contextLabel.toByteArray(Charsets.UTF_8))
                val ct = cipher.doFinal(plainBytes)
                val iv = cipher.iv
                val ivB64 = Base64.getEncoder().encodeToString(iv)
                val ctB64 = Base64.getEncoder().encodeToString(ct)
                return "ks1:$ivB64:$ctB64"
            } catch (t: Throwable) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "SocialKS",
                    "AndroidKeyStore wrap fallback (${t.javaClass.simpleName})"
                )
                return wrapWithFallbackKey(plainBytes, contextLabel)
            }
        }
    }

    fun unwrap(wrapped: String, contextLabel: String): ByteArray {
        synchronized(lock) {
            return when {
                wrapped.startsWith("ks1:") -> {
                    val parts = wrapped.split(':', limit = 3)
                    if (parts.size != 3) throw SecurityException("Malformed ks1 wrapped secret")
                    val iv = Base64.getDecoder().decode(parts[1])
                    val ct = Base64.getDecoder().decode(parts[2])
                    val key = getOrCreateKeystoreSecretKey()
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
                    cipher.updateAAD(contextLabel.toByteArray(Charsets.UTF_8))
                    cipher.doFinal(ct)
                }
                wrapped.startsWith("fs1:") -> {
                    val parts = wrapped.split(':', limit = 3)
                    if (parts.size != 3) throw SecurityException("Malformed fs1 wrapped secret")
                    val nonce = SocialCrypto.fromHexExact(parts[1], 12, "wrap_nonce")
                    val ct = Base64.getDecoder().decode(parts[2])
                    val key = getOrCreateFallbackKey()
                    CatLinkRelayCrypto.chacha20Poly1305Decrypt(
                        key32 = key,
                        nonce12 = nonce,
                        combinedCiphertextAndTag = ct,
                        aad = "CATLINK-SOCIAL-WRAP-V2|$contextLabel".toByteArray(Charsets.UTF_8),
                    )
                }
                else -> throw SecurityException("Unsupported wrapped secret format")
            }
        }
    }

    private fun getOrCreateKeystoreSecretKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        kg.init(spec)
        return kg.generateKey()
    }

    private fun wrapWithFallbackKey(plainBytes: ByteArray, contextLabel: String): String {
        val key = getOrCreateFallbackKey()
        val nonce = SocialCrypto.randomBytes(12)
        val ct = CatLinkRelayCrypto.chacha20Poly1305Encrypt(
            key32 = key,
            nonce12 = nonce,
            plaintext = plainBytes,
            aad = "CATLINK-SOCIAL-WRAP-V2|$contextLabel".toByteArray(Charsets.UTF_8),
        )
        return "fs1:${SocialCrypto.toHex(nonce)}:${Base64.getEncoder().encodeToString(ct)}"
    }

    private fun getOrCreateFallbackKey(): ByteArray {
        if (fallbackKeyFile.isFile && fallbackKeyFile.length() == 32L) {
            return fallbackKeyFile.readBytes()
        }
        val key = SocialCrypto.randomBytes(32)
        fallbackKeyFile.parentFile?.mkdirs()
        fallbackKeyFile.writeBytes(key)
        try {
            fallbackKeyFile.setReadable(false, false)
            fallbackKeyFile.setReadable(true, true)
            fallbackKeyFile.setWritable(false, false)
            fallbackKeyFile.setWritable(true, true)
        } catch (_: Throwable) {
        }
        return key
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "catlink_social_master_wrap_v2"
    }
}

/**
 * Native SQLiteOpenHelper storage for CatLink v2 social engine (`filesDir/catlink_social.db`, WAL mode).
 * Completely isolated from the owner cluster ring buffer; keeps friend chats permanently on device.
 */
class SocialDatabase(context: Context) : SQLiteOpenHelper(
    context.applicationContext,
    File(context.applicationContext.filesDir, DB_FILE_NAME).absolutePath,
    null,
    DB_VERSION,
) {
    internal val protector = SocialKeystoreProtector(context.applicationContext)
    private val dbLock = Any()

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        try {
            db.enableWriteAheadLogging()
        } catch (_: Throwable) {
        }
        try {
            db.setForeignKeyConstraintsEnabled(true)
        } catch (_: Throwable) {
        }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_account (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                uid TEXT NOT NULL,
                safety_code TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_label TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'friend',
                display_name TEXT NOT NULL,
                avatar_webp_b64 TEXT,
                profile_ver INTEGER NOT NULL DEFAULT 1,
                account_ed25519_pk TEXT NOT NULL,
                account_x25519_pk TEXT NOT NULL,
                device_ed25519_pk TEXT NOT NULL,
                wrapped_master_seed TEXT NOT NULL,
                wrapped_device_seed TEXT NOT NULL,
                device_cert_json TEXT NOT NULL,
                account_cert_json TEXT,
                pending_admission_card_b64 TEXT,
                pending_enroll_token TEXT,
                pending_recovery_enroll INTEGER NOT NULL DEFAULT 0,
                allow_direct_add INTEGER NOT NULL DEFAULT 1,
                show_online_presence INTEGER NOT NULL DEFAULT 1,
                send_read_receipts INTEGER NOT NULL DEFAULT 1,
                min_card_ver INTEGER NOT NULL DEFAULT 1,
                card_ver INTEGER NOT NULL DEFAULT 1,
                updated_at_ms INTEGER NOT NULL
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_friends (
                entity_id TEXT PRIMARY KEY,
                peer_uid TEXT NOT NULL UNIQUE,
                peer_ed25519_pk TEXT NOT NULL,
                peer_x25519_pk TEXT NOT NULL,
                safety_code TEXT NOT NULL,
                display_name TEXT NOT NULL,
                alias TEXT,
                avatar_webp_b64 TEXT,
                profile_ver INTEGER NOT NULL DEFAULT 0,
                online INTEGER NOT NULL DEFAULT 0,
                blocked INTEGER NOT NULL DEFAULT 0,
                muted INTEGER NOT NULL DEFAULT 0,
                pinned INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'active',
                key_epoch INTEGER NOT NULL DEFAULT 1,
                read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
                last_message_at_ms INTEGER NOT NULL DEFAULT 0,
                last_preview TEXT NOT NULL DEFAULT '',
                dm_grant_cert_json TEXT,
                updated_at_ms INTEGER NOT NULL
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_epoch_keys (
                room_id TEXT NOT NULL,
                key_epoch INTEGER NOT NULL,
                key_id TEXT NOT NULL,
                wrapped_epoch_key TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                PRIMARY KEY (room_id, key_epoch)
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_devices (
                uid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_ed25519_pk TEXT NOT NULL,
                label TEXT NOT NULL,
                platform TEXT NOT NULL,
                issued_at_ms INTEGER NOT NULL,
                last_seen_ms INTEGER NOT NULL,
                online INTEGER NOT NULL DEFAULT 0,
                revoked INTEGER NOT NULL DEFAULT 0,
                cert_json TEXT NOT NULL,
                PRIMARY KEY (uid, device_id)
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_revoked_devices (
                uid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                revoked_at_ms INTEGER NOT NULL,
                owner_sig_hex TEXT NOT NULL,
                PRIMARY KEY (uid, device_id)
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_messages (
                msg_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                dedupe_key TEXT NOT NULL,
                from_uid TEXT NOT NULL,
                from_peer TEXT NOT NULL,
                from_machine TEXT NOT NULL DEFAULT '',
                sender_device_id TEXT NOT NULL DEFAULT '',
                origin_kind TEXT NOT NULL,
                op TEXT NOT NULL DEFAULT 'dm_msg',
                body TEXT NOT NULL DEFAULT '',
                in_reply_to TEXT,
                meta_json TEXT NOT NULL DEFAULT '{}',
                attachments_json TEXT NOT NULL DEFAULT '[]',
                sender_display_json TEXT NOT NULL DEFAULT '{}',
                plain_sha256 TEXT NOT NULL DEFAULT '',
                social_receipt TEXT NOT NULL DEFAULT 'sent',
                recalled INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL,
                local_seq INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_social_msg_entity_ts ON social_messages(entity_id, created_at_ms DESC)"
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_social_msg_unread ON social_messages(entity_id, from_uid, created_at_ms)"
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_social_msg_body ON social_messages(body)"
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_envelope_digests (
                msg_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                plain_sha256 TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_social_digest_entity_ts ON social_envelope_digests(entity_id, created_at_ms)"
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_pending_envelopes (
                msg_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                from_uid TEXT NOT NULL,
                envelope_json TEXT NOT NULL,
                reason TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                retry_count INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_relays (
                node_id TEXT PRIMARY KEY,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                cert_sha256 TEXT NOT NULL,
                sni TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'ACTIVE',
                priority INTEGER NOT NULL DEFAULT 100,
                updated_at_ms INTEGER NOT NULL,
                source TEXT NOT NULL DEFAULT 'home'
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_media_cache (
                bundle_id TEXT PRIMARY KEY,
                entity_id TEXT NOT NULL,
                file_name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                plain_sha256 TEXT NOT NULL,
                local_path TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            )
            """.trimIndent()
        )

        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS social_meta (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }

    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        if (!db.isReadOnly) {
            try {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS social_meta (
                        k TEXT PRIMARY KEY,
                        v TEXT NOT NULL,
                        updated_at_ms INTEGER NOT NULL
                    )
                    """.trimIndent()
                )
            } catch (_: Throwable) {
            }
            try {
                db.execSQL("ALTER TABLE social_relays ADD COLUMN source TEXT NOT NULL DEFAULT 'home'")
            } catch (_: Throwable) {
            }
        }
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
    }

    // ---- Account Operations ----

    fun loadAccount(): SocialAccountRow? = synchronized(dbLock) {
        readableDatabase.rawQuery("SELECT * FROM social_account WHERE id = 1", null).use { c ->
            if (!c.moveToFirst()) return null
            SocialAccountRow(
                uid = c.getString(c.getColumnIndexOrThrow("uid")),
                safetyCode = c.getString(c.getColumnIndexOrThrow("safety_code")),
                deviceId = c.getString(c.getColumnIndexOrThrow("device_id")),
                deviceLabel = c.getString(c.getColumnIndexOrThrow("device_label")),
                role = c.getString(c.getColumnIndexOrThrow("role")),
                displayName = c.getString(c.getColumnIndexOrThrow("display_name")),
                avatarWebpB64 = c.getString(c.getColumnIndexOrThrow("avatar_webp_b64")),
                profileVer = c.getInt(c.getColumnIndexOrThrow("profile_ver")),
                accountEd25519Pk = c.getString(c.getColumnIndexOrThrow("account_ed25519_pk")),
                accountX25519Pk = c.getString(c.getColumnIndexOrThrow("account_x25519_pk")),
                deviceEd25519Pk = c.getString(c.getColumnIndexOrThrow("device_ed25519_pk")),
                wrappedMasterSeed = c.getString(c.getColumnIndexOrThrow("wrapped_master_seed")),
                wrappedDeviceSeed = c.getString(c.getColumnIndexOrThrow("wrapped_device_seed")),
                deviceCertJson = c.getString(c.getColumnIndexOrThrow("device_cert_json")),
                accountCertJson = c.getString(c.getColumnIndexOrThrow("account_cert_json")),
                pendingAdmissionCardB64 = c.getString(c.getColumnIndexOrThrow("pending_admission_card_b64")),
                pendingEnrollToken = c.getString(c.getColumnIndexOrThrow("pending_enroll_token")),
                pendingRecoveryEnroll = c.getInt(c.getColumnIndexOrThrow("pending_recovery_enroll")) != 0,
                allowDirectAdd = c.getInt(c.getColumnIndexOrThrow("allow_direct_add")) != 0,
                showOnlinePresence = c.getInt(c.getColumnIndexOrThrow("show_online_presence")) != 0,
                sendReadReceipts = c.getInt(c.getColumnIndexOrThrow("send_read_receipts")) != 0,
                minCardVer = c.getInt(c.getColumnIndexOrThrow("min_card_ver")),
                cardVer = c.getInt(c.getColumnIndexOrThrow("card_ver")),
                updatedAtMs = c.getLong(c.getColumnIndexOrThrow("updated_at_ms")),
            )
        }
    }

    fun saveAccount(row: SocialAccountRow) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("id", 1)
            put("uid", row.uid)
            put("safety_code", row.safetyCode)
            put("device_id", row.deviceId)
            put("device_label", row.deviceLabel)
            put("role", row.role)
            put("display_name", row.displayName)
            put("avatar_webp_b64", row.avatarWebpB64)
            put("profile_ver", row.profileVer)
            put("account_ed25519_pk", row.accountEd25519Pk)
            put("account_x25519_pk", row.accountX25519Pk)
            put("device_ed25519_pk", row.deviceEd25519Pk)
            put("wrapped_master_seed", row.wrappedMasterSeed)
            put("wrapped_device_seed", row.wrappedDeviceSeed)
            put("device_cert_json", row.deviceCertJson)
            put("account_cert_json", row.accountCertJson)
            put("pending_admission_card_b64", row.pendingAdmissionCardB64)
            put("pending_enroll_token", row.pendingEnrollToken)
            put("pending_recovery_enroll", if (row.pendingRecoveryEnroll) 1 else 0)
            put("allow_direct_add", if (row.allowDirectAdd) 1 else 0)
            put("show_online_presence", if (row.showOnlinePresence) 1 else 0)
            put("send_read_receipts", if (row.sendReadReceipts) 1 else 0)
            put("min_card_ver", row.minCardVer)
            put("card_ver", row.cardVer)
            put("updated_at_ms", row.updatedAtMs)
        }
        writableDatabase.insertWithOnConflict("social_account", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun updateAccountAuthState(
        role: String? = null,
        accountCertJson: String? = null,
        clearPendingAdmission: Boolean = false,
        clearPendingEnrollToken: Boolean = false,
        clearPendingRecoveryEnroll: Boolean = false,
    ) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("updated_at_ms", System.currentTimeMillis())
            if (!role.isNullOrBlank()) put("role", role)
            if (!accountCertJson.isNullOrBlank()) put("account_cert_json", accountCertJson)
            if (clearPendingAdmission) putNull("pending_admission_card_b64")
            if (clearPendingEnrollToken) putNull("pending_enroll_token")
            if (clearPendingRecoveryEnroll) put("pending_recovery_enroll", 0)
        }
        writableDatabase.update("social_account", cv, "id = 1", null)
    }

    fun setPendingAdmissionCardB64(cardB64: String?) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            if (cardB64.isNullOrBlank()) putNull("pending_admission_card_b64")
            else put("pending_admission_card_b64", cardB64)
            put("updated_at_ms", System.currentTimeMillis())
        }
        writableDatabase.update("social_account", cv, "id = 1", null)
    }

    fun unwrapMasterSeed(row: SocialAccountRow): ByteArray =
        protector.unwrap(row.wrappedMasterSeed, "account_master_seed")

    fun unwrapDeviceSeed(row: SocialAccountRow): ByteArray =
        protector.unwrap(row.wrappedDeviceSeed, "device_ed25519_seed")

    // ---- Friends ----

    private fun loadAccountUidLocked(): String? {
        readableDatabase.rawQuery("SELECT uid FROM social_account WHERE id = 1", null).use { c ->
            return if (c.moveToFirst()) c.getString(0)?.trim()?.takeIf { it.isNotEmpty() } else null
        }
    }

    fun upsertFriend(row: SocialFriendRow, selfUid: String? = null) = synchronized(dbLock) {
        val effectiveSelfUid = selfUid?.trim()?.takeIf { it.isNotEmpty() } ?: loadAccountUidLocked()
        if (effectiveSelfUid != null) {
            val expectedDmId = SocialCrypto.canonicalDmId(effectiveSelfUid, row.peerUid)
            if (row.entityId != expectedDmId) {
                throw IllegalArgumentException(
                    "INVALID_CANONICAL_DM_ID: expected $expectedDmId, got ${row.entityId}"
                )
            }
        }
        if (!SocialCrypto.isValidCanonicalDmId(row.entityId, row.peerUid)) {
            throw IllegalArgumentException(
                "INVALID_CANONICAL_DM_ID: malformed entity_id=${row.entityId} for peer_uid=${row.peerUid}"
            )
        }
        val normEdPk = row.peerEd25519Pk.trim().lowercase(Locale.ROOT)
        val normXPk = row.peerX25519Pk.trim().lowercase(Locale.ROOT)
        if (!SocialCrypto.isHexExact(normEdPk, 32) || !SocialCrypto.isHexExact(normXPk, 32)) {
            throw IllegalArgumentException("INVALID_PEER_PUBKEY: peer Ed25519/X25519 public key must be 64-hex")
        }
        val derivedPeerUid = SocialCrypto.deriveUidFromEd25519PkHex(normEdPk)
        if (derivedPeerUid != row.peerUid) {
            throw SecurityException(
                "PEER_UID_PUBKEY_MISMATCH: peer_uid=${row.peerUid} does not match derived=$derivedPeerUid"
            )
        }
        val cv = ContentValues().apply {
            put("entity_id", row.entityId)
            put("peer_uid", row.peerUid)
            put("peer_ed25519_pk", normEdPk)
            put("peer_x25519_pk", normXPk)
            put("safety_code", row.safetyCode)
            put("display_name", row.displayName)
            put("alias", row.alias)
            put("avatar_webp_b64", row.avatarWebpB64)
            put("profile_ver", row.profileVer)
            put("online", if (row.online) 1 else 0)
            put("blocked", if (row.blocked) 1 else 0)
            put("muted", if (row.muted) 1 else 0)
            put("pinned", if (row.pinned) 1 else 0)
            put("status", row.status)
            put("key_epoch", row.keyEpoch)
            put("read_until_ts_ms", row.readUntilTsMs)
            put("last_message_at_ms", row.lastMessageAtMs)
            put("last_preview", row.lastPreview)
            put("dm_grant_cert_json", row.dmGrantCertJson)
            put("updated_at_ms", row.updatedAtMs)
        }
        writableDatabase.insertWithOnConflict("social_friends", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getFriendByEntity(entityId: String, selfUid: String): SocialFriendRow? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT * FROM social_friends WHERE entity_id = ?",
            arrayOf(entityId),
        ).use { c ->
            if (!c.moveToFirst()) return null
            readFriendCursor(c, selfUid)
        }
    }

    fun getFriendByPeerUid(peerUid: String, selfUid: String): SocialFriendRow? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT * FROM social_friends WHERE peer_uid = ?",
            arrayOf(peerUid),
        ).use { c ->
            if (!c.moveToFirst()) return null
            readFriendCursor(c, selfUid)
        }
    }

    fun listFriends(selfUid: String, includeBlocked: Boolean = true, includeLeft: Boolean = false): List<SocialFriendRow> =
        synchronized(dbLock) {
            val whereParts = ArrayList<String>()
            if (!includeBlocked) whereParts.add("blocked = 0")
            if (!includeLeft) whereParts.add("status != 'left'")
            val where = if (whereParts.isEmpty()) "" else "WHERE ${whereParts.joinToString(" AND ")}"
            val sql = "SELECT * FROM social_friends $where ORDER BY pinned DESC, last_message_at_ms DESC, updated_at_ms DESC"
            val out = ArrayList<SocialFriendRow>()
            readableDatabase.rawQuery(sql, null).use { c ->
                while (c.moveToNext()) {
                    out.add(readFriendCursor(c, selfUid))
                }
            }
            out
        }

    private fun readFriendCursor(c: android.database.Cursor, selfUid: String): SocialFriendRow {
        val entityId = c.getString(c.getColumnIndexOrThrow("entity_id"))
        val readUntil = c.getLong(c.getColumnIndexOrThrow("read_until_ts_ms"))
        val unread = countUnreadMessagesLocked(entityId, selfUid, readUntil)
        return SocialFriendRow(
            entityId = entityId,
            peerUid = c.getString(c.getColumnIndexOrThrow("peer_uid")),
            peerEd25519Pk = c.getString(c.getColumnIndexOrThrow("peer_ed25519_pk")),
            peerX25519Pk = c.getString(c.getColumnIndexOrThrow("peer_x25519_pk")),
            safetyCode = c.getString(c.getColumnIndexOrThrow("safety_code")),
            displayName = c.getString(c.getColumnIndexOrThrow("display_name")),
            alias = c.getString(c.getColumnIndexOrThrow("alias")),
            avatarWebpB64 = c.getString(c.getColumnIndexOrThrow("avatar_webp_b64")),
            profileVer = c.getInt(c.getColumnIndexOrThrow("profile_ver")),
            online = c.getInt(c.getColumnIndexOrThrow("online")) != 0,
            blocked = c.getInt(c.getColumnIndexOrThrow("blocked")) != 0,
            muted = c.getInt(c.getColumnIndexOrThrow("muted")) != 0,
            pinned = c.getInt(c.getColumnIndexOrThrow("pinned")) != 0,
            status = c.getString(c.getColumnIndexOrThrow("status")),
            keyEpoch = c.getLong(c.getColumnIndexOrThrow("key_epoch")),
            readUntilTsMs = readUntil,
            lastMessageAtMs = c.getLong(c.getColumnIndexOrThrow("last_message_at_ms")),
            lastPreview = c.getString(c.getColumnIndexOrThrow("last_preview")),
            dmGrantCertJson = c.getString(c.getColumnIndexOrThrow("dm_grant_cert_json")),
            updatedAtMs = c.getLong(c.getColumnIndexOrThrow("updated_at_ms")),
            unreadCount = unread,
        )
    }

    private fun countUnreadMessagesLocked(entityId: String, selfUid: String, readUntilTsMs: Long): Int {
        readableDatabase.rawQuery(
            """
            SELECT COUNT(*) FROM social_messages
            WHERE entity_id = ? AND from_uid != ? AND created_at_ms > ? AND recalled = 0
              AND op IN ('dm_msg', 'room_msg', 'message')
            """.trimIndent(),
            arrayOf(entityId, selfUid, readUntilTsMs.toString()),
        ).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    fun updateFriendPresence(peerUid: String, online: Boolean): Boolean = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("online", if (online) 1 else 0)
        }
        writableDatabase.update("social_friends", cv, "peer_uid = ?", arrayOf(peerUid)) > 0
    }

    fun updateFriendLastPreview(entityId: String, tsMs: Long, preview: String) = synchronized(dbLock) {
        writableDatabase.execSQL(
            """
            UPDATE social_friends
            SET last_message_at_ms = CASE WHEN ? >= last_message_at_ms THEN ? ELSE last_message_at_ms END,
                last_preview = CASE WHEN ? >= last_message_at_ms THEN ? ELSE last_preview END,
                updated_at_ms = MAX(updated_at_ms, ?)
            WHERE entity_id = ?
            """.trimIndent(),
            arrayOf(tsMs, tsMs, tsMs, preview.take(160), tsMs, entityId),
        )
    }

    fun updateFriendReadUntil(entityId: String, readUntilTsMs: Long) = synchronized(dbLock) {
        writableDatabase.execSQL(
            "UPDATE social_friends SET read_until_ts_ms = MAX(read_until_ts_ms, ?), updated_at_ms = MAX(updated_at_ms, ?) WHERE entity_id = ?",
            arrayOf(readUntilTsMs, System.currentTimeMillis(), entityId),
        )
    }

    fun updateFriendPref(entityId: String, muted: Boolean?, pinned: Boolean?, updatedAtMs: Long) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            if (muted != null) put("muted", if (muted) 1 else 0)
            if (pinned != null) put("pinned", if (pinned) 1 else 0)
            put("updated_at_ms", updatedAtMs)
        }
        writableDatabase.update("social_friends", cv, "entity_id = ?", arrayOf(entityId))
    }

    fun updateFriendKeyEpoch(entityId: String, newEpoch: Long) = synchronized(dbLock) {
        writableDatabase.execSQL(
            "UPDATE social_friends SET key_epoch = MAX(key_epoch, ?), updated_at_ms = ? WHERE entity_id = ?",
            arrayOf(newEpoch, System.currentTimeMillis(), entityId),
        )
    }

    // ---- Room Epoch Keys ----

    fun saveEpochKey(roomId: String, keyEpoch: Long, epochKey32: ByteArray) = synchronized(dbLock) {
        val keyId = SocialCrypto.computeKeyId(epochKey32)
        val wrapped = protector.wrap(epochKey32, "epoch_key:$roomId:$keyEpoch")
        val cv = ContentValues().apply {
            put("room_id", roomId)
            put("key_epoch", keyEpoch)
            put("key_id", keyId)
            put("wrapped_epoch_key", wrapped)
            put("created_at_ms", System.currentTimeMillis())
        }
        writableDatabase.insertWithOnConflict("social_epoch_keys", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun loadEpochKey(roomId: String, keyEpoch: Long): ByteArray? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT wrapped_epoch_key FROM social_epoch_keys WHERE room_id = ? AND key_epoch = ?",
            arrayOf(roomId, keyEpoch.toString()),
        ).use { c ->
            if (!c.moveToFirst()) return null
            val wrapped = c.getString(0)
            try {
                protector.unwrap(wrapped, "epoch_key:$roomId:$keyEpoch")
            } catch (_: Throwable) {
                null
            }
        }
    }

    // ---- Devices & Revocations ----

    fun upsertDevice(row: SocialDeviceRow) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("uid", row.uid)
            put("device_id", row.deviceId)
            put("device_ed25519_pk", row.deviceEd25519Pk)
            put("label", row.label)
            put("platform", row.platform)
            put("issued_at_ms", row.issuedAtMs)
            put("last_seen_ms", row.lastSeenMs)
            put("online", if (row.online) 1 else 0)
            put("revoked", if (row.revoked) 1 else 0)
            put("cert_json", row.certJson)
        }
        writableDatabase.insertWithOnConflict("social_devices", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getDevice(uid: String, deviceId: String): SocialDeviceRow? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT * FROM social_devices WHERE uid = ? AND device_id = ?",
            arrayOf(uid, deviceId),
        ).use { c ->
            if (!c.moveToFirst()) return null
            readDeviceCursor(c)
        }
    }

    fun listDevices(uid: String): List<SocialDeviceRow> = synchronized(dbLock) {
        val out = ArrayList<SocialDeviceRow>()
        readableDatabase.rawQuery(
            "SELECT * FROM social_devices WHERE uid = ? ORDER BY revoked ASC, last_seen_ms DESC",
            arrayOf(uid),
        ).use { c ->
            while (c.moveToNext()) out.add(readDeviceCursor(c))
        }
        out
    }

    private fun readDeviceCursor(c: android.database.Cursor): SocialDeviceRow = SocialDeviceRow(
        uid = c.getString(c.getColumnIndexOrThrow("uid")),
        deviceId = c.getString(c.getColumnIndexOrThrow("device_id")),
        deviceEd25519Pk = c.getString(c.getColumnIndexOrThrow("device_ed25519_pk")),
        label = c.getString(c.getColumnIndexOrThrow("label")),
        platform = c.getString(c.getColumnIndexOrThrow("platform")),
        issuedAtMs = c.getLong(c.getColumnIndexOrThrow("issued_at_ms")),
        lastSeenMs = c.getLong(c.getColumnIndexOrThrow("last_seen_ms")),
        online = c.getInt(c.getColumnIndexOrThrow("online")) != 0,
        revoked = c.getInt(c.getColumnIndexOrThrow("revoked")) != 0,
        certJson = c.getString(c.getColumnIndexOrThrow("cert_json")),
    )

    fun recordRevokedDevice(uid: String, deviceId: String, revokedAtMs: Long, ownerSigHex: String) =
        synchronized(dbLock) {
            val cv = ContentValues().apply {
                put("uid", uid)
                put("device_id", deviceId)
                put("revoked_at_ms", revokedAtMs)
                put("owner_sig_hex", ownerSigHex)
            }
            writableDatabase.insertWithOnConflict(
                "social_revoked_devices",
                null,
                cv,
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            val devCv = ContentValues().apply {
                put("revoked", 1)
                put("online", 0)
            }
            writableDatabase.update("social_devices", devCv, "uid = ? AND device_id = ?", arrayOf(uid, deviceId))
        }

    fun isDeviceRevoked(uid: String, deviceId: String): Boolean = synchronized(dbLock) {
        getDeviceRevokedAtMs(uid, deviceId) != null
    }

    /**
     * Returns `null` if the device is not revoked; returns `revoked_at_ms` (> 0) if recorded
     * in `social_revoked_devices`, or `0L` if marked revoked without a precise timestamp.
     */
    fun getDeviceRevokedAtMs(uid: String, deviceId: String): Long? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT revoked_at_ms FROM social_revoked_devices WHERE uid = ? AND device_id = ? LIMIT 1",
            arrayOf(uid, deviceId),
        ).use { c ->
            if (c.moveToFirst()) return c.getLong(0).coerceAtLeast(0L)
        }
        readableDatabase.rawQuery(
            "SELECT revoked FROM social_devices WHERE uid = ? AND device_id = ? LIMIT 1",
            arrayOf(uid, deviceId),
        ).use { c ->
            if (c.moveToFirst() && c.getInt(0) != 0) 0L else null
        }
    }

    // ---- Messages & Search & RangeSync Digests ----

    fun insertOrIgnoreMessage(row: SocialMessageRow): Boolean = synchronized(dbLock) {
        val nextSeq = nextLocalSeqLocked()
        val cv = ContentValues().apply {
            put("msg_id", row.msgId)
            put("entity_id", row.entityId)
            put("dedupe_key", row.dedupeKey)
            put("from_uid", row.fromUid)
            put("from_peer", row.fromPeer)
            put("from_machine", row.fromMachine)
            put("sender_device_id", row.senderDeviceId)
            put("origin_kind", row.originKind)
            put("op", row.op)
            put("body", row.body)
            put("in_reply_to", row.inReplyTo)
            put("meta_json", row.metaJson)
            put("attachments_json", row.attachmentsJson)
            put("sender_display_json", row.senderDisplayJson)
            put("plain_sha256", row.plainSha256)
            put("social_receipt", row.socialReceipt)
            put("recalled", if (row.recalled) 1 else 0)
            put("created_at_ms", row.createdAtMs)
            put("local_seq", if (row.localSeq > 0L) row.localSeq else nextSeq)
        }
        val inserted = writableDatabase.insertWithOnConflict(
            "social_messages",
            null,
            cv,
            SQLiteDatabase.CONFLICT_IGNORE,
        )
        inserted != -1L
    }

    private fun nextLocalSeqLocked(): Long {
        readableDatabase.rawQuery("SELECT COALESCE(MAX(local_seq), 0) + 1 FROM social_messages", null).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 1L
        }
    }

    fun updateMessageReceipt(msgId: String, receipt: String) = synchronized(dbLock) {
        val rankSql = """
            CASE social_receipt
                WHEN 'failed' THEN 0
                WHEN 'sending' THEN 1
                WHEN 'sent' THEN 2
                WHEN 'delivered' THEN 3
                WHEN 'read' THEN 4
                ELSE 1
            END
        """.trimIndent()
        val newRank = when (receipt) {
            "failed" -> 0
            "sending" -> 1
            "sent" -> 2
            "delivered" -> 3
            "read" -> 4
            else -> 1
        }
        if (receipt == "failed") {
            val cv = ContentValues().apply { put("social_receipt", "failed") }
            writableDatabase.update("social_messages", cv, "msg_id = ? AND social_receipt = 'sending'", arrayOf(msgId))
        } else {
            writableDatabase.execSQL(
                "UPDATE social_messages SET social_receipt = ? WHERE msg_id = ? AND ($rankSql) < ?",
                arrayOf(receipt, msgId, newRank),
            )
        }
    }

    fun markOwnMessagesReadUntil(entityId: String, selfUid: String, readUntilTsMs: Long) = synchronized(dbLock) {
        writableDatabase.execSQL(
            """
            UPDATE social_messages
            SET social_receipt = 'read'
            WHERE entity_id = ? AND from_uid = ? AND created_at_ms <= ? AND social_receipt != 'failed'
            """.trimIndent(),
            arrayOf(entityId, selfUid, readUntilTsMs),
        )
    }

    fun markMessageRecalled(entityId: String, msgId: String, requesterUid: String): Boolean = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("recalled", 1)
            put("body", "")
            put("attachments_json", "[]")
        }
        writableDatabase.update(
            "social_messages",
            cv,
            "entity_id = ? AND msg_id = ? AND from_uid = ?",
            arrayOf(entityId, msgId, requesterUid),
        ) > 0
    }

    fun fetchMessages(entityId: String, limit: Int = 60, beforeTsMs: Long? = null): List<SocialMessageRow> =
        synchronized(dbLock) {
            val safeLimit = limit.coerceIn(1, 200)
            val rows = ArrayList<SocialMessageRow>()
            val cursor = if (beforeTsMs != null && beforeTsMs > 0L) {
                readableDatabase.rawQuery(
                    """
                    SELECT * FROM social_messages
                    WHERE entity_id = ? AND created_at_ms < ?
                    ORDER BY created_at_ms DESC, local_seq DESC
                    LIMIT ?
                    """.trimIndent(),
                    arrayOf(entityId, beforeTsMs.toString(), safeLimit.toString()),
                )
            } else {
                readableDatabase.rawQuery(
                    """
                    SELECT * FROM social_messages
                    WHERE entity_id = ?
                    ORDER BY created_at_ms DESC, local_seq DESC
                    LIMIT ?
                    """.trimIndent(),
                    arrayOf(entityId, safeLimit.toString()),
                )
            }
            cursor.use { c ->
                while (c.moveToNext()) rows.add(readMessageCursor(c))
            }
            rows.reverse()
            rows
        }

    fun getMessageById(msgId: String): SocialMessageRow? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT * FROM social_messages WHERE msg_id = ? LIMIT 1",
            arrayOf(msgId),
        ).use { c ->
            if (c.moveToFirst()) readMessageCursor(c) else null
        }
    }

    fun searchMessages(query: String, entityId: String? = null, limit: Int = 40): List<SocialMessageRow> =
        synchronized(dbLock) {
            val clean = query.trim()
            if (clean.isEmpty()) return emptyList()
            val safeLimit = limit.coerceIn(1, 100)
            val escaped = clean.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            val likeArg = "%$escaped%"
            val out = ArrayList<SocialMessageRow>()
            val cursor = if (!entityId.isNullOrBlank()) {
                readableDatabase.rawQuery(
                    """
                    SELECT * FROM social_messages
                    WHERE entity_id = ? AND recalled = 0 AND body LIKE ? ESCAPE '\'
                    ORDER BY created_at_ms DESC
                    LIMIT ?
                    """.trimIndent(),
                    arrayOf(entityId, likeArg, safeLimit.toString()),
                )
            } else {
                readableDatabase.rawQuery(
                    """
                    SELECT * FROM social_messages
                    WHERE recalled = 0 AND body LIKE ? ESCAPE '\'
                    ORDER BY created_at_ms DESC
                    LIMIT ?
                    """.trimIndent(),
                    arrayOf(likeArg, safeLimit.toString()),
                )
            }
            cursor.use { c ->
                while (c.moveToNext()) out.add(readMessageCursor(c))
            }
            out
        }

    private fun readMessageCursor(c: android.database.Cursor): SocialMessageRow = SocialMessageRow(
        msgId = c.getString(c.getColumnIndexOrThrow("msg_id")),
        entityId = c.getString(c.getColumnIndexOrThrow("entity_id")),
        dedupeKey = c.getString(c.getColumnIndexOrThrow("dedupe_key")),
        fromUid = c.getString(c.getColumnIndexOrThrow("from_uid")),
        fromPeer = c.getString(c.getColumnIndexOrThrow("from_peer")),
        fromMachine = c.getString(c.getColumnIndexOrThrow("from_machine")),
        senderDeviceId = c.getString(c.getColumnIndexOrThrow("sender_device_id")),
        originKind = c.getString(c.getColumnIndexOrThrow("origin_kind")),
        op = c.getString(c.getColumnIndexOrThrow("op")),
        body = c.getString(c.getColumnIndexOrThrow("body")),
        inReplyTo = c.getString(c.getColumnIndexOrThrow("in_reply_to")),
        metaJson = c.getString(c.getColumnIndexOrThrow("meta_json")),
        attachmentsJson = c.getString(c.getColumnIndexOrThrow("attachments_json")),
        senderDisplayJson = c.getString(c.getColumnIndexOrThrow("sender_display_json")),
        plainSha256 = c.getString(c.getColumnIndexOrThrow("plain_sha256")),
        socialReceipt = c.getString(c.getColumnIndexOrThrow("social_receipt")),
        recalled = c.getInt(c.getColumnIndexOrThrow("recalled")) != 0,
        createdAtMs = c.getLong(c.getColumnIndexOrThrow("created_at_ms")),
        localSeq = c.getLong(c.getColumnIndexOrThrow("local_seq")),
    )

    fun recordEnvelopeDigest(msgId: String, entityId: String, plainSha256: String, createdAtMs: Long) {
        synchronized(dbLock) {
            if (msgId.isBlank() || plainSha256.length != 64) return
            val cv = ContentValues().apply {
                put("msg_id", msgId)
                put("entity_id", entityId)
                put("plain_sha256", plainSha256.lowercase(Locale.ROOT))
                put("created_at_ms", createdAtMs)
            }
            writableDatabase.insertWithOnConflict(
                "social_envelope_digests",
                null,
                cv,
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        }
    }

    fun buildRangeSyncSummary(
        entities: List<String>,
        retentionMs: Long = 14L * 86_400_000L,
        nowMs: Long = System.currentTimeMillis(),
    ): SocialRangeSyncSummary = synchronized(dbLock) {
        if (entities.isEmpty()) {
            return SocialRangeSyncSummary(0L, "0".repeat(64), emptyList(), emptySet())
        }
        val cutoffMs = (nowMs - retentionMs).coerceAtLeast(0L)
        val placeholders = entities.joinToString(",") { "?" }
        val args = Array(entities.size + 1) { idx ->
            if (idx < entities.size) entities[idx] else cutoffMs.toString()
        }
        val buckets = TreeMap<Long, Pair<ByteArray, Long>>()
        val totalXor = ByteArray(32)
        var totalCount = 0L
        val knownIds = HashSet<String>()

        readableDatabase.rawQuery(
            """
            SELECT msg_id, plain_sha256, created_at_ms
            FROM social_envelope_digests
            WHERE entity_id IN ($placeholders) AND created_at_ms >= ?
            """.trimIndent(),
            args,
        ).use { c ->
            while (c.moveToNext()) {
                val msgId = c.getString(0)
                val sha = c.getString(1)
                val ts = c.getLong(2)
                if (msgId.isBlank() || sha.length != 64) continue
                knownIds.add(msgId)
                val digest = SocialCrypto.computeRangeSyncItemDigest(msgId, sha)
                val bucketId = SocialCrypto.bucketForTimestamp(ts)
                val cur = buckets[bucketId]
                if (cur == null) {
                    val acc = ByteArray(32)
                    SocialCrypto.xorInPlace(acc, digest)
                    buckets[bucketId] = acc to 1L
                } else {
                    SocialCrypto.xorInPlace(cur.first, digest)
                    buckets[bucketId] = cur.first to (cur.second + 1L)
                }
                SocialCrypto.xorInPlace(totalXor, digest)
                totalCount += 1L
            }
        }

        val bucketList = buckets.entries.map { (bid, pair) ->
            SocialRangeSyncBucket(
                bucketId = bid,
                count = pair.second,
                xorHex = SocialCrypto.toHex(pair.first),
            )
        }
        SocialRangeSyncSummary(
            totalCount = totalCount,
            totalXorHex = SocialCrypto.toHex(totalXor),
            buckets = bucketList,
            knownMsgIds = knownIds,
        )
    }

    // ---- Pending Envelopes (out-of-order / missing DeviceCert / waiting rekey) ----

    fun savePendingEnvelope(msgId: String, entityId: String, fromUid: String, envelopeJson: String, reason: String) =
        synchronized(dbLock) {
            val cv = ContentValues().apply {
                put("msg_id", msgId)
                put("entity_id", entityId)
                put("from_uid", fromUid)
                put("envelope_json", envelopeJson)
                put("reason", reason)
                put("created_at_ms", System.currentTimeMillis())
            }
            writableDatabase.insertWithOnConflict(
                "social_pending_envelopes",
                null,
                cv,
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        }

    fun listPendingEnvelopesForEntity(entityId: String): List<SocialPendingEnvelopeRow> = synchronized(dbLock) {
        val out = ArrayList<SocialPendingEnvelopeRow>()
        readableDatabase.rawQuery(
            "SELECT * FROM social_pending_envelopes WHERE entity_id = ? ORDER BY created_at_ms ASC LIMIT 64",
            arrayOf(entityId),
        ).use { c ->
            while (c.moveToNext()) out.add(readPendingCursor(c))
        }
        out
    }

    fun listPendingEnvelopesForSender(fromUid: String): List<SocialPendingEnvelopeRow> = synchronized(dbLock) {
        val out = ArrayList<SocialPendingEnvelopeRow>()
        readableDatabase.rawQuery(
            "SELECT * FROM social_pending_envelopes WHERE from_uid = ? ORDER BY created_at_ms ASC LIMIT 64",
            arrayOf(fromUid),
        ).use { c ->
            while (c.moveToNext()) out.add(readPendingCursor(c))
        }
        out
    }

    fun deletePendingEnvelope(msgId: String) = synchronized(dbLock) {
        writableDatabase.delete("social_pending_envelopes", "msg_id = ?", arrayOf(msgId))
    }

    private fun readPendingCursor(c: android.database.Cursor): SocialPendingEnvelopeRow = SocialPendingEnvelopeRow(
        msgId = c.getString(c.getColumnIndexOrThrow("msg_id")),
        entityId = c.getString(c.getColumnIndexOrThrow("entity_id")),
        fromUid = c.getString(c.getColumnIndexOrThrow("from_uid")),
        envelopeJson = c.getString(c.getColumnIndexOrThrow("envelope_json")),
        reason = c.getString(c.getColumnIndexOrThrow("reason")),
        createdAtMs = c.getLong(c.getColumnIndexOrThrow("created_at_ms")),
        retryCount = c.getInt(c.getColumnIndexOrThrow("retry_count")),
    )

    // ---- Dynamic Home Relays Cache ----

    fun getMinPublicTopologyEpoch(): Long = synchronized(dbLock) {
        getMetaValue(META_PUBLIC_TOPO_MIN_EPOCH)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
    }

    fun updateMinPublicTopologyEpoch(epoch: Long) = synchronized(dbLock) {
        if (epoch <= 0L) return@synchronized
        val prev = getMetaValue(META_PUBLIC_TOPO_MIN_EPOCH)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
        if (epoch > prev) {
            putMetaValue(META_PUBLIC_TOPO_MIN_EPOCH, epoch.toString())
        }
    }

    fun upsertRelays(
        relays: List<SocialRelayEndpoint>,
        replaceActiveSet: Boolean = false,
        source: String = "home",
    ) = synchronized(dbLock) {
        val valid = ArrayList<SocialRelayEndpoint>(relays.size)
        val seenIds = LinkedHashSet<String>()
        for (r in relays) {
            val normCert = r.certSha256.trim().lowercase(Locale.ROOT)
            val cleanId = r.nodeId.trim()
            val cleanHost = r.host.trim()
            if (!SocialCrypto.isHexExact(normCert, 32) || cleanId.isEmpty() || cleanHost.isEmpty() || r.port !in 1..65535) {
                continue
            }
            if (seenIds.add(cleanId)) {
                valid.add(
                    SocialRelayEndpoint(
                        nodeId = cleanId,
                        host = cleanHost,
                        port = r.port,
                        certSha256 = normCert,
                        sni = r.sni.ifBlank { SocialCrypto.DEFAULT_RELAY_SNI },
                    )
                )
            }
        }
        if (valid.isEmpty()) return@synchronized
        val cleanSource = if (source == "friend_card") "friend_card" else "home"
        val now = System.currentTimeMillis()
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (replaceActiveSet && cleanSource == "home") {
                // Only prune home-authority rows so external federated friend_card relays are preserved
                db.delete("social_relays", "source != 'friend_card'", null)
            }
            for ((idx, r) in valid.withIndex()) {
                val cv = ContentValues().apply {
                    put("node_id", r.nodeId)
                    put("host", r.host)
                    put("port", r.port)
                    put("cert_sha256", r.certSha256)
                    put("sni", r.sni)
                    put("state", "ACTIVE")
                    put("priority", 100 + idx)
                    put("updated_at_ms", now)
                    put("source", cleanSource)
                }
                if (cleanSource == "friend_card") {
                    db.insertWithOnConflict("social_relays", null, cv, SQLiteDatabase.CONFLICT_IGNORE)
                } else {
                    db.insertWithOnConflict("social_relays", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun listRelays(): List<SocialRelayEndpoint> = synchronized(dbLock) {
        val out = ArrayList<SocialRelayEndpoint>()
        readableDatabase.rawQuery(
            "SELECT node_id, host, port, cert_sha256, sni FROM social_relays WHERE state = 'ACTIVE' ORDER BY priority ASC, node_id ASC",
            null,
        ).use { c ->
            while (c.moveToNext()) {
                out.add(
                    SocialRelayEndpoint(
                        nodeId = c.getString(0),
                        host = c.getString(1),
                        port = c.getInt(2),
                        certSha256 = c.getString(3),
                        sni = c.getString(4).ifBlank { SocialCrypto.DEFAULT_RELAY_SNI },
                    )
                )
            }
        }
        out
    }

    fun deleteRelays(nodeIds: Collection<String>? = null) = synchronized(dbLock) {
        val db = writableDatabase
        if (nodeIds == null) {
            db.delete("social_relays", null, null)
            return@synchronized
        }
        val cleaned = nodeIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        if (cleaned.isEmpty()) return@synchronized
        db.beginTransaction()
        try {
            for (nid in cleaned) {
                db.delete("social_relays", "node_id = ?", arrayOf(nid))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    // ---- Local Decrypted Social Media Cache ----

    fun saveMediaCache(row: SocialMediaCacheRow) = synchronized(dbLock) {
        val cv = ContentValues().apply {
            put("bundle_id", row.bundleId)
            put("entity_id", row.entityId)
            put("file_name", row.fileName)
            put("mime_type", row.mimeType)
            put("bytes", row.bytes)
            put("plain_sha256", row.plainSha256)
            put("local_path", row.localPath)
            put("created_at_ms", row.createdAtMs)
        }
        writableDatabase.insertWithOnConflict("social_media_cache", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun getMediaCache(bundleId: String): SocialMediaCacheRow? = synchronized(dbLock) {
        readableDatabase.rawQuery(
            "SELECT * FROM social_media_cache WHERE bundle_id = ? LIMIT 1",
            arrayOf(bundleId),
        ).use { c ->
            if (!c.moveToFirst()) return null
            SocialMediaCacheRow(
                bundleId = c.getString(c.getColumnIndexOrThrow("bundle_id")),
                entityId = c.getString(c.getColumnIndexOrThrow("entity_id")),
                fileName = c.getString(c.getColumnIndexOrThrow("file_name")),
                mimeType = c.getString(c.getColumnIndexOrThrow("mime_type")),
                bytes = c.getLong(c.getColumnIndexOrThrow("bytes")),
                plainSha256 = c.getString(c.getColumnIndexOrThrow("plain_sha256")),
                localPath = c.getString(c.getColumnIndexOrThrow("local_path")),
                createdAtMs = c.getLong(c.getColumnIndexOrThrow("created_at_ms")),
            )
        }
    }

    /**
     * Find attachment decryption metadata by bundle_id from stored messages so on-demand
     * `/social-media/:bundleId` requests can fetch and decrypt bundles lazily if not cached yet.
     */
    fun findAttachmentDescriptorByBundleId(bundleId: String): Pair<String, JSONObject>? = synchronized(dbLock) {
        val escaped = bundleId.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        readableDatabase.rawQuery(
            """
            SELECT entity_id, attachments_json FROM social_messages
            WHERE attachments_json LIKE ? ESCAPE '\'
            ORDER BY created_at_ms DESC
            LIMIT 10
            """.trimIndent(),
            arrayOf("%$escaped%"),
        ).use { c ->
            while (c.moveToNext()) {
                val entityId = c.getString(0)
                val rawArr = c.getString(1)
                try {
                    val arr = JSONArray(rawArr)
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        if (obj.optString("bundle_id", "") == bundleId) {
                            return entityId to obj
                        }
                    }
                } catch (_: Throwable) {
                }
            }
        }
        null
    }

    fun getPinnedTopologyPkHex(): String? = synchronized(dbLock) {
        try {
            readableDatabase.rawQuery(
                "SELECT v FROM social_meta WHERE k = ? LIMIT 1",
                arrayOf(META_KEY_TOPOLOGY_PK),
            ).use { c ->
                if (!c.moveToFirst()) return null
                c.getString(0)?.trim()?.lowercase(Locale.ROOT)?.takeIf { SocialCrypto.isHexExact(it, 32) }
            }
        } catch (_: Throwable) {
            null
        }
    }

    fun pinTopologyPkHexIfAbsent(pkHex: String): Boolean = synchronized(dbLock) {
        val clean = pkHex.trim().lowercase(Locale.ROOT)
        if (!SocialCrypto.isHexExact(clean, 32)) return false
        val cv = ContentValues().apply {
            put("k", META_KEY_TOPOLOGY_PK)
            put("v", clean)
            put("updated_at_ms", System.currentTimeMillis())
        }
        writableDatabase.insertWithOnConflict(
            "social_meta",
            null,
            cv,
            SQLiteDatabase.CONFLICT_IGNORE,
        ) != -1L
    }

    fun getMetaValue(key: String): String? = synchronized(dbLock) {
        if (key.isBlank()) return null
        try {
            readableDatabase.rawQuery(
                "SELECT v FROM social_meta WHERE k = ? LIMIT 1",
                arrayOf(key),
            ).use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        } catch (_: Throwable) {
            null
        }
    }

    fun putMetaValue(key: String, value: String) {
        synchronized(dbLock) {
            if (key.isBlank()) return
            val cv = ContentValues().apply {
                put("k", key)
                put("v", value)
                put("updated_at_ms", System.currentTimeMillis())
            }
            writableDatabase.insertWithOnConflict(
                "social_meta",
                null,
                cv,
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        }
    }

    fun deleteMetaValue(key: String) {
        synchronized(dbLock) {
            if (key.isBlank()) return
            writableDatabase.delete("social_meta", "k = ?", arrayOf(key))
        }
    }

    companion object {
        const val DB_FILE_NAME = "catlink_social.db"
        private const val DB_VERSION = 1
        private const val META_KEY_TOPOLOGY_PK = "pinned_topology_ed25519_pk"
        private const val META_PUBLIC_TOPO_MIN_EPOCH = "public_topology_min_epoch"
    }
}
