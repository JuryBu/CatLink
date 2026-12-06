package io.github.jurybu.catlink.remote

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.view.Surface
import com.limelight.nvstream.av.video.VideoDecoderRenderer
import com.limelight.nvstream.jni.MoonBridge
import io.github.jurybu.catlink.CatLinkDiagLogger
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Zero-copy hardware MediaCodec video decoder targeting SurfaceView directly at up to 120/144fps.
 *
 * Uses low-latency decoder flags on Android 11+ (API 30+), requests matching Surface frame rate,
 * and drains output buffers immediately on a dedicated high-priority thread to minimize glass-to-glass lag.
 */
class RemoteVideoDecoder(
    private val renderSurface: Surface,
    private val onStatsUpdate: (fps: Int, avgDecodeMs: Double) -> Unit = { _, _ -> },
    private val onStreamSizeReady: (width: Int, height: Int) -> Unit = { _, _ -> },
) : VideoDecoderRenderer() {

    private var codec: MediaCodec? = null
    private var outputThread: Thread? = null
    private val running = AtomicBoolean(false)
    private val stopped = AtomicBoolean(false)

    private var activeMime: String = MediaFormat.MIMETYPE_VIDEO_AVC
    private var activeWidth: Int = 1920
    private var activeHeight: Int = 1080
    private var activeFps: Int = 60

    // Accumulates VPS/SPS/PPS NALU buffers prior to first IDR frame
    private val csdBuffer = ByteArrayOutputStream(512)
    private var hasQueuedFirstIdr = false

    private val renderedFramesInWindow = AtomicLong(0)
    private val statsWindowStartMs = AtomicLong(0L)
    private val totalDecodeUsInWindow = AtomicLong(0)

    override fun setup(format: Int, width: Int, height: Int, redrawRate: Int): Int {
        activeWidth = width.coerceAtLeast(320)
        activeHeight = height.coerceAtLeast(240)
        activeFps = redrawRate.coerceIn(30, 144)
        activeMime = when {
            (format and MoonBridge.VIDEO_FORMAT_MASK_H265) != 0 -> MediaFormat.MIMETYPE_VIDEO_HEVC
            (format and MoonBridge.VIDEO_FORMAT_MASK_AV1) != 0 -> "video/av01"
            else -> MediaFormat.MIMETYPE_VIDEO_AVC
        }
        onStreamSizeReady(activeWidth, activeHeight)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                renderSurface.setFrameRate(
                    activeFps.toFloat(),
                    Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                )
            } catch (_: Exception) {
            }
        }

        return try {
            val dec = MediaCodec.createDecoderByType(activeMime)
            val mediaFormat = MediaFormat.createVideoFormat(activeMime, activeWidth, activeHeight).apply {
                setInteger(MediaFormat.KEY_FRAME_RATE, activeFps)
                setInteger(MediaFormat.KEY_PRIORITY, 0) // Realtime priority
                setInteger(MediaFormat.KEY_OPERATING_RATE, activeFps)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                }
            }
            dec.configure(mediaFormat, renderSurface, null, 0)
            codec = dec
            CatLinkDiagLogger.log(
                "INFO",
                "RemoteVideo",
                "Configured MediaCodec mime=$activeMime ${activeWidth}x${activeHeight}@${activeFps}Hz"
            )
            0
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("ERROR", "RemoteVideo", "MediaCodec setup failed: ${t.javaClass.simpleName}: ${t.message}")
            cleanup()
            -1
        }
    }

    override fun start() {
        val dec = codec ?: return
        if (!running.compareAndSet(false, true)) return
        stopped.set(false)
        hasQueuedFirstIdr = false
        csdBuffer.reset()
        statsWindowStartMs.set(System.currentTimeMillis())
        renderedFramesInWindow.set(0)
        totalDecodeUsInWindow.set(0)
        try {
            dec.start()
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("ERROR", "RemoteVideo", "MediaCodec start failed: ${t.message}")
            running.set(false)
            return
        }
        outputThread = Thread({
            drainOutputLoop(dec)
        }, "catlink-video-drain").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
    }

    private fun drainOutputLoop(dec: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        while (running.get() && !stopped.get()) {
            try {
                val outIdx = dec.dequeueOutputBuffer(info, 10_000L)
                if (outIdx >= 0) {
                    val nowUs = System.nanoTime() / 1_000L
                    val latencyUs = (nowUs - info.presentationTimeUs).coerceIn(0L, 500_000L)
                    dec.releaseOutputBuffer(outIdx, true)
                    val frames = renderedFramesInWindow.incrementAndGet()
                    totalDecodeUsInWindow.addAndGet(latencyUs)
                    val nowMs = System.currentTimeMillis()
                    val elapsed = nowMs - statsWindowStartMs.get()
                    if (elapsed >= 1000L) {
                        val fps = ((frames * 1000L) / elapsed).toInt()
                        val avgMs = (totalDecodeUsInWindow.get().toDouble() / frames.coerceAtLeast(1)) / 1000.0
                        renderedFramesInWindow.set(0)
                        totalDecodeUsInWindow.set(0)
                        statsWindowStartMs.set(nowMs)
                        onStatsUpdate(fps, avgMs)
                    }
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    try {
                        val fmt = dec.outputFormat
                        val w = fmt.getInteger(MediaFormat.KEY_WIDTH)
                        val h = fmt.getInteger(MediaFormat.KEY_HEIGHT)
                        if (w > 0 && h > 0) {
                            onStreamSizeReady(w, h)
                        }
                    } catch (_: Exception) {
                    }
                }
            } catch (_: IllegalStateException) {
                break
            } catch (_: Throwable) {
                if (!running.get() || stopped.get()) break
            }
        }
    }

    override fun submitDecodeUnit(
        decodeUnitData: ByteArray,
        decodeUnitLength: Int,
        decodeUnitType: Int,
        frameNumber: Int,
        frameType: Int,
        frameHostProcessingLatency: Char,
        receiveTimeUs: Long,
        enqueueTimeUs: Long,
    ): Int {
        val dec = codec ?: return MoonBridge.DR_OK
        if (!running.get() || stopped.get()) return MoonBridge.DR_OK

        // Buffer SPS / PPS / VPS parameter sets and prepend them cleanly onto the next picture frame
        if (decodeUnitType == MoonBridge.BUFFER_TYPE_SPS ||
            decodeUnitType == MoonBridge.BUFFER_TYPE_PPS ||
            decodeUnitType == MoonBridge.BUFFER_TYPE_VPS
        ) {
            csdBuffer.write(decodeUnitData, 0, decodeUnitLength)
            return MoonBridge.DR_OK
        }

        if (!hasQueuedFirstIdr && frameType != MoonBridge.FRAME_TYPE_IDR) {
            return MoonBridge.DR_NEED_IDR
        }

        return try {
            val inIdx = dec.dequeueInputBuffer(5_000L)
            if (inIdx < 0) {
                return MoonBridge.DR_NEED_IDR
            }
            val inBuf = dec.getInputBuffer(inIdx) ?: return MoonBridge.DR_OK
            inBuf.clear()
            var totalLen = 0
            if (csdBuffer.size() > 0) {
                val csd = csdBuffer.toByteArray()
                if (csd.size + decodeUnitLength <= inBuf.capacity()) {
                    inBuf.put(csd)
                    totalLen += csd.size
                }
                csdBuffer.reset()
            }
            if (decodeUnitLength <= inBuf.remaining()) {
                inBuf.put(decodeUnitData, 0, decodeUnitLength)
                totalLen += decodeUnitLength
            } else {
                dec.queueInputBuffer(inIdx, 0, 0, 0L, 0)
                return MoonBridge.DR_NEED_IDR
            }
            val flags = if (frameType == MoonBridge.FRAME_TYPE_IDR) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
            val ptsUs = System.nanoTime() / 1_000L
            dec.queueInputBuffer(inIdx, 0, totalLen, ptsUs, flags)
            if (frameType == MoonBridge.FRAME_TYPE_IDR) {
                hasQueuedFirstIdr = true
            }
            MoonBridge.DR_OK
        } catch (t: Throwable) {
            if (running.get() && !stopped.get()) {
                CatLinkDiagLogger.log("WARN", "RemoteVideo", "submitDecodeUnit failed: ${t.javaClass.simpleName}")
            }
            MoonBridge.DR_NEED_IDR
        }
    }

    override fun stop() {
        stopped.set(true)
        running.set(false)
        val t = outputThread
        outputThread = null
        try {
            t?.interrupt()
            t?.join(400L)
        } catch (_: Exception) {
        }
        try {
            codec?.stop()
        } catch (_: Exception) {
        }
    }

    override fun cleanup() {
        stop()
        val dec = codec
        codec = null
        try {
            dec?.release()
        } catch (_: Exception) {
        }
        csdBuffer.reset()
    }

    override fun getCapabilities(): Int =
        MoonBridge.CAPABILITY_DIRECT_SUBMIT or
            MoonBridge.CAPABILITY_REFERENCE_FRAME_INVALIDATION_AVC or
            MoonBridge.CAPABILITY_REFERENCE_FRAME_INVALIDATION_HEVC

    override fun setHdrMode(enabled: Boolean, hdrMetadata: ByteArray?) {
        // SDR high-refresh primary path; HDR passthrough can be toggled in future revisions
    }
}
