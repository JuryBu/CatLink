package io.github.jurybu.catlink

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Process-wide diagnostic ring logger and uncaught exception crash recorder for CatLink Android.
 * Strictly redacts Bearer tokens, auth tokens, cluster secrets, and never records chat body text.
 */
object CatLinkDiagLogger {

    private const val DIAG_LOG_FILE_NAME = "catlink_diag.log"
    private const val CRASH_LOG_FILE_NAME = "catlink_last_crash.log"
    private const val PREFS_NAME = "catlink_diag_meta_v1"
    private const val KEY_DEVICE_ID = "diag_device_id"
    private const val MEMORY_FALLBACK_MAX_LINES = 160

    private val ISO_UTC_FORMATTER: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT)
            .withZone(ZoneOffset.UTC)

    private val initialized = AtomicBoolean(false)
    private val memLock = Any()
    private val diskLock = Any()
    private val memoryFallbackLines = ArrayDeque<String>()
    private val writeExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "catlink-diag-writer").apply {
            isDaemon = true
        }
    }

    @Volatile
    private var filesDirRef: File? = null

    @Volatile
    private var previousCrashHandler: Thread.UncaughtExceptionHandler? = null

    private val crashHandler: Thread.UncaughtExceptionHandler = object : Thread.UncaughtExceptionHandler {
        override fun uncaughtException(thread: Thread, throwable: Throwable) {
            try {
                recordUncaughtCrash(thread, throwable)
            } catch (_: Throwable) {
                // Never interfere with default crash handoff
            }
            val prev = previousCrashHandler
            if (prev != null && prev !== this) {
                prev.uncaughtException(thread, throwable)
            }
        }
    }

    fun init(context: Context) {
        val dir = try {
            context.applicationContext.filesDir
        } catch (_: Throwable) {
            null
        }
        if (dir != null) {
            filesDirRef = dir
        }
        if (!initialized.compareAndSet(false, true)) {
            return
        }
        try {
            val current = Thread.getDefaultUncaughtExceptionHandler()
            if (current !== crashHandler) {
                previousCrashHandler = current
                Thread.setDefaultUncaughtExceptionHandler(crashHandler)
            }
        } catch (_: Throwable) {
        }
        flushMemoryFallbackToDisk()
        log("INFO", "Diag", "CatLinkDiagLogger initialized (pendingCrash=${hasPendingCrash()})")
    }

    fun resolveDeviceId(context: Context): String {
        return try {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val existing = prefs.getString(KEY_DEVICE_ID, null)?.trim().orEmpty()
            if (existing.isNotEmpty()) {
                existing
            } else {
                val created = "and_${UUID.randomUUID().toString().replace("-", "").take(16)}"
                prefs.edit().putString(KEY_DEVICE_ID, created).apply()
                created
            }
        } catch (_: Throwable) {
            "and_ephemeral"
        }
    }

    fun log(level: String, tag: String, message: String) {
        try {
            val ts = ISO_UTC_FORMATTER.format(Instant.now())
            val cleanLevel = level.trim().uppercase(Locale.ROOT)
                .replace(Regex("[^A-Z0-9_]"), "")
                .ifBlank { "INFO" }
                .take(8)
            val cleanTag = tag.trim()
                .replace(Regex("[\\r\\n\\[\\]]"), "")
                .ifBlank { "APP" }
                .take(24)
            val cleanMsg = CatLinkNativeHelpers.redactSensitiveText(message, preserveNewlines = false)
            val line = "[$ts] [$cleanLevel] [$cleanTag] $cleanMsg\n"

            synchronized(memLock) {
                appendMemoryFallbackLocked(line)
            }
            val dir = filesDirRef ?: return
            writeExecutor.execute {
                try {
                    synchronized(diskLock) {
                        appendDiagLineLocked(dir, line)
                    }
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
            // Diagnostics must never crash the host app
        }
    }

    fun hasPendingCrash(): Boolean {
        return try {
            synchronized(diskLock) {
                val dir = filesDirRef ?: return false
                val crashFile = File(dir, CRASH_LOG_FILE_NAME)
                crashFile.isFile && crashFile.length() > 0L
            }
        } catch (_: Throwable) {
            false
        }
    }

    fun markCrashUploaded(): Boolean {
        return try {
            val cleared = synchronized(diskLock) {
                val dir = filesDirRef ?: return true
                val crashFile = File(dir, CRASH_LOG_FILE_NAME)
                if (!crashFile.exists()) {
                    true
                } else {
                    crashFile.delete() || !crashFile.exists()
                }
            }
            if (cleared) {
                log("INFO", "Diag", "Pending crash log marked uploaded and cleared")
            }
            cleared
        } catch (_: Throwable) {
            false
        }
    }

    fun buildReportJson(
        reason: String,
        versionName: String,
        versionCode: Int,
        sdkInt: Int,
        model: String,
        deviceId: String,
    ): String {
        try {
            writeExecutor.submit(Runnable {}).get(500L, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
        }
        val memSnapshot = synchronized(memLock) {
            memoryFallbackLines.joinToString(separator = "")
        }
        val crashTrace: String
        val logsText: String
        synchronized(diskLock) {
            val dir = filesDirRef
            crashTrace = if (dir != null) readFileBoundedUtf8Locked(File(dir, CRASH_LOG_FILE_NAME), CatLinkNativeHelpers.CRASH_LOG_MAX_BYTES, fromTail = false) else ""
            logsText = if (dir != null) {
                val disk = readFileBoundedUtf8Locked(File(dir, DIAG_LOG_FILE_NAME), CatLinkNativeHelpers.DIAG_LOG_MAX_BYTES, fromTail = true)
                disk.ifBlank { memSnapshot }
            } else {
                memSnapshot
            }
        }
        return CatLinkNativeHelpers.buildDiagnosticReportJson(
            deviceId = deviceId,
            appVersion = versionName,
            versionCode = versionCode,
            sdkInt = sdkInt,
            model = model,
            reason = reason,
            hasPendingCrash = crashTrace.isNotBlank(),
            crashTrace = crashTrace,
            logs = logsText,
        )
    }

    private fun recordUncaughtCrash(thread: Thread, throwable: Throwable) {
        val ts = ISO_UTC_FORMATTER.format(Instant.now())
        val rawStack = buildString {
            append("Timestamp: ").append(ts).append('\n')
            append("Thread: ").append(thread.name).append(" (id=").append(thread.id).append(")\n")
            append("Exception: ").append(throwable.javaClass.name).append('\n')
            append(throwable.stackTraceToString())
        }
        val redacted = CatLinkNativeHelpers.redactSensitiveText(rawStack, preserveNewlines = true)
        val bounded = CatLinkNativeHelpers.truncateUtf8Head(redacted, CatLinkNativeHelpers.CRASH_LOG_MAX_BYTES)
        val bytes = bounded.toByteArray(Charsets.UTF_8)

        synchronized(diskLock) {
            val dir = filesDirRef ?: return
            if (!dir.exists()) {
                dir.mkdirs()
            }
            val crashFile = File(dir, CRASH_LOG_FILE_NAME)
            FileOutputStream(crashFile, false).use { fos ->
                fos.write(bytes)
                fos.flush()
                try {
                    fos.fd.sync()
                } catch (_: Throwable) {
                }
            }
            val summaryMsg = CatLinkNativeHelpers.redactSensitiveText(
                "Uncaught ${throwable.javaClass.simpleName} on ${thread.name}: ${throwable.message ?: "no_message"}",
                preserveNewlines = false,
            )
            appendDiagLineLocked(dir, "[$ts] [ERROR] [CRASH] $summaryMsg\n")
        }
    }

    private fun appendMemoryFallbackLocked(line: String) {
        memoryFallbackLines.addLast(line)
        while (memoryFallbackLines.size > MEMORY_FALLBACK_MAX_LINES) {
            memoryFallbackLines.removeFirst()
        }
    }

    private fun flushMemoryFallbackToDisk() {
        try {
            val combined = synchronized(memLock) {
                if (memoryFallbackLines.isEmpty()) "" else memoryFallbackLines.joinToString(separator = "")
            }
            val dir = filesDirRef ?: return
            if (combined.isEmpty()) return
            writeExecutor.execute {
                try {
                    synchronized(diskLock) {
                        appendDiagLineLocked(dir, combined)
                    }
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun appendDiagLineLocked(dir: File, content: String) {
        if (!dir.exists()) {
            dir.mkdirs()
        }
        val logFile = File(dir, DIAG_LOG_FILE_NAME)
        val appendBytes = content.toByteArray(Charsets.UTF_8)
        FileOutputStream(logFile, true).use { fos ->
            fos.write(appendBytes)
            fos.flush()
        }
        if (logFile.length() > CatLinkNativeHelpers.DIAG_LOG_MAX_BYTES.toLong()) {
            trimDiagFileLocked(logFile)
        }
    }

    private fun trimDiagFileLocked(logFile: File) {
        val raw = try {
            logFile.readBytes()
        } catch (_: Throwable) {
            return
        }
        val trimmed = CatLinkNativeHelpers.truncateUtf8Tail(
            bytes = raw,
            maxBytes = CatLinkNativeHelpers.DIAG_LOG_MAX_BYTES,
            keepTailBytes = CatLinkNativeHelpers.DIAG_LOG_KEEP_BYTES,
        )
        val tmpFile = File(logFile.parentFile, "$DIAG_LOG_FILE_NAME.tmp")
        try {
            FileOutputStream(tmpFile, false).use { fos ->
                fos.write(trimmed)
                fos.flush()
            }
            if (!tmpFile.renameTo(logFile)) {
                FileOutputStream(logFile, false).use { fos ->
                    fos.write(trimmed)
                    fos.flush()
                }
                tmpFile.delete()
            }
        } catch (_: Throwable) {
            try {
                if (tmpFile.exists()) tmpFile.delete()
            } catch (_: Throwable) {
            }
        }
    }

    private fun readFileBoundedUtf8Locked(file: File, maxBytes: Int, fromTail: Boolean): String {
        if (!file.isFile || file.length() <= 0L) return ""
        return try {
            val raw = file.readBytes()
            if (raw.size <= maxBytes) {
                String(raw, Charsets.UTF_8)
            } else if (fromTail) {
                val tail = CatLinkNativeHelpers.truncateUtf8Tail(raw, maxBytes, maxBytes)
                String(tail, Charsets.UTF_8)
            } else {
                CatLinkNativeHelpers.truncateUtf8Head(String(raw, Charsets.UTF_8), maxBytes)
            }
        } catch (_: Throwable) {
            ""
        }
    }
}
