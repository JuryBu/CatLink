package io.github.jurybu.catlink

import android.content.Context
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipInputStream

data class ActiveWebOta(
    val dir: File,
    val version: String,
    val slot: String,
)

object WebOtaManager {

    const val OTA_ROOT_DIR_NAME: String = "web_ota"
    const val SLOT_A: String = "slot_a"
    const val SLOT_B: String = "slot_b"
    const val ACTIVE_STATE_FILE_NAME: String = "active.json"
    const val ACTIVE_STATE_TMP_FILE_NAME: String = "active.json.tmp"

    const val MIN_BUNDLE_ZIP_BYTES: Long = 4L * 1024L
    const val MAX_BUNDLE_ZIP_BYTES: Long = 16L * 1024L * 1024L
    const val MAX_EXTRACTED_TOTAL_BYTES: Long = 48L * 1024L * 1024L
    const val MAX_EXTRACTED_FILE_BYTES: Long = 16L * 1024L * 1024L
    const val MAX_EXTRACTED_FILES: Int = 500
    const val MAX_UNHEALTHY_BOOT_ATTEMPTS: Int = 2

    private const val STREAM_BUFFER_BYTES: Int = 32 * 1024
    private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")
    private val DIGITS_ONLY_REGEX = Regex("^\\d+$")
    private val LEADING_DIGITS_REGEX = Regex("^\\d+")

    private val stateLock = Any()

    private data class OtaState(
        val slot: String,
        val version: String,
        val baseVersionCode: Int,
        val sha256: String,
        val installedAtMs: Long,
        val bootAttempts: Int,
        val healthy: Boolean,
    ) {
        fun toJsonObject(): JSONObject {
            return JSONObject()
                .put("slot", slot)
                .put("version", version)
                .put("base_version_code", baseVersionCode)
                .put("sha256", sha256)
                .put("installed_at_ms", installedAtMs)
                .put("boot_attempts", bootAttempts)
                .put("healthy", healthy)
        }
    }

    private data class ParsedSemver(
        val coreSegments: List<Long>,
        val prerelease: List<String>,
    )

    fun normalizeVersion(raw: String): String {
        val trimmed = raw.trim()
        var idx = 0
        while (idx < trimmed.length && (trimmed[idx] == 'v' || trimmed[idx] == 'V')) {
            idx++
        }
        return trimmed.substring(idx).trim()
    }

    fun isSafeZipEntryPath(entryName: String): Boolean {
        if (entryName.isEmpty() || entryName.isBlank()) return false
        if (entryName.startsWith('/') || entryName.startsWith('\\')) return false
        for (ch in entryName) {
            val code = ch.code
            if (code < 0x20 || code == 0x7f) return false
            if (ch == '\\' || ch == ':') return false
        }
        val normalized = if (entryName.endsWith('/')) {
            entryName.dropLast(1)
        } else {
            entryName
        }
        if (normalized.isEmpty()) return false

        val segments = normalized.split('/')
        for (segment in segments) {
            if (segment.isEmpty()) return false
            if (segment == "." || segment == "..") return false
            if (segment.isBlank()) return false
        }
        return true
    }

    fun isValidZipHeader(bytes: ByteArray): Boolean {
        if (bytes.size < 4) return false
        return bytes[0] == 0x50.toByte() &&
            bytes[1] == 0x4B.toByte() &&
            bytes[2] == 0x03.toByte() &&
            bytes[3] == 0x04.toByte()
    }

    fun compareSemver(a: String, b: String): Int {
        val pa = parseSemver(a)
        val pb = parseSemver(b)
        val maxCore = maxOf(pa.coreSegments.size, pb.coreSegments.size)
        for (i in 0 until maxCore) {
            val va = if (i < pa.coreSegments.size) pa.coreSegments[i] else 0L
            val vb = if (i < pb.coreSegments.size) pb.coreSegments[i] else 0L
            if (va != vb) {
                return if (va > vb) 1 else -1
            }
        }

        val aHasPre = pa.prerelease.isNotEmpty()
        val bHasPre = pb.prerelease.isNotEmpty()
        if (!aHasPre && !bHasPre) return 0
        if (!aHasPre && bHasPre) return 1
        if (aHasPre && !bHasPre) return -1

        val maxPre = maxOf(pa.prerelease.size, pb.prerelease.size)
        for (i in 0 until maxPre) {
            val idA = pa.prerelease.getOrNull(i) ?: return -1
            val idB = pb.prerelease.getOrNull(i) ?: return 1
            if (idA == idB) continue

            val numA = if (DIGITS_ONLY_REGEX.matches(idA)) idA.toLongOrNull() else null
            val numB = if (DIGITS_ONLY_REGEX.matches(idB)) idB.toLongOrNull() else null
            if (numA != null && numB != null) {
                return if (numA > numB) 1 else -1
            }
            if (numA != null && numB == null) return -1
            if (numA == null && numB != null) return 1
            val cmp = idA.compareTo(idB)
            if (cmp != 0) return if (cmp > 0) 1 else -1
        }
        return 0
    }

    fun shouldUseOtaSlot(
        otaVersion: String,
        otaBaseVersionCode: Int,
        apkVersionName: String,
        apkVersionCode: Int,
        bootAttempts: Int,
        healthy: Boolean,
    ): Boolean {
        if (apkVersionCode > otaBaseVersionCode) return false
        if (!healthy && bootAttempts >= MAX_UNHEALTHY_BOOT_ATTEMPTS) return false
        val normalizedOta = normalizeVersion(otaVersion)
        if (normalizedOta.isBlank()) return false
        if (compareSemver(normalizedOta, apkVersionName) <= 0) return false
        return true
    }

    fun resolveActiveWebDir(
        context: Context,
        apkVersionName: String,
        apkVersionCode: Int,
    ): ActiveWebOta? {
        return resolveActiveWebDirInFilesDir(
            filesDir = resolveFilesDir(context),
            apkVersionName = apkVersionName,
            apkVersionCode = apkVersionCode,
        )
    }

    /**
     * Pure read-only lookup of a healthy active Web OTA directory for auxiliary viewers
     * (e.g. AttachmentViewerActivity Markdown reader). Never mutates bootAttempts or cleans slots.
     */
    fun peekHealthyActiveWebDir(
        context: Context,
        apkVersionName: String,
        apkVersionCode: Int,
        requiredFileName: String = "index.html",
    ): File? {
        return peekHealthyActiveWebDirInFilesDir(
            filesDir = resolveFilesDir(context),
            apkVersionName = apkVersionName,
            apkVersionCode = apkVersionCode,
            requiredFileName = requiredFileName,
        )
    }

    internal fun peekHealthyActiveWebDirInFilesDir(
        filesDir: File,
        apkVersionName: String,
        apkVersionCode: Int,
        requiredFileName: String = "index.html",
    ): File? = synchronized(stateLock) {
        val otaRoot = File(filesDir, OTA_ROOT_DIR_NAME)
        val stateFile = File(otaRoot, ACTIVE_STATE_FILE_NAME)
        if (!stateFile.isFile) return@synchronized null
        val state = readStateLocked(stateFile) ?: return@synchronized null
        if (!state.healthy) return@synchronized null
        if (state.slot != SLOT_A && state.slot != SLOT_B) return@synchronized null
        val usable = shouldUseOtaSlot(
            otaVersion = state.version,
            otaBaseVersionCode = state.baseVersionCode,
            apkVersionName = apkVersionName,
            apkVersionCode = apkVersionCode,
            bootAttempts = state.bootAttempts,
            healthy = state.healthy,
        )
        if (!usable) return@synchronized null
        val slotDir = File(otaRoot, state.slot)
        val required = File(slotDir, requiredFileName)
        if (!slotDir.isDirectory || !required.isFile || required.length() <= 0L) {
            return@synchronized null
        }
        slotDir
    }

    fun markBootHealthy(context: Context): Boolean {
        return markBootHealthyInFilesDir(resolveFilesDir(context))
    }

    fun getStatusJson(context: Context): JSONObject {
        return getStatusJsonInFilesDir(resolveFilesDir(context))
    }

    fun installBundleFromZipFile(
        context: Context,
        zipFile: File,
        expectedSha256: String,
        targetVersion: String,
        apkVersionCode: Int,
    ): Result<ActiveWebOta> {
        return installBundleFromZipFileInFilesDir(
            filesDir = resolveFilesDir(context),
            zipFile = zipFile,
            expectedSha256 = expectedSha256,
            targetVersion = targetVersion,
            apkVersionCode = apkVersionCode,
        )
    }

    internal fun resolveActiveWebDirInFilesDir(
        filesDir: File,
        apkVersionName: String,
        apkVersionCode: Int,
    ): ActiveWebOta? = synchronized(stateLock) {
        val otaRoot = File(filesDir, OTA_ROOT_DIR_NAME)
        val stateFile = File(otaRoot, ACTIVE_STATE_FILE_NAME)
        if (!stateFile.isFile) {
            return@synchronized null
        }

        val state = readStateLocked(stateFile)
        if (state == null) {
            cleanupOtaRootLocked(otaRoot)
            return@synchronized null
        }

        if (state.slot != SLOT_A && state.slot != SLOT_B) {
            cleanupOtaRootLocked(otaRoot)
            return@synchronized null
        }

        val slotDir = File(otaRoot, state.slot)
        val indexFile = File(slotDir, "index.html")
        if (!slotDir.isDirectory || !indexFile.isFile || indexFile.length() <= 0L) {
            cleanupOtaRootLocked(otaRoot)
            return@synchronized null
        }

        val usable = shouldUseOtaSlot(
            otaVersion = state.version,
            otaBaseVersionCode = state.baseVersionCode,
            apkVersionName = apkVersionName,
            apkVersionCode = apkVersionCode,
            bootAttempts = state.bootAttempts,
            healthy = state.healthy,
        )
        if (!usable) {
            cleanupOtaRootLocked(otaRoot)
            return@synchronized null
        }

        if (!state.healthy) {
            val updated = state.copy(bootAttempts = state.bootAttempts + 1)
            try {
                writeStateAtomicallyLocked(otaRoot, updated)
            } catch (_: Exception) {
                cleanupOtaRootLocked(otaRoot)
                return@synchronized null
            }
        }

        ActiveWebOta(
            dir = slotDir,
            version = state.version,
            slot = state.slot,
        )
    }

    internal fun markBootHealthyInFilesDir(filesDir: File): Boolean = synchronized(stateLock) {
        val otaRoot = File(filesDir, OTA_ROOT_DIR_NAME)
        val stateFile = File(otaRoot, ACTIVE_STATE_FILE_NAME)
        if (!stateFile.isFile) return@synchronized false

        val state = readStateLocked(stateFile) ?: return@synchronized false
        if (state.slot != SLOT_A && state.slot != SLOT_B) return@synchronized false
        val slotDir = File(otaRoot, state.slot)
        val indexFile = File(slotDir, "index.html")
        if (!slotDir.isDirectory || !indexFile.isFile || indexFile.length() <= 0L) {
            return@synchronized false
        }

        if (state.healthy && state.bootAttempts == 0) {
            return@synchronized true
        }

        val updated = state.copy(
            healthy = true,
            bootAttempts = 0,
        )
        return@synchronized try {
            writeStateAtomicallyLocked(otaRoot, updated)
            true
        } catch (_: Exception) {
            false
        }
    }

    internal fun getStatusJsonInFilesDir(filesDir: File): JSONObject = synchronized(stateLock) {
        val otaRoot = File(filesDir, OTA_ROOT_DIR_NAME)
        val stateFile = File(otaRoot, ACTIVE_STATE_FILE_NAME)
        val state = if (stateFile.isFile) readStateLocked(stateFile) else null
        val isSlotReady = state != null &&
            (state.slot == SLOT_A || state.slot == SLOT_B) &&
            state.version.isNotBlank() &&
            (state.healthy || state.bootAttempts <= MAX_UNHEALTHY_BOOT_ATTEMPTS) &&
            File(File(otaRoot, state.slot), "index.html").let { it.isFile && it.length() > 0L }

        if (!isSlotReady || state == null) {
            return@synchronized JSONObject()
                .put("active", false)
                .put("version", "")
                .put("slot", "")
        }

        return@synchronized JSONObject()
            .put("active", true)
            .put("version", state.version)
            .put("slot", state.slot)
    }

    internal fun installBundleFromZipFileInFilesDir(
        filesDir: File,
        zipFile: File,
        expectedSha256: String,
        targetVersion: String,
        apkVersionCode: Int,
    ): Result<ActiveWebOta> {
        val trimmedSha = expectedSha256.trim()
        if (!SHA256_HEX_REGEX.matches(trimmedSha)) {
            return Result.failure(IllegalArgumentException("缺少有效的 64 位 SHA-256 校验值"))
        }
        val normalizedSha = trimmedSha.lowercase(Locale.ROOT)

        val normalizedVersion = normalizeVersion(targetVersion)
        if (normalizedVersion.isBlank()) {
            return Result.failure(IllegalArgumentException("流量包目标版本号无效"))
        }

        if (!zipFile.isFile) {
            return Result.failure(IOException("流量更新包文件不存在"))
        }

        val fileLength = zipFile.length()
        if (fileLength < MIN_BUNDLE_ZIP_BYTES || fileLength > MAX_BUNDLE_ZIP_BYTES) {
            return Result.failure(
                SecurityException(
                    "流量更新包体积超出安全范围（需在 4 KiB 至 16 MiB 之间）"
                )
            )
        }

        val actualSha256 = try {
            verifyHeaderAndComputeSha256(zipFile)
        } catch (e: Exception) {
            return Result.failure(e)
        }
        if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha256, normalizedSha)) {
            return Result.failure(SecurityException("流量更新包 SHA-256 校验失败，已自动拦截"))
        }

        return synchronized(stateLock) {
            val otaRoot = File(filesDir, OTA_ROOT_DIR_NAME)
            if (!otaRoot.exists() && !otaRoot.mkdirs()) {
                return@synchronized Result.failure(IOException("无法创建流量更新存储目录"))
            }
            if (!otaRoot.isDirectory) {
                return@synchronized Result.failure(IOException("流量更新存储路径不可用"))
            }

            val currentState = File(otaRoot, ACTIVE_STATE_FILE_NAME)
                .takeIf { it.isFile }
                ?.let { readStateLocked(it) }
            val targetSlot = if (currentState?.slot == SLOT_A) SLOT_B else SLOT_A
            val targetSlotDir = File(otaRoot, targetSlot)

            try {
                deleteRecursivelyQuietly(targetSlotDir)
                if (!targetSlotDir.mkdirs()) {
                    throw IOException("无法初始化热更新目标槽位目录")
                }

                extractZipSafely(zipFile, targetSlotDir)
                validateExtractedBundleLayout(targetSlotDir)

                val newState = OtaState(
                    slot = targetSlot,
                    version = normalizedVersion,
                    baseVersionCode = apkVersionCode,
                    sha256 = normalizedSha,
                    installedAtMs = System.currentTimeMillis(),
                    bootAttempts = 0,
                    healthy = false,
                )
                writeStateAtomicallyLocked(otaRoot, newState)

                Result.success(
                    ActiveWebOta(
                        dir = targetSlotDir.canonicalFile,
                        version = normalizedVersion,
                        slot = targetSlot,
                    )
                )
            } catch (e: Exception) {
                deleteRecursivelyQuietly(targetSlotDir)
                Result.failure(e)
            }
        }
    }

    private fun verifyHeaderAndComputeSha256(zipFile: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val header = ByteArray(4)
        var headerFilled = 0
        val buffer = ByteArray(STREAM_BUFFER_BYTES)

        FileInputStream(zipFile).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue

                if (headerFilled < 4) {
                    val take = minOf(4 - headerFilled, read)
                    System.arraycopy(buffer, 0, header, headerFilled, take)
                    headerFilled += take
                    if (headerFilled == 4 && !isValidZipHeader(header)) {
                        throw SecurityException("流量更新包不是有效的 ZIP 归档")
                    }
                }
                digest.update(buffer, 0, read)
            }
        }

        if (headerFilled < 4 || !isValidZipHeader(header)) {
            throw SecurityException("流量更新包不是有效的 ZIP 归档")
        }
        return CatLinkRelayCrypto.toHex(digest.digest())
    }

    private fun extractZipSafely(zipFile: File, targetSlotDir: File) {
        val canonicalSlotRoot = targetSlotDir.canonicalFile
        val canonicalPrefix = canonicalSlotRoot.path + File.separator
        val buffer = ByteArray(STREAM_BUFFER_BYTES)
        var extractedFiles = 0
        var totalExtractedBytes = 0L

        ZipInputStream(BufferedInputStream(FileInputStream(zipFile))).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                try {
                    val rawName = entry.name ?: throw SecurityException("流量包包含空条目名称")
                    if (!isSafeZipEntryPath(rawName)) {
                        throw SecurityException("流量包包含不安全路径条目，已拦截 Zip-Slip")
                    }

                    val cleanRelativePath = rawName.removeSuffix("/")
                    val destFile = File(canonicalSlotRoot, cleanRelativePath)
                    val canonicalDest = destFile.canonicalFile
                    val insideSlot = canonicalDest == canonicalSlotRoot ||
                        canonicalDest.path.startsWith(canonicalPrefix)
                    if (!insideSlot) {
                        throw SecurityException("流量包解压路径越界，已拦截 Zip-Slip")
                    }

                    if (entry.isDirectory) {
                        if (!canonicalDest.exists() && !canonicalDest.mkdirs()) {
                            throw IOException("无法创建解压子目录")
                        }
                    } else {
                        extractedFiles++
                        if (extractedFiles > MAX_EXTRACTED_FILES) {
                            throw SecurityException("流量包文件数量超过 500 个安全上限")
                        }

                        val parentDir = canonicalDest.parentFile
                        if (parentDir != null) {
                            val canonicalParent = parentDir.canonicalFile
                            val parentInsideSlot = canonicalParent == canonicalSlotRoot ||
                                canonicalParent.path.startsWith(canonicalPrefix)
                            if (!parentInsideSlot) {
                                throw SecurityException("流量包父目录路径越界，已拦截 Zip-Slip")
                            }
                            if (!canonicalParent.exists() && !canonicalParent.mkdirs()) {
                                throw IOException("无法创建解压父目录")
                            }
                        }

                        var entryBytes = 0L
                        FileOutputStream(canonicalDest, false).use { output ->
                            while (true) {
                                val read = zis.read(buffer)
                                if (read < 0) break
                                if (read == 0) continue

                                entryBytes += read.toLong()
                                if (entryBytes > MAX_EXTRACTED_FILE_BYTES) {
                                    throw SecurityException("流量包单文件体积超过 16 MiB 安全上限")
                                }
                                totalExtractedBytes += read.toLong()
                                if (totalExtractedBytes > MAX_EXTRACTED_TOTAL_BYTES) {
                                    throw SecurityException("流量包解压总体积超过 48 MiB 安全上限")
                                }
                                output.write(buffer, 0, read)
                            }
                            output.flush()
                        }
                    }
                } finally {
                    try {
                        zis.closeEntry()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    private fun validateExtractedBundleLayout(slotDir: File) {
        val indexHtml = File(slotDir, "index.html")
        if (!indexHtml.isFile || indexHtml.length() <= 0L) {
            throw IllegalArgumentException("流量包缺少有效的 index.html 入口文件")
        }

        val assetsDir = File(slotDir, "assets")
        if (!assetsDir.isDirectory) {
            throw IllegalArgumentException("流量包缺少 assets 资源目录")
        }
        val assetFiles = assetsDir.listFiles() ?: emptyArray()
        val hasEntryJs = assetFiles.any { file ->
            file.isFile &&
                file.length() > 0L &&
                file.name.startsWith("index-") &&
                file.name.endsWith(".js")
        }
        if (!hasEntryJs) {
            throw IllegalArgumentException("流量包缺少有效的 assets/index-*.js 入口脚本")
        }
    }

    private fun readStateLocked(stateFile: File): OtaState? {
        return try {
            val raw = stateFile.readText(Charsets.UTF_8)
            val obj = JSONObject(raw)
            val slot = obj.optString("slot", "").trim()
            val version = normalizeVersion(obj.optString("version", ""))
            val baseVersionCode = obj.optInt("base_version_code", -1)
            val sha256 = obj.optString("sha256", "").trim().lowercase(Locale.ROOT)
            val installedAtMs = obj.optLong("installed_at_ms", 0L)
            val bootAttempts = obj.optInt("boot_attempts", 0).coerceAtLeast(0)
            val healthy = obj.optBoolean("healthy", false)
            if (slot.isEmpty() || version.isEmpty() || baseVersionCode < 0) {
                null
            } else {
                OtaState(
                    slot = slot,
                    version = version,
                    baseVersionCode = baseVersionCode,
                    sha256 = sha256,
                    installedAtMs = installedAtMs,
                    bootAttempts = bootAttempts,
                    healthy = healthy,
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun writeStateAtomicallyLocked(otaRoot: File, state: OtaState) {
        if (!otaRoot.exists() && !otaRoot.mkdirs()) {
            throw IOException("无法创建流量更新状态目录")
        }
        val stateFile = File(otaRoot, ACTIVE_STATE_FILE_NAME)
        val tmpFile = File(otaRoot, ACTIVE_STATE_TMP_FILE_NAME)
        val payloadBytes = state.toJsonObject().toString().toByteArray(Charsets.UTF_8)

        FileOutputStream(tmpFile, false).use { fos ->
            fos.write(payloadBytes)
            fos.flush()
            try {
                fos.fd.sync()
            } catch (_: Throwable) {
            }
        }

        try {
            if (tmpFile.renameTo(stateFile)) {
                return
            }
        } catch (_: Exception) {
        }

        try {
            Files.move(
                tmpFile.toPath(),
                stateFile.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
            return
        } catch (_: Exception) {
        }

        try {
            Files.move(
                tmpFile.toPath(),
                stateFile.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            return
        } catch (_: Exception) {
        }

        if (stateFile.exists() && !stateFile.delete()) {
            throw IOException("无法清理旧的热更新状态文件")
        }
        if (!tmpFile.renameTo(stateFile)) {
            throw IOException("无法原子写入热更新状态文件")
        }
    }

    private fun cleanupOtaRootLocked(otaRoot: File) {
        deleteQuietly(File(otaRoot, ACTIVE_STATE_FILE_NAME))
        deleteQuietly(File(otaRoot, ACTIVE_STATE_TMP_FILE_NAME))
        deleteRecursivelyQuietly(File(otaRoot, SLOT_A))
        deleteRecursivelyQuietly(File(otaRoot, SLOT_B))
    }

    private fun parseSemver(raw: String): ParsedSemver {
        val cleaned = normalizeVersion(raw)
        val withoutBuild = cleaned.substringBefore('+')
        val dashIdx = withoutBuild.indexOf('-')
        val corePart = if (dashIdx >= 0) withoutBuild.substring(0, dashIdx) else withoutBuild
        val prePart = if (dashIdx >= 0) withoutBuild.substring(dashIdx + 1) else ""

        val coreSegments = if (corePart.isBlank()) {
            listOf(0L)
        } else {
            corePart.split('.').map { seg ->
                val match = LEADING_DIGITS_REGEX.find(seg.trim())
                match?.value?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
            }
        }

        val prerelease = if (prePart.isBlank()) {
            emptyList()
        } else {
            prePart.split('.').map { it.trim() }.filter { it.isNotEmpty() }
        }

        return ParsedSemver(
            coreSegments = coreSegments,
            prerelease = prerelease,
        )
    }

    private fun resolveFilesDir(context: Context): File {
        val appContext = context.applicationContext ?: context
        return appContext.filesDir
    }

    private fun deleteQuietly(file: File) {
        try {
            if (file.exists()) {
                file.delete()
            }
        } catch (_: Exception) {
        }
    }

    private fun deleteRecursivelyQuietly(target: File) {
        try {
            if (target.exists()) {
                target.deleteRecursively()
            }
        } catch (_: Exception) {
        }
    }
}
