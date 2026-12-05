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
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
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
    const val WEB_OTA_TEMP_FILE_NAME: String = "web-ota.zip.tmp"
    const val MAX_APK_BYTES: Long = 64L * 1024L * 1024L
    const val MIN_APK_BYTES: Long = 64L * 1024L
    const val MAX_CANDIDATE_URLS: Int = 6
    const val DEFAULT_MAX_FETCH_TEXT_BYTES: Long = 2L * 1024L * 1024L

    private const val MAX_ALLOWED_FETCH_TEXT_BYTES: Long = 8L * 1024L * 1024L
    private const val STREAM_BUFFER_BYTES: Int = 64 * 1024
    private const val TEXT_BUFFER_BYTES: Int = 8 * 1024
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

    private val metadataHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    private val fastSwitchHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    fun validateHttpsUrl(rawUrl: String): Result<String> {
        if (rawUrl.isEmpty()) {
            return Result.failure(IllegalArgumentException("更新包下载地址不能为空"))
        }
        if (containsControlChar(rawUrl)) {
            return Result.failure(IllegalArgumentException("更新包下载地址包含非法控制字符或换行"))
        }
        val trimmedUrl = rawUrl.trim()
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

        return Result.success(trimmedUrl)
    }

    fun validateSha256Hex(expectedSha256: String): Result<String> {
        if (expectedSha256.isEmpty() || containsControlChar(expectedSha256)) {
            return Result.failure(IllegalArgumentException("缺少有效的 64 位 SHA-256 校验值，已拒绝无校验安装"))
        }
        val trimmedSha = expectedSha256.trim()
        if (!SHA256_HEX_REGEX.matches(trimmedSha)) {
            return Result.failure(IllegalArgumentException("SHA-256 校验值必须为 64 位十六进制字符串"))
        }
        return Result.success(trimmedSha.lowercase(Locale.ROOT))
    }

    fun validateUpdateRequest(downloadUrl: String, expectedSha256: String): Result<Unit> {
        val urlResult = validateHttpsUrl(downloadUrl)
        if (urlResult.isFailure) {
            return Result.failure(
                urlResult.exceptionOrNull() ?: IllegalArgumentException("更新包下载地址无效")
            )
        }
        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            return Result.failure(
                shaResult.exceptionOrNull() ?: IllegalArgumentException("SHA-256 校验值无效")
            )
        }
        return Result.success(Unit)
    }

    fun parseHttpsUrlList(urlsJson: String): List<String> {
        if (urlsJson.isBlank()) return emptyList()
        val trimmed = urlsJson.trim()
        val candidates = ArrayList<String>()

        if (trimmed.startsWith("[")) {
            val arr = try {
                JSONArray(trimmed)
            } catch (_: Exception) {
                return emptyList()
            }
            for (i in 0 until arr.length()) {
                val item = arr.opt(i)
                if (item is String) {
                    candidates.add(item)
                }
            }
        } else if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) {
            if (containsControlChar(urlsJson)) return emptyList()
            val single = try {
                JSONArray("[$trimmed]").opt(0) as? String
            } catch (_: Exception) {
                null
            }
            if (single != null) {
                candidates.add(single)
            }
        } else {
            candidates.add(urlsJson)
        }

        return filterValidHttpsUrls(candidates)
    }

    fun fetchHttpsText(
        urls: List<String>,
        maxBytes: Long = DEFAULT_MAX_FETCH_TEXT_BYTES,
    ): JSONObject {
        val validUrls = filterValidHttpsUrls(urls)
        if (validUrls.isEmpty()) {
            return JSONObject()
                .put("ok", false)
                .put("error", "缺少有效的 HTTPS 请求地址")
        }

        val safeMaxBytes = maxBytes.coerceIn(1L, MAX_ALLOWED_FETCH_TEXT_BYTES)
        var lastError = "所有候选通道均请求失败"

        for (candidateUrl in validUrls) {
            val request = Request.Builder()
                .url(candidateUrl)
                .header("Accept", "application/json, text/plain, */*")
                .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
                .get()
                .build()

            try {
                metadataHttpClient.newCall(request).execute().use { response ->
                    if (!response.request.url.isHttps) {
                        lastError = "请求被重定向到非 HTTPS 地址，已自动拦截"
                        return@use
                    }
                    if (!response.isSuccessful) {
                        lastError = "请求失败（HTTP ${response.code}）"
                        return@use
                    }
                    val body = response.body
                    if (body == null) {
                        lastError = "响应内容为空"
                        return@use
                    }
                    val declaredLen = body.contentLength()
                    if (declaredLen > safeMaxBytes) {
                        lastError = "响应体积超过安全上限"
                        return@use
                    }

                    val baos = ByteArrayOutputStream()
                    val buffer = ByteArray(TEXT_BUFFER_BYTES)
                    var totalRead = 0L
                    var exceeded = false

                    body.byteStream().use { input ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            totalRead += read.toLong()
                            if (totalRead > safeMaxBytes) {
                                exceeded = true
                                break
                            }
                            baos.write(buffer, 0, read)
                        }
                    }

                    if (exceeded) {
                        lastError = "响应体积超过安全上限"
                        return@use
                    }

                    val text = String(baos.toByteArray(), Charsets.UTF_8)
                    return JSONObject()
                        .put("ok", true)
                        .put("text", text)
                        .put("url", response.request.url.toString())
                }
            } catch (e: Exception) {
                lastError = e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName
            }
        }

        return JSONObject()
            .put("ok", false)
            .put("error", lastError)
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
    ): JSONObject = startDownloadAndInstallMulti(
        context = context,
        downloadUrls = listOf(downloadUrl),
        expectedSha256 = expectedSha256,
        versionTag = versionTag,
        onProgress = onProgress,
    )

    fun startDownloadAndInstallMulti(
        context: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ): JSONObject {
        if (!downloadInFlight.compareAndSet(false, true)) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有更新正在下载中")
        }

        val validUrls = filterValidHttpsUrls(downloadUrls)
        if (validUrls.isEmpty()) {
            downloadInFlight.set(false)
            val errMsg = if (downloadUrls.size == 1) {
                validateHttpsUrl(downloadUrls[0]).exceptionOrNull()?.message ?: "更新包下载地址无效"
            } else {
                "缺少有效的 HTTPS 更新包下载地址"
            }
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            downloadInFlight.set(false)
            val errMsg = shaResult.exceptionOrNull()?.message ?: "SHA-256 校验值无效"
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val appContext = context.applicationContext ?: context
        val normalizedSha = shaResult.getOrThrow()
        val safeVersionTag = versionTag.trim()
        pendingApkFile.set(null)
        pendingVersionTag = safeVersionTag

        try {
            downloadExecutor.execute {
                runDownloadAndInstallMulti(
                    appContext = appContext,
                    downloadUrls = validUrls,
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

    fun startWebOtaUpdate(
        context: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        apkVersionCode: Int,
        onProgress: (JSONObject) -> Unit,
        onReloadRequired: () -> Unit,
    ): JSONObject {
        if (!downloadInFlight.compareAndSet(false, true)) {
            return JSONObject()
                .put("started", false)
                .put("error", "已有更新正在下载中")
        }

        val validUrls = filterValidHttpsUrls(downloadUrls)
        if (validUrls.isEmpty()) {
            downloadInFlight.set(false)
            val errMsg = if (downloadUrls.size == 1) {
                validateHttpsUrl(downloadUrls[0]).exceptionOrNull()?.message ?: "流量更新包下载地址无效"
            } else {
                "缺少有效的 HTTPS 流量更新包下载地址"
            }
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val shaResult = validateSha256Hex(expectedSha256)
        if (shaResult.isFailure) {
            downloadInFlight.set(false)
            val errMsg = shaResult.exceptionOrNull()?.message ?: "SHA-256 校验值无效"
            return JSONObject()
                .put("started", false)
                .put("error", errMsg)
        }

        val safeVersionTag = versionTag.trim()
        if (WebOtaManager.normalizeVersion(safeVersionTag).isBlank()) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "流量更新包目标版本号无效")
        }

        val appContext = context.applicationContext ?: context
        val normalizedSha = shaResult.getOrThrow()

        try {
            downloadExecutor.execute {
                runWebOtaUpdate(
                    appContext = appContext,
                    downloadUrls = validUrls,
                    expectedSha256 = normalizedSha,
                    versionTag = safeVersionTag,
                    apkVersionCode = apkVersionCode,
                    onProgress = onProgress,
                    onReloadRequired = onReloadRequired,
                )
            }
        } catch (e: Exception) {
            downloadInFlight.set(false)
            return JSONObject()
                .put("started", false)
                .put("error", "无法启动流量包热更新任务: ${e.message ?: "未知错误"}")
        }

        return JSONObject()
            .put("started", true)
            .put("version_tag", safeVersionTag)
            .put("mode", "web_ota")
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

        val appContext = context.applicationContext ?: context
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

    private data class StreamDownloadOutcome(
        val downloadedBytes: Long,
        val totalBytes: Long,
    )

    private fun downloadVerifiedPackageFromChannel(
        url: String,
        tmpFile: File,
        expectedSha256: String,
        minBytes: Long,
        maxBytes: Long,
        headerValidator: (ByteArray) -> Boolean,
        acceptHeader: String,
        invalidHeaderError: String,
        tooSmallError: String,
        tooLargeError: String,
        incompleteError: String,
        shaMismatchError: String,
        downloadingMessage: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ): StreamDownloadOutcome {
        deleteQuietly(tmpFile)

        val request = Request.Builder()
            .url(url)
            .header("Accept", acceptHeader)
            .header("User-Agent", "CatLink-Android/${BuildConfig.VERSION_NAME}")
            .get()
            .build()

        val digest = MessageDigest.getInstance("SHA-256")
        val headerMagic = ByteArray(4)
        var headerFilled = 0
        var downloadedBytes = 0L
        var totalBytes = 0L
        var expectedContentLength = -1L

        fastSwitchHttpClient.newCall(request).execute().use { response ->
            if (!response.request.url.isHttps) {
                throw SecurityException("更新下载被重定向到非 HTTPS 地址，已自动拦截")
            }
            if (!response.isSuccessful) {
                throw IOException("下载更新包失败（HTTP ${response.code}）")
            }

            val body = response.body ?: throw IOException("更新包响应内容为空")
            expectedContentLength = body.contentLength()
            if (expectedContentLength > maxBytes) {
                throw SecurityException(tooLargeError)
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
                        if (downloadedBytes > maxBytes) {
                            throw SecurityException(tooLargeError)
                        }

                        if (headerFilled < 4) {
                            val take = minOf(4 - headerFilled, read)
                            System.arraycopy(buffer, 0, headerMagic, headerFilled, take)
                            headerFilled += take
                            if (headerFilled == 4 && !headerValidator(headerMagic)) {
                                throw SecurityException(invalidHeaderError)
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
                                    message = downloadingMessage,
                                ),
                            )
                        }
                    }
                    output.flush()
                }
            }
        }

        if (headerFilled < 4 || !headerValidator(headerMagic)) {
            throw SecurityException(invalidHeaderError)
        }
        if (downloadedBytes < minBytes) {
            throw SecurityException(tooSmallError)
        }
        if (expectedContentLength > 0L && downloadedBytes != expectedContentLength) {
            throw IOException(incompleteError)
        }

        val actualSha256 = CatLinkRelayCrypto.toHex(digest.digest())
        if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha256, expectedSha256)) {
            throw SecurityException(shaMismatchError)
        }

        val finalTotal = if (totalBytes > 0L) totalBytes else downloadedBytes
        return StreamDownloadOutcome(
            downloadedBytes = downloadedBytes,
            totalBytes = finalTotal,
        )
    }

    private fun runDownloadAndInstallMulti(
        appContext: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        onProgress: (JSONObject) -> Unit,
    ) {
        val updatesDir = File(appContext.cacheDir, UPDATES_DIR_NAME)
        val tmpFile = File(updatesDir, APK_TEMP_FILE_NAME)
        val targetApkFile = File(updatesDir, APK_FILE_NAME)

        try {
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                throw IOException("无法创建更新缓存目录")
            }
            if (!updatesDir.isDirectory) {
                throw IOException("更新缓存路径不可用")
            }
            deleteQuietly(tmpFile)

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

            var outcome: StreamDownloadOutcome? = null
            var lastErrorMessage = "下载更新失败，请稍后重试"
            val totalChannels = downloadUrls.size

            for (idx in downloadUrls.indices) {
                val candidateUrl = downloadUrls[idx]
                try {
                    outcome = downloadVerifiedPackageFromChannel(
                        url = candidateUrl,
                        tmpFile = tmpFile,
                        expectedSha256 = expectedSha256,
                        minBytes = MIN_APK_BYTES,
                        maxBytes = MAX_APK_BYTES,
                        headerValidator = ::isValidApkHeader,
                        acceptHeader = "application/vnd.android.package-archive, application/octet-stream, */*",
                        invalidHeaderError = "下载文件不是有效的 APK 安装包，已自动拦截",
                        tooSmallError = "安装包体积异常过小，已自动拦截",
                        tooLargeError = "安装包体积超过 64 MiB 安全上限，已中止下载",
                        incompleteError = "安装包下载不完整，请重试",
                        shaMismatchError = "安装包 SHA-256 校验失败，已自动拦截",
                        downloadingMessage = "正在下载更新包...",
                        versionTag = versionTag,
                        onProgress = onProgress,
                    )
                    break
                } catch (e: Exception) {
                    deleteQuietly(tmpFile)
                    lastErrorMessage = e.message?.takeIf { it.isNotBlank() } ?: "下载更新失败，请稍后重试"
                    if (idx + 1 < totalChannels) {
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道较慢，正在自动切换高速通道 (${idx + 2}/$totalChannels)...",
                            ),
                        )
                    }
                }
            }

            if (outcome == null) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = lastErrorMessage,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "downloading",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "正在下载更新包...",
                ),
            )

            atomicMoveFile(tmpFile, targetApkFile)
            pendingVersionTag = versionTag

            if (!canInstallPackages(appContext)) {
                pendingApkFile.set(targetApkFile)
                triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = outcome.downloadedBytes,
                )
            } else {
                val launched = triggerSystemInstaller(
                    context = appContext,
                    apkFile = targetApkFile,
                    versionTag = versionTag,
                    onProgress = onProgress,
                    apkBytes = outcome.downloadedBytes,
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
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = e.message?.takeIf { it.isNotBlank() } ?: "下载更新失败，请稍后重试",
                ),
            )
        } finally {
            downloadInFlight.set(false)
        }
    }

    private fun runWebOtaUpdate(
        appContext: Context,
        downloadUrls: List<String>,
        expectedSha256: String,
        versionTag: String,
        apkVersionCode: Int,
        onProgress: (JSONObject) -> Unit,
        onReloadRequired: () -> Unit,
    ) {
        val updatesDir = File(appContext.cacheDir, UPDATES_DIR_NAME)
        val tmpZipFile = File(updatesDir, WEB_OTA_TEMP_FILE_NAME)

        try {
            if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                throw IOException("无法创建更新缓存目录")
            }
            if (!updatesDir.isDirectory) {
                throw IOException("更新缓存路径不可用")
            }
            deleteQuietly(tmpZipFile)

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "downloading",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = "正在下载轻量流量更新包...",
                ),
            )

            var outcome: StreamDownloadOutcome? = null
            var lastErrorMessage = "下载流量更新包失败，请稍后重试"
            val totalChannels = downloadUrls.size

            for (idx in downloadUrls.indices) {
                val candidateUrl = downloadUrls[idx]
                try {
                    outcome = downloadVerifiedPackageFromChannel(
                        url = candidateUrl,
                        tmpFile = tmpZipFile,
                        expectedSha256 = expectedSha256,
                        minBytes = WebOtaManager.MIN_BUNDLE_ZIP_BYTES,
                        maxBytes = WebOtaManager.MAX_BUNDLE_ZIP_BYTES,
                        headerValidator = WebOtaManager::isValidZipHeader,
                        acceptHeader = "application/zip, application/octet-stream, */*",
                        invalidHeaderError = "下载文件不是有效的 ZIP 流量包，已自动拦截",
                        tooSmallError = "流量更新包体积异常过小，已自动拦截",
                        tooLargeError = "流量更新包体积超过 16 MiB 安全上限，已中止下载",
                        incompleteError = "流量更新包下载不完整，请重试",
                        shaMismatchError = "流量更新包 SHA-256 校验失败，已自动拦截",
                        downloadingMessage = "正在下载轻量流量更新包...",
                        versionTag = versionTag,
                        onProgress = onProgress,
                    )
                    break
                } catch (e: Exception) {
                    deleteQuietly(tmpZipFile)
                    lastErrorMessage = e.message?.takeIf { it.isNotBlank() } ?: "下载流量更新包失败，请稍后重试"
                    if (idx + 1 < totalChannels) {
                        emitSafeProgress(
                            onProgress,
                            buildProgressJson(
                                phase = "downloading",
                                percent = 0,
                                downloadedBytes = 0L,
                                totalBytes = 0L,
                                versionTag = versionTag,
                                message = "当前通道较慢，正在自动切换高速通道 (${idx + 2}/$totalChannels)...",
                            ),
                        )
                    }
                }
            }

            if (outcome == null) {
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 0,
                        downloadedBytes = 0L,
                        totalBytes = 0L,
                        versionTag = versionTag,
                        message = lastErrorMessage,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "verifying",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "正在校验并应用轻量流量更新包...",
                ),
            )

            val installResult = WebOtaManager.installBundleFromZipFile(
                context = appContext,
                zipFile = tmpZipFile,
                expectedSha256 = expectedSha256,
                targetVersion = versionTag,
                apkVersionCode = apkVersionCode,
            )
            deleteQuietly(tmpZipFile)

            if (installResult.isFailure) {
                val errMsg = installResult.exceptionOrNull()?.message?.takeIf { it.isNotBlank() }
                    ?: "应用流量更新包失败，请稍后重试"
                emitSafeProgress(
                    onProgress,
                    buildProgressJson(
                        phase = "error",
                        percent = 100,
                        downloadedBytes = outcome.downloadedBytes,
                        totalBytes = outcome.totalBytes,
                        versionTag = versionTag,
                        message = errMsg,
                    ),
                )
                return
            }

            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "reloading",
                    percent = 100,
                    downloadedBytes = outcome.downloadedBytes,
                    totalBytes = outcome.totalBytes,
                    versionTag = versionTag,
                    message = "流量包校验完成，正在 1 秒无感刷新至 $versionTag...",
                ),
            )

            try {
                onReloadRequired()
            } catch (_: Exception) {
            }
        } catch (e: Exception) {
            deleteQuietly(tmpZipFile)
            emitSafeProgress(
                onProgress,
                buildProgressJson(
                    phase = "error",
                    percent = 0,
                    downloadedBytes = 0L,
                    totalBytes = 0L,
                    versionTag = versionTag,
                    message = e.message?.takeIf { it.isNotBlank() } ?: "流量包热更新失败，请稍后重试",
                ),
            )
        } finally {
            deleteQuietly(tmpZipFile)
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

    private fun filterValidHttpsUrls(rawUrls: List<String>): List<String> {
        val unique = LinkedHashSet<String>()
        for (raw in rawUrls) {
            val validated = validateHttpsUrl(raw)
            if (validated.isSuccess) {
                unique.add(validated.getOrThrow())
                if (unique.size >= MAX_CANDIDATE_URLS) {
                    break
                }
            }
        }
        return unique.toList()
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
