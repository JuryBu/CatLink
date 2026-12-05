package io.github.jurybu.catlink

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

object AppSelfUpdater {

    const val UPDATES_DIR_NAME: String = "updates"
    const val APK_FILE_NAME: String = "catlink-update.apk"
    const val APK_TEMP_FILE_NAME: String = "catlink-update.apk.tmp"
    const val MAX_APK_BYTES: Long = 64L * 1024L * 1024L
    const val MIN_APK_BYTES: Long = 64L * 1024L

    private const val STREAM_BUFFER_BYTES: Int = 64 * 1024
    private const val PROGRESS_INTERVAL_NS: Long = 200_000_000L
    private const val APK_MIME_TYPE: String = "application/vnd.android.package-archive"
    private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")

    private val downloadInFlight = AtomicBoolean(false)
    private val pendingApkFile = AtomicReference<File?>(null)

    @Volatile
    private var pendingVersionTag: String = ""

    private val downloadExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-self-updater").apply {
            isDaemon = true
        }
    }

    private val cleanupExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-update-cleanup").apply {
            isDaemon = true
        }
    }

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    fun validateUpdateRequest(downloadUrl: String, expectedSha256: String): Result<Unit> {
        if (downloadUrl.isEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不能为空"))
        }
        if (containsControlChar(downloadUrl)) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法控制字符或换行"))
        }
        val trimmedUrl = downloadUrl.trim()
        if (trimmedUrl.isEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不能为空"))
        }
        if (trimmedUrl.any { it.isWhitespace() }) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法空白字符"))
        }
        if (trimmedUrl.contains('\\')) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法反斜杠字符"))
        }
        if (!trimmedUrl.startsWith("https://", ignoreCase = true)) {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (trimmedUrl.startsWith("https:///", ignoreCase = true)) {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }

        val uri = try {
            URI(trimmedUrl)
        } catch (_: Exception) {
            return Result.failure(IllegalArgumentException("更新包下载地址格式无效"))
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "https") {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (uri.rawUserInfo != null) {
            return Result.failure(IllegalArgumentException("更新包下载地址不允许包含认证凭据"))
        }
        val uriHost = uri.host?.trim().orEmpty()
        if (uri.rawAuthority.isNullOrBlank() || uriHost.isEmpty() || uriHost == ".") {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }

        val parsedUrl = trimmedUrl.toHttpUrlOrNull()
            ?: return Result.failure(IllegalArgumentException("更新包下载地址无法解析"))
        if (!parsedUrl.isHttps) {
            return Result.failure(IllegalArgumentException("更新包仅允许通过 HTTPS 协议下载"))
        }
        if (parsedUrl.host.isBlank() || parsedUrl.host == ".") {
            return Result.failure(IllegalArgumentException("更新包下载地址缺少有效主机名"))
        }
        if (parsedUrl.username.isNotEmpty() || parsedUrl.password.isNotEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不允许包含认证凭据"))
        }

        if (expectedSha256.isEmpty() || containsControlChar(expectedSha256)) {
            return Result.failure(IllegalArgumentException("缺少有效的 64 位 SHA-256 校验值，已拒绝无校验安装"))
        }
        val trimmedSha = expectedSha256.trim()
        if (!SHA256_HEX_REGEX.matches(trimmedSha)) {
            return Result.failure(IllegalArgumentException("SHA-256 校验值必须为 64 位十六进制字符串"))
        }

        return Result.success(Unit)
    }

    fun isValidApkHeader(headerBytes: ByteArray): Boolean {
        if (headerBytes.size < 4) return false
        return headerBytes[0] == 0x50.toByte() &&
            headerBytes[1] == 0x4B.toByte() &&
            headerBytes[2] == 0x03.toByte() &&
            headerBytes[3] == 0x04.toByte()
    }

    fun isValidApkFile(file: File, minBytes: Long = MIN_APK_BYTES): Boolean {
        if (!file.isFile) return false
        val length = file.length()
        if (length < minBytes || length > MAX_APK_BYTES) return false
        val header = ByteArray(4)
        return try {
            FileInputStream(file).use { input ->
                var readTotal = 0
                while (readTotal < 4) {
                    val n = input.read(header, readTotal, 4 - readTotal)
                    if (n < 0) return false
                    readTotal += n
                }
            }
            isValidApkHeader(header)
        } catch (_: Exception) {
            false
        }
    }

    fun cleanupOldUpdateFiles(cacheDir: File): Int {
        val updatesDir = File(cacheDir, UPDATES_DIR_NAME)
        if (!updatesDir.isDirectory) return 0
        val children = updatesDir.listFiles() ?: return 0
        var deletedCount = 0
        for (child in children) {
            if (!child.isFile) continue
            val lowerName = child.name.lowercase(Locale.ROOT)
            if (lowerName.endsWith(".apk") || lowerName.endsWith(".tmp")) {
                if (child.delete()) {
                    deletedCount++
                }
            }
        }
        return deletedCount
    }

    fun cleanupOldUpdateFilesAsync(cacheDir: File) {
        try {
            cleanupExecutor.execute {
                if (downloadInFlight.get() || pendingApkFile.get() != null) {
                    return@execute
                }
                try {
                    cleanupOldUpdateFiles(cacheDir)
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    fun canInstallPackages(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                context.packageManager.canRequestPackageInstalls()
            } catch (_: Exception) {
                false
            }
        } else {
            true
        }
    }

    fun hasPendingInstall(): Boolean {
        val file = pendingApkFile.get() ?: return false
        return file.isFile && file.length() >= MIN_APK_BYTES
    }

    fun startDownloadAndInstall(
        context: Context,
        downloadUrl: String,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ): JSONObject {
        if (!downloadInFlight.compareAndSet(false, true)) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有更新正在下载中")
        }

        val validation = validateUpdateRequest(downloadUrl, expectedSha256)
        if (validation.isFailure) {
            downloadInFlight.set(false)
            val errMsg = validation.exceptionOrNull()?.message ?: "更新请求参数无效"
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val appContext = context.applicationContext
        val normalizedUrl = downloadUrl.trim()
        val normalizedSha = expectedSha256.trim().lowercase(Locale.ROOT)
        val safeVersionTag = versionTag.trim()
        pendingApkFile.set(null)
        pendingVersionTag = safeVersionTag

        try {
            downloadExecutor.execute {
                runDownloadAndInstall(
                    appContext = appContext,
                    downloadUrl = normalizedUrl,
                    expectedSha256 = normalizedSha,
                    versionTag = safeVersionTag,
                    onProgress = onProgress,
                )
            }
        } catch (e: Exception) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "无法启动更新下载任务: ${e.message ?: "未知错误"}")
        }

        return JSONObject()
            .put("started", true)
            .put("version_tag", safeVersionTag)
    }

    fun resumePendingInstall(context: Context, onProgress: (JSONObject) -> Unit): JSONObject {
        val apkFile = pendingApkFile.get()
        if (apkFile == null || !isValidApkFile(apkFile)) {
            if (apkFile != null) {
                pendingApkFile.compareAndSet(apkFile, null)
            }
            val msg = "没有待安装的更新包"
            return JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }

        val appContext = context.applicationContext
        if (!canInstallPackages(appContext)) {
            triggerSystemInstaller(appContext, apkFile, pendingVersionTag, onProgress)
            val msg = "请开启「允许安装未知应用」权限，开启后返回自动安装"
            return JSONObject()
                .put("ok", false)
                .put("need_permission", true)
                .put("error", msg)
                .put("message", msg)
        }

        if (!pendingApkFile.compareAndSet(apkFile, null)) {
            val msg = "安装请求正在处理中"
            return JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }

        val launched = triggerSystemInstaller(appContext, apkFile, pendingVersionTag, onProgress)
        return if (launched) {
            JSONObject()
                .put("ok", true)
                .put("message", "已校验通过，正在调起系统覆盖安装...")
        } else {
            pendingApkFile.compareAndSet(null, apkFile)
            val msg = "调起系统安装器失败"
            JSONObject()
                .put("ok", false)
                .put("error", msg)
                .put("message", msg)
        }
    }

    private fun runDownloadAndInstall(
        appContext: Context,
        downloadUrl: String,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ) {
        val updatesDir = File(appContext.cacheDir, UPDATES_DIR_NAME)
        val tmpFile = File(updatesDir, APK_TEMP_FILE_NAME)
        val targetApkFile = File(updatesDir, APK_FILE_NAME)
        var downloadedBytes = 0L
        var totalBytes = 0L

        try {
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                throw IOException("无法创建更新缓存目录")
            }
            if (!updatesDir.isDirectory) {
                throw IOException("更新缓存路径不可用")
            }
            if (tmpFile.exists()) {
                tmpFile.delete()
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "downloading",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = "正在下载更新包...",
                ),
            )

            val request = Request.Builder()
                .url(downloadUrl)
                .header("Accept", "application/vnd.android.package-archive, application/octet-stream, */*")
                .get()
                .build()

            val digest = MessageDigest.getInstance("SHA-256")
            val headerMagic = ByteArray(4)
            var headerFilled = 0
            var expectedContentLength = -1L

            httpClient.newCall(request).execute().use { response ->
                if (!response.request.url.isHttps) {
                    throw SecurityException("更新下载被重定向到非 HTTPS 地址，已自动拦截")
                }
                if (!response.isSuccessful) {
                    throw IOException("下载更新包失败（HTTP ${response.code}）")
                }

                val body = response.body ?: throw IOException("更新包响应内容为空")
                expectedContentLength = body.contentLength()
                if (expectedContentLength > MAX_APK_BYTES) {
                    throw SecurityException("安装包体积超过 64 MiB 安全上限，已中止下载")
                }
                totalBytes = if (expectedContentLength > 0L) expectedContentLength else 0L

                val buffer = ByteArray(STREAM_BUFFER_BYTES)
                var lastEmitNs = System.nanoTime()

                body.byteStream().use { input ->
                    FileOutputStream(tmpFile, false).use { output ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue

                            downloadedBytes += read.toLong()
                            if (downloadedBytes > MAX_APK_BYTES) {
                                throw SecurityException("安装包体积超过 64 MiB 安全上限，已中止下载")
                            }

                            if (headerFilled < 4) {
                                val take = minOf(4 - headerFilled, read)
                                System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                                headerFilled += take
                                if (headerFilled == 4 && !isValidApkHeader(headerMagic)) {
                                    throw SecurityException("下载文件不是有效的 APK 安装包，已自动拦截")
                                }
                            }

                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)

                            val nowNs = System.nanoTime()
                            if (nowNs - lastEmitNs >= PROGRESS_INTERVAL_NS) {
                                lastEmitNs = nowNs
                                val percent = computePercent(downloadedBytes, totalBytes)
                                emitSafeProgress(
                                    onProgress,
                                    buildProgressJson(
                                        phase = "downloading",
                                        percent = percent,
                                        downloadedBytes = downloadedBytes,
                                        totalBytes = totalBytes,
                                        versionTag = versionTag,
                                        message = "正在下载更新包...",
                                    ),
                                )
                            }
                        }
                        output.flush()
                    }
                }
            }

            if (headerFilled < 4 || !isValidApkHeader(headerMagic)) {
                deleteQuietly(tmpFile)
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = computePercent(downloadedBytes, totalBytes),
                        downloadedBytes = downloadedBytes,
                        totalBytes = totalBytes,
                        versionTag = versionTag,
                        message = "下载文件不是有效的 APK 安装包，已自动拦截",
                    ),
                )
                return
            }

            if (downloadedBytes < MIN_APK_BYTES) {
                deleteQuietly(tmpFile)
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = computePercent(downloadedBytes, totalBytes),
                        downloadedBytes = downloadedBytes,
                        totalBytes = totalBytes,
                        versionTag = versionTag,
                        message = "安装包体积异常过小，已自动拦截",
                    ),
                )
                return
            }

            if (expectedContentLength > 0L && downloadedBytes != expectedContentLength) {
                deleteQuietly(tmpFile)
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = computePercent(downloadedBytes, totalBytes),
                        downloadedBytes = downloadedBytes,
                        totalBytes = totalBytes,
                        versionTag = versionTag,
                        message = "安装包下载不完整，请重试",
                    ),
                )
                return
            }

            val finalTotal = if (totalBytes > 0L) totalBytes else downloadedBytes
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "downloading",
                    percent = 100,
                    downloadedBytes = downloadedBytes,
                    totalBytes = finalTotal,
                    versionTag = versionTag,
                    message = "正在下载更新包...",
                ),
            )

            val actualSha256 = CatLinkRelayCrypto.toHex(digest.digest())
            if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha256, expectedSha256)) {
                deleteQuietly(tmpFile)
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 100,
                        downloadedBytes = downloadedBytes,
                        totalBytes = finalTotal,
                        versionTag = versionTag,
                        message = "安装包 SHA-256 校验失败，已自动拦截",
                    ),
                )
                return
            }

            atomicMoveFile(tmpFile, targetApkFile)
            pendingVersionTag = versionTag

            if (!canInstallPackages(appContext)) {
                pendingApkFile.set(targetApkFile)
                triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = downloadedBytes,
                )
            } else {
                val launched = triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = downloadedBytes,
                )
                if (!launched) {
                    pendingApkFile.set(targetApkFile)
                }
            }
        } catch (e: Exception) {
            deleteQuietly(tmpFile)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = computePercent(downloadedBytes, totalBytes),
                    downloadedBytes = downloadedBytes,
                    totalBytes = totalBytes,
                    versionTag = versionTag,
                    message = e.message?.takeIf { it.isNotBlank() } ?: "下载更新失败，请稍后重试",
                ),
            )
        } finally {
            downloadInFlight.set(false)
        }
    }

    fun triggerSystemInstaller(
        context: Context,
        apkFile: File,
        onProgress: (JSONObject) -> Unit,
    ): Boolean = triggerSystemInstaller(
        context = context,
        apkFile = apkFile,
        versionTag = pendingVersionTag,
        onProgress = onProgress,
        apkBytes = apkFile.length().coerceAtLeast(0L),
    )

    private fun triggerSystemInstaller(
        context: Context,
        apkFile: File,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
        apkBytes: Long = apkFile.length().coerceAtLeast(0L),
    ): Boolean {
        if (!apkFile.isFile) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = "安装包文件不存在，请重新下载",
                ),
            )
            return false
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "need_install_permission",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "请开启「允许安装未知应用」权限，开启后返回自动安装",
                ),
            )
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                context.startActivity(permIntent)
            } catch (_: Exception) {
                try {
                    val fallback = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:${context.packageName}"),
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(fallback)
                } catch (e: Exception) {
                    emitSafeProgress(
                        onProgress,
                        buildProgressJson(
                            phase = "error",
                            percent = 100,
                            downloadedBytes = apkBytes,
                            totalBytes = apkBytes,
                            versionTag = versionTag,
                            message = "无法打开未知应用安装授权页: ${e.message ?: "请手动前往系统设置开启"}",
                        ),
                    )
                }
            }
            return false
        }

        return try {
            val contentUri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile,
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, APK_MIME_TYPE)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(installIntent)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "installing",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "已校验通过，正在调起系统覆盖安装...",
                ),
            )
            true
        } catch (e: Exception) {
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 100,
                    downloadedBytes = apkBytes,
                    totalBytes = apkBytes,
                    versionTag = versionTag,
                    message = "无法调起系统安装器: ${e.message ?: "未知错误"}",
                ),
            )
            false
        }
    }

    private fun atomicMoveFile(source: File, target: File) {
        try {
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
            return
        } catch (_: Exception) {
        }

        try {
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            return
        } catch (_: Exception) {
        }

        if (target.exists() && !target.delete()) {
            throw IOException("无法清理旧安装包缓存")
        }
        if (!source.renameTo(target)) {
            throw IOException("无法保存已校验的安装包")
        }
    }

    private fun containsControlChar(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if (code < 0x20 || code == 0x7f) return true
        }
        return false
    }

    private fun computePercent(downloadedBytes: Long, totalBytes: Long): Int {
        if (totalBytes <= 0L) return 0
        return ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
    }

    private fun buildProgressJson(
        phase: String,
        percent: Int,
        downloadedBytes: Long,
        totalBytes: Long,
        versionTag: String,
        message: String,
    ): JSONObject {
        return JSONObject()
            .put("phase", phase)
            .put("percent", percent.coerceIn(0, 100))
            .put("downloaded_bytes", downloadedBytes.coerceAtLeast(0L))
            .put("total_bytes", totalBytes.coerceAtLeast(0L))
            .put("version_tag", versionTag)
            .put("message", message)
    }

    private fun emitSafeProgress(onProgress: (JSONObject) -> Unit, payload: JSONObject) {
        try {
            onProgress(payload)
        } catch (_: Exception) {
        }
    }

    private fun deleteQuietly(file: File) {
        try {
            if (file.exists()) {
                file.delete()
            }
        } catch (_: Exception) {
        }
    }
}
