package io.github.jurybu.catlink.files

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID

/**
 * Metadata persisted alongside every staged outbox attachment (`<vaultId>.meta.json`).
 */
data class VaultFileMeta(
    val vaultId: String,
    val fileName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val sha256: String,
    val createdAtMs: Long,
)

/**
 * Raised when a single file or aggregate outbox vault storage exceeds hard quota caps.
 */
class VaultQuotaExceededException(message: String) : IOException(message)

/**
 * Persistent disk-backed attachment vault for offline/failover outbox queues (`filesDir/outbox/`).
 *
 * Security & resource guarantees:
 * - Zero Android Context dependency; operates purely on [rootDir] for deterministic JVM testing.
 * - Strict dual path-traversal defense: regex-validated `vaultId` + canonical path prefix check.
 * - Lock-protected aggregate quota accounting (`committedBytes + inflightReservedBytes <= maxTotalVaultBytes`)
 *   and per-file cap (`maxSingleFileBytes`), with guaranteed reservation release and `.tmp` cleanup in `finally`.
 * - [adoptFile] only attempts same-filesystem `renameTo` when `sourceFile` resides strictly inside
 *   [allowedMoveRoot]; all other sources (e.g., viewer download cache) use streaming copy so caller files
 *   are never deleted or mutated.
 * - [generateThumbnailBytes] performs two-pass `BitmapFactory` downsampling without loading full-resolution
 *   images into WebView heap, safely returning `null` for non-images or headless JVM test runtimes.
 */
class NativeOutboxFileVault(
    private val rootDir: File,
    private val maxSingleFileBytes: Long = MAX_SINGLE_FILE_BYTES,
    private val maxTotalVaultBytes: Long = MAX_TOTAL_VAULT_BYTES,
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
) {
    private val vaultLock = Any()
    private var initialized = false
    private var canonicalRootPrefix = ""
    private var committedBytes: Long = 0L
    private var inflightReservedBytes: Long = 0L
    private val committedSizeById = LinkedHashMap<String, Long>()
    private val activeTempFileNames = HashSet<String>()

    /**
     * Streams [input] into a `.tmp` file in 64 KiB chunks while computing SHA-256 and enforcing both
     * single-file and aggregate concurrent quota limits, then atomically commits `<vaultId>.bin`
     * and `<vaultId>.meta.json`.
     */
    @Throws(IOException::class)
    fun stageStream(
        input: InputStream,
        expectedBytes: Long,
        fileName: String,
        mimeType: String,
    ): VaultFileMeta {
        if (expectedBytes > maxSingleFileBytes) {
            throw VaultQuotaExceededException(
                "Single outbox attachment exceeds limit ($expectedBytes > $maxSingleFileBytes bytes)"
            )
        }

        val vaultId = generateVaultId()
        val safeFileName = sanitizeFileName(fileName)
        val safeMimeType = normalizeMimeType(mimeType)
        val createdAtMs = nowMsProvider()

        val binTmp: File
        val metaTmp: File
        val binFinal: File
        val metaFinal: File
        var reserved = 0L

        synchronized(vaultLock) {
            ensureInitializedLocked()
            if (expectedBytes > 0L) {
                reserveAdditionalLocked(expectedBytes)
                reserved = expectedBytes
            }
            binFinal = requireSafeChildLocked("$vaultId$BIN_SUFFIX")
            metaFinal = requireSafeChildLocked("$vaultId$META_SUFFIX")
            binTmp = requireSafeChildLocked("$vaultId$BIN_TMP_SUFFIX")
            metaTmp = requireSafeChildLocked("$vaultId$META_TMP_SUFFIX")
            activeTempFileNames.add(binTmp.name)
            activeTempFileNames.add(metaTmp.name)
        }

        var committed = false
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(STREAM_BUFFER_BYTES)
            var written = 0L

            FileOutputStream(binTmp).use { fos ->
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (read == 0) continue

                    val nextWritten = written + read.toLong()
                    if (nextWritten > maxSingleFileBytes) {
                        throw VaultQuotaExceededException(
                            "Single outbox attachment exceeds limit ($nextWritten > $maxSingleFileBytes bytes)"
                        )
                    }
                    if (nextWritten > reserved) {
                        val delta = nextWritten - reserved
                        synchronized(vaultLock) {
                            reserveAdditionalLocked(delta)
                            reserved += delta
                        }
                    }

                    fos.write(buffer, 0, read)
                    digest.update(buffer, 0, read)
                    written = nextWritten
                }
                fos.flush()
            }

            val meta = VaultFileMeta(
                vaultId = vaultId,
                fileName = safeFileName,
                mimeType = safeMimeType,
                sizeBytes = written,
                sha256 = toHexLower(digest.digest()),
                createdAtMs = createdAtMs,
            )
            writeMetaTempFile(metaTmp, meta)

            synchronized(vaultLock) {
                val otherReserved = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                if (committedBytes + otherReserved + written > maxTotalVaultBytes) {
                    throw VaultQuotaExceededException(
                        "Outbox vault quota exceeded (${committedBytes + otherReserved + written} > $maxTotalVaultBytes bytes)"
                    )
                }
                if (!binTmp.renameTo(binFinal)) {
                    throw IOException("Failed to commit outbox data file for $vaultId")
                }
                if (!metaTmp.renameTo(metaFinal)) {
                    try {
                        binFinal.delete()
                    } catch (_: Throwable) {
                    }
                    throw IOException("Failed to commit outbox metadata file for $vaultId")
                }

                inflightReservedBytes = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                reserved = 0L
                committedSizeById[vaultId] = written
                committedBytes += written
                committed = true
            }

            return meta
        } finally {
            if (!committed && reserved > 0L) {
                synchronized(vaultLock) {
                    inflightReservedBytes = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                }
            }
            synchronized(vaultLock) {
                activeTempFileNames.remove(binTmp.name)
                activeTempFileNames.remove(metaTmp.name)
            }
            deleteQuietly(binTmp)
            deleteQuietly(metaTmp)
        }
    }

    /**
     * Adopts an existing local file into the outbox vault.
     *
     * Security invariant: `renameTo` is ONLY attempted when [allowedMoveRoot] is non-null AND
     * `sourceFile.canonicalPath` resides strictly inside `allowedMoveRoot.canonicalPath + File.separator`.
     * All other files are copied in 64 KiB streaming chunks so external viewer/download caches are never deleted.
     */
    @Throws(IOException::class)
    fun adoptFile(
        sourceFile: File,
        allowedMoveRoot: File?,
        fileName: String,
        mimeType: String,
    ): VaultFileMeta {
        if (!sourceFile.exists() || !sourceFile.isFile || !sourceFile.canRead()) {
            throw IOException("Source file is missing or unreadable: ${sourceFile.name}")
        }

        val initialSize = sourceFile.length()
        if (initialSize > maxSingleFileBytes) {
            throw VaultQuotaExceededException(
                "Single outbox attachment exceeds limit ($initialSize > $maxSingleFileBytes bytes)"
            )
        }

        val canMove = isStrictlyInsideRoot(sourceFile, allowedMoveRoot)
        if (!canMove) {
            FileInputStream(sourceFile).use { fis ->
                return stageStream(
                    input = fis,
                    expectedBytes = initialSize,
                    fileName = fileName,
                    mimeType = mimeType,
                )
            }
        }

        // Source is strictly inside allowedMoveRoot: hash & validate size first, then attempt atomic renameTo.
        val vaultId = generateVaultId()
        val safeFileName = sanitizeFileName(fileName)
        val safeMimeType = normalizeMimeType(mimeType)
        val createdAtMs = nowMsProvider()

        val binFinal: File
        val metaFinal: File
        val binTmp: File
        val metaTmp: File
        var reserved = 0L

        synchronized(vaultLock) {
            ensureInitializedLocked()
            if (initialSize > 0L) {
                reserveAdditionalLocked(initialSize, requireExtraDiskSpace = false)
                reserved = initialSize
            }
            binFinal = requireSafeChildLocked("$vaultId$BIN_SUFFIX")
            metaFinal = requireSafeChildLocked("$vaultId$META_SUFFIX")
            binTmp = requireSafeChildLocked("$vaultId$BIN_TMP_SUFFIX")
            metaTmp = requireSafeChildLocked("$vaultId$META_TMP_SUFFIX")
            activeTempFileNames.add(binTmp.name)
            activeTempFileNames.add(metaTmp.name)
        }

        var committed = false
        try {
            val (scannedSize, scannedSha256) = hashFileAndValidateLimit(sourceFile) { currentTotal ->
                if (currentTotal > reserved) {
                    val delta = currentTotal - reserved
                    synchronized(vaultLock) {
                        reserveAdditionalLocked(delta, requireExtraDiskSpace = false)
                        reserved += delta
                    }
                }
            }

            val meta = VaultFileMeta(
                vaultId = vaultId,
                fileName = safeFileName,
                mimeType = safeMimeType,
                sizeBytes = scannedSize,
                sha256 = scannedSha256,
                createdAtMs = createdAtMs,
            )
            writeMetaTempFile(metaTmp, meta)

            val movedDirectly = synchronized(vaultLock) {
                val otherReserved = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                if (committedBytes + otherReserved + scannedSize > maxTotalVaultBytes) {
                    throw VaultQuotaExceededException(
                        "Outbox vault quota exceeded (${committedBytes + otherReserved + scannedSize} > $maxTotalVaultBytes bytes)"
                    )
                }
                if (sourceFile.renameTo(binFinal)) {
                    val actualMovedSize = binFinal.length()
                    if (actualMovedSize != scannedSize) {
                        // File changed concurrently between hashing and renameTo; roll back move and fail safely.
                        binFinal.renameTo(sourceFile)
                        throw IOException("Source file mutated during move adoption")
                    }
                    if (!metaTmp.renameTo(metaFinal)) {
                        binFinal.renameTo(sourceFile)
                        throw IOException("Failed to commit outbox metadata file for $vaultId")
                    }
                    inflightReservedBytes = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                    reserved = 0L
                    committedSizeById[vaultId] = scannedSize
                    committedBytes += scannedSize
                    committed = true
                    true
                } else {
                    false
                }
            }

            if (movedDirectly) {
                return meta
            }

            // Cross-filesystem fallback: stream-copy into binTmp, re-verify digest, atomically commit, then delete source.
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(STREAM_BUFFER_BYTES)
            var copied = 0L
            FileInputStream(sourceFile).use { fis ->
                FileOutputStream(binTmp).use { fos ->
                    while (true) {
                        val read = fis.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        val nextCopied = copied + read.toLong()
                        if (nextCopied > maxSingleFileBytes) {
                            throw VaultQuotaExceededException(
                                "Single outbox attachment exceeds limit ($nextCopied > $maxSingleFileBytes bytes)"
                            )
                        }
                        if (nextCopied > reserved) {
                            val delta = nextCopied - reserved
                            synchronized(vaultLock) {
                                reserveAdditionalLocked(delta)
                                reserved += delta
                            }
                        }
                        fos.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        copied = nextCopied
                    }
                    fos.flush()
                }
            }

            val fallbackMeta = meta.copy(
                sizeBytes = copied,
                sha256 = toHexLower(digest.digest()),
            )
            writeMetaTempFile(metaTmp, fallbackMeta)

            synchronized(vaultLock) {
                val otherReserved = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                if (committedBytes + otherReserved + copied > maxTotalVaultBytes) {
                    throw VaultQuotaExceededException(
                        "Outbox vault quota exceeded (${committedBytes + otherReserved + copied} > $maxTotalVaultBytes bytes)"
                    )
                }
                if (!binTmp.renameTo(binFinal)) {
                    throw IOException("Failed to commit copied outbox file for $vaultId")
                }
                if (!metaTmp.renameTo(metaFinal)) {
                    deleteQuietly(binFinal)
                    throw IOException("Failed to commit copied outbox metadata for $vaultId")
                }
                inflightReservedBytes = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                reserved = 0L
                committedSizeById[vaultId] = copied
                committedBytes += copied
                committed = true
            }

            deleteQuietly(sourceFile)
            return fallbackMeta
        } finally {
            if (!committed && reserved > 0L) {
                synchronized(vaultLock) {
                    inflightReservedBytes = (inflightReservedBytes - reserved).coerceAtLeast(0L)
                }
            }
            synchronized(vaultLock) {
                activeTempFileNames.remove(binTmp.name)
                activeTempFileNames.remove(metaTmp.name)
            }
            deleteQuietly(binTmp)
            deleteQuietly(metaTmp)
        }
    }

    /**
     * Reads metadata for [vaultId], returning `null` if invalid, missing, or corrupted.
     */
    fun getMeta(vaultId: String): VaultFileMeta? {
        if (!isValidVaultId(vaultId)) return null
        val metaFile: File
        val dataFile: File
        synchronized(vaultLock) {
            ensureInitializedLocked()
            metaFile = resolveSafeChildLocked("$vaultId$META_SUFFIX") ?: return null
            dataFile = resolveSafeChildLocked("$vaultId$BIN_SUFFIX") ?: return null
        }
        if (!metaFile.isFile || !dataFile.isFile) return null
        return readMetaFile(metaFile, expectedVaultId = vaultId)
    }

    /**
     * Resolves the committed binary data file for [vaultId] with strict regex + canonical path validation.
     */
    fun resolveDataFile(vaultId: String): File? {
        if (!isValidVaultId(vaultId)) return null
        val dataFile = synchronized(vaultLock) {
            ensureInitializedLocked()
            resolveSafeChildLocked("$vaultId$BIN_SUFFIX")
        } ?: return null
        return if (dataFile.isFile) dataFile else null
    }

    /**
     * Deletes both data and metadata files for [vaultId] and immediately reclaims quota.
     */
    fun delete(vaultId: String): Boolean {
        if (!isValidVaultId(vaultId)) return false
        synchronized(vaultLock) {
            ensureInitializedLocked()
            val binFile = resolveSafeChildLocked("$vaultId$BIN_SUFFIX") ?: return false
            val metaFile = resolveSafeChildLocked("$vaultId$META_SUFFIX") ?: return false
            val binTmp = resolveSafeChildLocked("$vaultId$BIN_TMP_SUFFIX")
            val metaTmp = resolveSafeChildLocked("$vaultId$META_TMP_SUFFIX")

            val existed = binFile.exists() || metaFile.exists()
            val binDeleted = if (binFile.exists()) binFile.delete() else false
            val metaDeleted = if (metaFile.exists()) metaFile.delete() else false
            if (binTmp != null && !activeTempFileNames.contains(binTmp.name)) {
                deleteQuietly(binTmp)
            }
            if (metaTmp != null && !activeTempFileNames.contains(metaTmp.name)) {
                deleteQuietly(metaTmp)
            }

            val prevSize = committedSizeById.remove(vaultId)
            if (prevSize != null) {
                committedBytes = (committedBytes - prevSize).coerceAtLeast(0L)
            } else if (binDeleted) {
                recountCommittedLocked()
            }
            return existed && (binDeleted || metaDeleted || (!binFile.exists() && !metaFile.exists()))
        }
    }

    /**
     * Returns total committed bytes currently stored in the vault.
     */
    fun totalBytes(): Long = synchronized(vaultLock) {
        ensureInitializedLocked()
        committedBytes
    }

    /**
     * Returns bytes currently reserved by in-flight staging/adoption operations.
     */
    fun reservedBytes(): Long = synchronized(vaultLock) {
        ensureInitializedLocked()
        inflightReservedBytes
    }

    /**
     * Returns an immutable snapshot of all committed vault IDs.
     */
    fun listIds(): Set<String> = synchronized(vaultLock) {
        ensureInitializedLocked()
        committedSizeById.keys.toSet()
    }

    /**
     * Removes any leftover `.tmp` files not belonging to active in-flight writes (safe to call on startup).
     */
    fun cleanupOrphanTempFiles(): Int {
        synchronized(vaultLock) {
            ensureInitializedLocked()
            val children = rootDir.listFiles() ?: return 0
            var removed = 0
            for (child in children) {
                if (!child.isFile) continue
                val name = child.name
                if (!name.endsWith(".tmp")) continue
                if (activeTempFileNames.contains(name)) continue
                val safeChild = resolveSafeChildLocked(name) ?: continue
                if (safeChild.delete()) {
                    removed++
                }
            }
            return removed
        }
    }

    /**
     * Cleans up vault entries absent from [activeVaultIds] whose age is at least [minAgeMs].
     * The protection age prevents racing with freshly staged files not yet persisted into WebView IndexedDB.
     */
    fun reconcileOrphans(
        activeVaultIds: Set<String>,
        minAgeMs: Long = DEFAULT_ORPHAN_MIN_AGE_MS,
    ): Int {
        val safeMinAge = minAgeMs.coerceAtLeast(0L)
        synchronized(vaultLock) {
            ensureInitializedLocked()
            val nowMs = nowMsProvider()
            val allCandidateIds = LinkedHashSet<String>()
            allCandidateIds.addAll(committedSizeById.keys)

            val children = rootDir.listFiles()
            if (children != null) {
                for (child in children) {
                    if (!child.isFile) continue
                    val name = child.name
                    if (name.endsWith(META_SUFFIX)) {
                        val id = name.removeSuffix(META_SUFFIX)
                        if (isValidVaultId(id)) {
                            allCandidateIds.add(id)
                        }
                    } else if (name.endsWith(BIN_SUFFIX)) {
                        val id = name.removeSuffix(BIN_SUFFIX)
                        if (isValidVaultId(id)) {
                            allCandidateIds.add(id)
                        }
                    }
                }
            }

            var deletedCount = 0
            for (vaultId in allCandidateIds) {
                if (activeVaultIds.contains(vaultId)) continue

                val binFile = resolveSafeChildLocked("$vaultId$BIN_SUFFIX") ?: continue
                val metaFile = resolveSafeChildLocked("$vaultId$META_SUFFIX") ?: continue
                val meta = if (metaFile.isFile) readMetaFile(metaFile, expectedVaultId = vaultId) else null
                val createdAtMs = when {
                    meta != null && meta.createdAtMs > 0L -> meta.createdAtMs
                    binFile.exists() || metaFile.exists() -> maxOf(binFile.lastModified(), metaFile.lastModified())
                    else -> continue
                }
                val ageMs = nowMs - createdAtMs
                if (ageMs < safeMinAge) continue

                val binExisted = binFile.exists()
                val metaExisted = metaFile.exists()
                deleteQuietly(binFile)
                deleteQuietly(metaFile)
                val prevSize = committedSizeById.remove(vaultId)
                if (prevSize != null) {
                    committedBytes = (committedBytes - prevSize).coerceAtLeast(0L)
                }
                if (binExisted || metaExisted) {
                    deletedCount++
                }
            }

            return deletedCount
        }
    }

    /**
     * Decodes and downsamples an image entry using two-pass `BitmapFactory` options (`inJustDecodeBounds`
     * + `inSampleSize`) and compresses to a JPEG `<= 64 KiB` without loading full-resolution bitmaps into WebView.
     *
     * Safely returns `null` for non-images, corrupt data, or headless JVM test environments lacking Android graphics.
     */
    fun generateThumbnailBytes(
        vaultId: String,
        maxEdgePx: Int = DEFAULT_THUMB_MAX_EDGE_PX,
        quality: Int = DEFAULT_THUMB_QUALITY,
    ): ByteArray? {
        val dataFile = resolveDataFile(vaultId) ?: return null
        val meta = getMeta(vaultId)
        return generateThumbnailBytesForFile(
            dataFile = dataFile,
            mimeType = meta?.mimeType,
            fileName = meta?.fileName ?: dataFile.name,
            maxEdgePx = maxEdgePx,
            quality = quality,
        )
    }

    // ---- Internal helpers ----

    private fun ensureInitializedLocked() {
        if (initialized) return
        if (!rootDir.exists()) {
            rootDir.mkdirs()
        }
        val rootCanonical = rootDir.canonicalFile.path
        canonicalRootPrefix = if (rootCanonical.endsWith(File.separator)) {
            rootCanonical
        } else {
            rootCanonical + File.separator
        }
        recountCommittedLocked()
        initialized = true
    }

    private fun recountCommittedLocked() {
        committedSizeById.clear()
        committedBytes = 0L
        val children = rootDir.listFiles() ?: return
        for (child in children) {
            if (!child.isFile) continue
            val name = child.name
            if (!name.endsWith(BIN_SUFFIX)) continue
            val vaultId = name.removeSuffix(BIN_SUFFIX)
            if (!isValidVaultId(vaultId)) continue
            val size = child.length().coerceAtLeast(0L)
            committedSizeById[vaultId] = size
            committedBytes += size
        }
    }

    @Throws(VaultQuotaExceededException::class)
    private fun reserveAdditionalLocked(additionalBytes: Long, requireExtraDiskSpace: Boolean = true) {
        if (additionalBytes <= 0L) return
        val projected = committedBytes + inflightReservedBytes + additionalBytes
        if (projected > maxTotalVaultBytes) {
            throw VaultQuotaExceededException(
                "Outbox vault quota exceeded ($projected > $maxTotalVaultBytes bytes)"
            )
        }
        if (requireExtraDiskSpace && maxTotalVaultBytes >= 1024L * 1024L * 1024L) {
            val usable = try {
                rootDir.usableSpace
            } catch (_: Throwable) {
                0L
            }
            if (usable > 0L && usable - (inflightReservedBytes + additionalBytes) < MIN_FREE_DISK_BYTES) {
                throw VaultQuotaExceededException(
                    "手机剩余存储空间不足，无法暂存大文件（需至少保留 256 MiB 余量）"
                )
            }
        }
        inflightReservedBytes += additionalBytes
    }

    private fun resolveSafeChildLocked(childName: String): File? {
        if (childName.isEmpty() || childName.contains('/') || childName.contains('\\') || childName.contains("..")) {
            return null
        }
        return try {
            val candidate = File(rootDir, childName)
            val canonical = candidate.canonicalPath
            if (canonical.startsWith(canonicalRootPrefix)) candidate else null
        } catch (_: Throwable) {
            null
        }
    }

    @Throws(IOException::class)
    private fun requireSafeChildLocked(childName: String): File {
        return resolveSafeChildLocked(childName)
            ?: throw SecurityException("Unsafe outbox vault path rejected: $childName")
    }

    @Throws(IOException::class)
    private fun hashFileAndValidateLimit(
        file: File,
        onProgressBytes: (Long) -> Unit,
    ): Pair<Long, String> {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(STREAM_BUFFER_BYTES)
        var total = 0L
        FileInputStream(file).use { fis ->
            while (true) {
                val read = fis.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read.toLong()
                if (total > maxSingleFileBytes) {
                    throw VaultQuotaExceededException(
                        "Single outbox attachment exceeds limit ($total > $maxSingleFileBytes bytes)"
                    )
                }
                onProgressBytes(total)
                digest.update(buffer, 0, read)
            }
        }
        return total to toHexLower(digest.digest())
    }

    @Throws(IOException::class)
    private fun writeMetaTempFile(metaTmp: File, meta: VaultFileMeta) {
        val json = JSONObject()
            .put("vault_id", meta.vaultId)
            .put("file_name", meta.fileName)
            .put("mime_type", meta.mimeType)
            .put("size_bytes", meta.sizeBytes)
            .put("sha256", meta.sha256)
            .put("created_at_ms", meta.createdAtMs)
            .toString()
        FileOutputStream(metaTmp).use { fos ->
            fos.write(json.toByteArray(Charsets.UTF_8))
            fos.flush()
        }
    }

    private fun readMetaFile(metaFile: File, expectedVaultId: String): VaultFileMeta? {
        return try {
            val raw = metaFile.readText(Charsets.UTF_8)
            val obj = JSONObject(raw)
            val vaultId = optCleanString(obj, "vault_id")
            if (vaultId != expectedVaultId || !isValidVaultId(vaultId)) return null
            val fileName = optCleanString(obj, "file_name").ifEmpty { "attachment.bin" }
            val mimeType = optCleanString(obj, "mime_type").ifEmpty { "application/octet-stream" }
            val sizeBytes = obj.optLong("size_bytes", -1L)
            val sha256 = optCleanString(obj, "sha256")
            val createdAtMs = obj.optLong("created_at_ms", 0L)
            if (sizeBytes < 0L || sha256.length != 64) return null
            VaultFileMeta(
                vaultId = vaultId,
                fileName = fileName,
                mimeType = mimeType,
                sizeBytes = sizeBytes,
                sha256 = sha256,
                createdAtMs = createdAtMs,
            )
        } catch (_: Throwable) {
            null
        }
    }

    companion object {
        const val MAX_SINGLE_FILE_BYTES = 4L * 1024L * 1024L * 1024L
        const val MAX_TOTAL_VAULT_BYTES = 4L * 1024L * 1024L * 1024L
        const val MIN_FREE_DISK_BYTES = 256L * 1024L * 1024L
        const val MAX_THUMBNAIL_BYTES = 64 * 1024
        const val STREAM_BUFFER_BYTES = 64 * 1024
        const val DEFAULT_ORPHAN_MIN_AGE_MS = 60_000L
        const val DEFAULT_THUMB_MAX_EDGE_PX = 480
        const val DEFAULT_THUMB_QUALITY = 76

        private const val BIN_SUFFIX = ".bin"
        private const val META_SUFFIX = ".meta.json"
        private const val BIN_TMP_SUFFIX = ".bin.tmp"
        private const val META_TMP_SUFFIX = ".meta.json.tmp"

        private val VAULT_ID_REGEX = Regex("^[a-zA-Z0-9_-]{8,64}$")
        private val INVALID_FILENAME_CHARS_RE = Regex("[\\\\/:*?\"<>|\\u0000-\\u001F\\u007F]+")

        fun isValidVaultId(vaultId: String?): Boolean {
            if (vaultId.isNullOrEmpty()) return false
            return VAULT_ID_REGEX.matches(vaultId)
        }

        fun generateThumbnailBytesForFile(
            dataFile: File,
            mimeType: String?,
            fileName: String,
            maxEdgePx: Int = DEFAULT_THUMB_MAX_EDGE_PX,
            quality: Int = DEFAULT_THUMB_QUALITY,
        ): ByteArray? {
            if (!dataFile.isFile || dataFile.length() <= 0L) return null
            if (mimeType != null && !isPotentialRasterImage(mimeType, fileName)) {
                return null
            }

            val safeMaxEdge = maxEdgePx.coerceIn(64, 1024)
            val initialQuality = quality.coerceIn(30, 95)

            return try {
                val bounds = BitmapFactory.Options().apply {
                    inJustDecodeBounds = true
                }
                BitmapFactory.decodeFile(dataFile.absolutePath, bounds)
                val srcW = bounds.outWidth
                val srcH = bounds.outHeight
                if (srcW <= 0 || srcH <= 0) {
                    return null
                }

                val sampleSize = computeInSampleSize(srcW, srcH, safeMaxEdge)
                val decodeOpts = BitmapFactory.Options().apply {
                    inSampleSize = sampleSize
                    inPreferredConfig = Bitmap.Config.ARGB_8888
                }
                val decoded = BitmapFactory.decodeFile(dataFile.absolutePath, decodeOpts) ?: return null
                var scaled: Bitmap? = null
                var retryScaled: Bitmap? = null
                try {
                    val targetBitmap = scaleDownIfNeeded(decoded, safeMaxEdge)
                    if (targetBitmap !== decoded) {
                        scaled = targetBitmap
                    }
                    val firstAttempt = compressWithinCap(targetBitmap, initialQuality, MAX_THUMBNAIL_BYTES)
                    if (firstAttempt != null) {
                        return firstAttempt
                    }
                    // Secondary fallback: shrink edge once more when high-entropy images stay above 64 KiB.
                    val reducedEdge = (safeMaxEdge * 2 / 3).coerceAtLeast(160)
                    if (maxOf(targetBitmap.width, targetBitmap.height) > reducedEdge) {
                        val smaller = scaleDownIfNeeded(targetBitmap, reducedEdge)
                        if (smaller !== targetBitmap && smaller !== decoded) {
                            retryScaled = smaller
                        }
                        return compressWithinCap(smaller, 56, MAX_THUMBNAIL_BYTES)
                    }
                    null
                } finally {
                    if (retryScaled != null && !retryScaled.isRecycled) {
                        retryScaled.recycle()
                    }
                    if (scaled != null && !scaled.isRecycled) {
                        scaled.recycle()
                    }
                    if (!decoded.isRecycled) {
                        decoded.recycle()
                    }
                }
            } catch (_: Throwable) {
                null
            }
        }

        private fun scaleDownIfNeeded(source: Bitmap, maxEdgePx: Int): Bitmap {
            val w = source.width
            val h = source.height
            if (w <= 0 || h <= 0) return source
            val longest = maxOf(w, h)
            if (longest <= maxEdgePx) return source
            val ratio = maxEdgePx.toFloat() / longest.toFloat()
            val dstW = (w * ratio).toInt().coerceAtLeast(1)
            val dstH = (h * ratio).toInt().coerceAtLeast(1)
            return Bitmap.createScaledBitmap(source, dstW, dstH, true)
        }

        private fun compressWithinCap(
            bitmap: Bitmap,
            initialQuality: Int,
            maxBytes: Int,
        ): ByteArray? {
            var q = initialQuality
            while (q >= 30) {
                val baos = ByteArrayOutputStream()
                val ok = bitmap.compress(Bitmap.CompressFormat.JPEG, q, baos)
                if (!ok) return null
                val bytes = baos.toByteArray()
                if (bytes.isNotEmpty() && bytes.size <= maxBytes) {
                    return bytes
                }
                if (q == 30) break
                q = (q - 12).coerceAtLeast(30)
            }
            return null
        }

        fun isStrictlyInsideRoot(candidate: File, allowedRoot: File?): Boolean {
            if (allowedRoot == null) return false
            return try {
                val rootCanonical = allowedRoot.canonicalFile.path
                val rootPrefix = if (rootCanonical.endsWith(File.separator)) {
                    rootCanonical
                } else {
                    rootCanonical + File.separator
                }
                val candidateCanonical = candidate.canonicalFile.path
                candidateCanonical.startsWith(rootPrefix)
            } catch (_: Throwable) {
                false
            }
        }

        fun computeInSampleSize(srcWidth: Int, srcHeight: Int, maxEdgePx: Int): Int {
            var sample = 1
            val longest = maxOf(srcWidth, srcHeight)
            while (longest / (sample * 2) >= maxEdgePx) {
                sample *= 2
            }
            return sample.coerceAtLeast(1)
        }

        private fun generateVaultId(): String {
            return "ov_${UUID.randomUUID().toString().replace("-", "")}"
        }

        private fun sanitizeFileName(rawName: String?): String {
            val cleaned = rawName
                ?.trim()
                ?.substringAfterLast('/')
                ?.substringAfterLast('\\')
                ?.replace(INVALID_FILENAME_CHARS_RE, "_")
                ?.replace("..", "_")
                ?.trim(' ', '.')
                .orEmpty()
            if (cleaned.isEmpty()) return "attachment.bin"
            return if (cleaned.length > 180) cleaned.substring(0, 180) else cleaned
        }

        private val SAFE_RFC_MIME_RE = Regex("^[a-z0-9][a-z0-9!#\$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#\$&^_.+-]{0,63}$")

        private fun normalizeMimeType(rawMime: String?): String {
            val clean = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
            if (clean.isEmpty() || clean == "*/*" || clean.endsWith("/*")) {
                return "application/octet-stream"
            }
            return if (SAFE_RFC_MIME_RE.matches(clean)) clean else "application/octet-stream"
        }

        private fun isPotentialRasterImage(mimeType: String, fileName: String): Boolean {
            val mime = mimeType.trim().lowercase(Locale.ROOT)
            if (mime.contains("svg")) return false
            if (mime.startsWith("image/")) return true
            if (mime.isNotEmpty() && mime != "application/octet-stream") {
                return false
            }
            val lower = fileName.lowercase(Locale.ROOT)
            return lower.endsWith(".jpg") ||
                lower.endsWith(".jpeg") ||
                lower.endsWith(".png") ||
                lower.endsWith(".webp") ||
                lower.endsWith(".gif") ||
                lower.endsWith(".bmp") ||
                lower.endsWith(".heic") ||
                lower.endsWith(".heif") ||
                lower.endsWith(".avif")
        }

        private fun optCleanString(obj: JSONObject, key: String): String {
            if (!obj.has(key) || obj.isNull(key)) return ""
            return obj.optString(key, "").trim()
        }

        private fun toHexLower(bytes: ByteArray): String {
            val sb = StringBuilder(bytes.size * 2)
            for (b in bytes) {
                sb.append(String.format(Locale.ROOT, "%02x", b))
            }
            return sb.toString()
        }

        private fun deleteQuietly(file: File?) {
            if (file == null) return
            try {
                if (file.exists()) {
                    file.delete()
                }
            } catch (_: Throwable) {
            }
        }
    }
}
