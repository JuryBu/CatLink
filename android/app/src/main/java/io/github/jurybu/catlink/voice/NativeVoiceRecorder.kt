package io.github.jurybu.catlink.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import androidx.core.content.ContextCompat
import io.github.jurybu.catlink.CatLinkDiagLogger
import org.json.JSONObject
import java.io.File

/**
 * Native Android voice recorder backed by system [MediaRecorder] (MPEG-4 / AAC `.m4a`).
 * Bypasses Android WebView Chromium getUserMedia / AudioManagerAndroid quirks for reliable
 * recording across Android 8.0 - 15+ devices, Bluetooth headsets, and vendor ROMs.
 * Temporary cache files are deleted immediately after read/cancel and stale files are pruned.
 */
class NativeVoiceRecorder {
    private var recorder: MediaRecorder? = null
    private var outputFile: File? = null
    private var startedElapsedMs: Long = 0L

    @Synchronized
    fun start(context: Context): JSONObject {
        cancelInternal()

        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return JSONObject()
                .put("ok", false)
                .put("code", "PERMISSION_REQUIRED")
                .put("error", "未获得麦克风权限")
        }

        val dir = File(context.cacheDir, CACHE_DIR_NAME)
        if (!dir.exists()) {
            dir.mkdirs()
        }
        pruneStaleCacheFiles(dir)

        val out = File(dir, "voice-${System.currentTimeMillis()}.m4a")
        val mr = createMediaRecorder(context)
        try {
            mr.setAudioSource(MediaRecorder.AudioSource.MIC)
            mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            mr.setAudioChannels(1)
            mr.setAudioSamplingRate(44_100)
            mr.setAudioEncodingBitRate(64_000)
            mr.setMaxDuration(MAX_DURATION_MS)
            mr.setOutputFile(out.absolutePath)
            mr.prepare()
            mr.start()

            recorder = mr
            outputFile = out
            startedElapsedMs = SystemClock.elapsedRealtime()
            CatLinkDiagLogger.log("INFO", "NativeVoice", "Recording started file=${out.name}")
            return JSONObject()
                .put("ok", true)
                .put("started_at_ms", System.currentTimeMillis())
        } catch (t: Throwable) {
            CatLinkDiagLogger.log(
                "WARN",
                "NativeVoice",
                "Recording start failed: ${t.javaClass.simpleName}: ${t.message}"
            )
            releaseQuietly(mr)
            deleteQuietly(out)
            recorder = null
            outputFile = null
            startedElapsedMs = 0L
            return JSONObject()
                .put("ok", false)
                .put("code", "START_FAILED")
                .put("error", "无法启动原生录音 (${t.javaClass.simpleName})")
        }
    }

    @Synchronized
    fun stop(): JSONObject {
        val mr = recorder
        val out = outputFile
        val elapsedMs = if (startedElapsedMs > 0L) {
            (SystemClock.elapsedRealtime() - startedElapsedMs).coerceAtLeast(0L)
        } else {
            0L
        }
        recorder = null
        outputFile = null
        startedElapsedMs = 0L

        if (mr == null || out == null) {
            return JSONObject()
                .put("ok", false)
                .put("code", "NOT_RECORDING")
                .put("error", "当前未在录音")
        }

        var stopFailed = false
        try {
            mr.stop()
        } catch (t: Throwable) {
            stopFailed = true
            CatLinkDiagLogger.log(
                "WARN",
                "NativeVoice",
                "MediaRecorder.stop failed (elapsed=${elapsedMs}ms): ${t.javaClass.simpleName}"
            )
        } finally {
            releaseQuietly(mr)
        }

        try {
            if (stopFailed || elapsedMs < MIN_DURATION_MS || !out.exists() || out.length() < MIN_VALID_BYTES) {
                return JSONObject()
                    .put("ok", false)
                    .put("code", "TOO_SHORT")
                    .put("error", "录音时间太短，请稍长一点再发送")
            }
            val size = out.length()
            if (size > MAX_VOICE_BYTES) {
                return JSONObject()
                    .put("ok", false)
                    .put("code", "TOO_LARGE")
                    .put("error", "语音文件超过限制，请缩短录音时长")
            }
            val bytes = out.readBytes()
            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            val clampedDuration = elapsedMs.coerceIn(500L, MAX_DURATION_MS.toLong())
            CatLinkDiagLogger.log(
                "INFO",
                "NativeVoice",
                "Recording stopped ok bytes=${bytes.size} durationMs=$clampedDuration"
            )
            return JSONObject()
                .put("ok", true)
                .put("base64", b64)
                .put("mime_type", "audio/mp4")
                .put("name", out.name)
                .put("bytes", bytes.size)
                .put("duration_ms", clampedDuration)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log(
                "WARN",
                "NativeVoice",
                "Failed reading recorded audio: ${t.javaClass.simpleName}: ${t.message}"
            )
            return JSONObject()
                .put("ok", false)
                .put("code", "READ_FAILED")
                .put("error", "读取录音文件失败，请重试")
        } finally {
            deleteQuietly(out)
        }
    }

    @Synchronized
    fun cancel(): Boolean {
        return cancelInternal()
    }

    private fun cancelInternal(): Boolean {
        val mr = recorder
        val out = outputFile
        val hadActive = mr != null
        recorder = null
        outputFile = null
        startedElapsedMs = 0L

        if (mr != null) {
            try {
                mr.stop()
            } catch (_: Throwable) {
            }
            releaseQuietly(mr)
        }
        deleteQuietly(out)
        return hadActive
    }

    companion object {
        private const val CACHE_DIR_NAME = "voice-recordings"
        private const val MAX_DURATION_MS = 120_000
        private const val MIN_DURATION_MS = 350L
        private const val MIN_VALID_BYTES = 256L
        private const val MAX_VOICE_BYTES = 6L * 1024L * 1024L
        private const val STALE_TTL_MS = 2L * 60L * 60L * 1000L

        private fun createMediaRecorder(context: Context): MediaRecorder {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(context)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
        }

        private fun releaseQuietly(mr: MediaRecorder) {
            try {
                mr.reset()
            } catch (_: Throwable) {
            }
            try {
                mr.release()
            } catch (_: Throwable) {
            }
        }

        private fun deleteQuietly(file: File?) {
            try {
                if (file != null && file.exists()) {
                    file.delete()
                }
            } catch (_: Throwable) {
            }
        }

        private fun pruneStaleCacheFiles(dir: File) {
            val cutoff = System.currentTimeMillis() - STALE_TTL_MS
            try {
                dir.listFiles()?.forEach { f ->
                    if (f.isFile && f.lastModified() < cutoff) {
                        f.delete()
                    }
                }
            } catch (_: Throwable) {
            }
        }
    }
}
