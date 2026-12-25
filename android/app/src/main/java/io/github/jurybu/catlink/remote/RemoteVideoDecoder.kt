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
 * Key precision & safety guarantees:
 * - Reads exact MediaFormat crop rectangle on INFO_OUTPUT_FORMAT_CHANGED (prevents macroblock-aligned
 *   heights such as 1088 for 1080p or 1120/1152 for 1116p 20:9 from skewing touch/mouse coordinates)
 * - Synchronizes submitDecodeUnit against stop/cleanup to prevent MediaCodec concurrency crashes
 * - Bounds and resets CSD parameter sets safely without dropping IDR codec configuration
 */
class RemoteVideoDecoder(
    private val renderSurface: Surface,
    private val onStatsUpdate: (fps: Int, avgDecodeMs: Double) -> Unit = { _, _ -> },
    private val onStreamSizeReady: (width: Int, height: Int) -> Unit = { _, _ -> },
) : VideoDecoderRenderer() {

    private val codecLock = Any()

    @Volatile
    private var codec: MediaCodec? = null
    private var outputThread: Thread? = null
    private val running = AtomicBoolean(false)
    private val stopped = AtomicBoolean(false)

    private var activeMime: String = MediaFormat.MIMETYPE_VIDEO_AVC
    private var activeWidth: Int = 1920
    private var activeHeight: Int = 1080
    private var activeFps: Int = 60

    // Accumulates VPS/SPS/PPS NALU buffers prior to picture frame (protected by codecLock)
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

        var localDec: MediaCodec? = null
        return try {
            localDec = MediaCodec.createDecoderByType(activeMime)
            val mediaFormat = MediaFormat.createVideoFormat(activeMime, activeWidth, activeHeight).apply {
                setInteger(MediaFormat.KEY_FRAME_RATE, activeFps)
                setInteger(MediaFormat.KEY_PRIORITY, 0)
                setInteger(MediaFormat.KEY_OPERATING_RATE, activeFps)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                }
            }
            localDec.configure(mediaFormat, renderSurface, null, 0)
            synchronized(codecLock) {
                codec = localDec
            }
            CatLinkDiagLogger.log(
                "INFO",
                "RemoteVideo",
                "Configured MediaCodec mime=$activeMime ${activeWidth}x${activeHeight}@${activeFps}Hz"
            )
            0
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("ERROR", "RemoteVideo", "MediaCodec setup failed: ${t.javaClass.simpleName}: ${t.message}")
            try {
                localDec?.release()
            } catch (_: Exception) {
            }
            cleanup()
            -1
        }
    }

    override fun start() {
        val dec = synchronized(codecLock) { codec } ?: return
        if (!running.compareAndSet(false, true)) return
        stopped.set(false)
        synchronized(codecLock) {
            hasQueuedFirstIdr = false
            csdBuffer.reset()
        }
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

    private fun extractDisplaySizeFromFormat(fmt: MediaFormat): Pair<Int, Int>? {
        return try {
            val hasCrop = fmt.containsKey("crop-left") &&
                fmt.containsKey("crop-right") &&
                fmt.containsKey("crop-top") &&
                fmt.containsKey("crop-bottom")
            if (hasCrop) {
                val cw = fmt.getInteger("crop-right") - fmt.getInteger("crop-left") + 1
                val ch = fmt.getInteger("crop-bottom") - fmt.getInteger("crop-top") + 1
                if (cw > 0 && ch > 0) return cw to ch
            }
            val w = fmt.getInteger(MediaFormat.KEY_WIDTH)
            val h = fmt.getInteger(MediaFormat.KEY_HEIGHT)
            if (w > 0 && h > 0) w to h else null
        } catch (_: Exception) {
            null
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
                    extractDisplaySizeFromFormat(dec.outputFormat)?.let { (w, h) ->
                        onStreamSizeReady(w, h)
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
        synchronized(codecLock) {
            val dec = codec ?: return MoonBridge.DR_OK
            if (!running.get() || stopped.get()) return MoonBridge.DR_OK

            // Start fresh parameter-set batch on VPS (HEVC) or SPS (H.264) to avoid stale accumulation
            if (decodeUnitType == MoonBridge.BUFFER_TYPE_VPS ||
                (decodeUnitType == MoonBridge.BUFFER_TYPE_SPS && activeMime == MediaFormat.MIMETYPE_VIDEO_AVC)
            ) {
                if (csdBuffer.size() > 0) {
                    csdBuffer.reset()
                }
            }
            if (decodeUnitType == MoonBridge.BUFFER_TYPE_SPS ||
                decodeUnitType == MoonBridge.BUFFER_TYPE_PPS ||
                decodeUnitType == MoonBridge.BUFFER_TYPE_VPS
            ) {
                if (csdBuffer.size() + decodeUnitLength <= 8192) {
                    csdBuffer.write(decodeUnitData, 0, decodeUnitLength)
                } else {
                    csdBuffer.reset()
                    csdBuffer.write(decodeUnitData, 0, decodeUnitLength.coerceAtMost(8192))
                }
                return MoonBridge.DR_OK
            }

            if (!hasQueuedFirstIdr && frameType != MoonBridge.FRAME_TYPE_IDR) {
                return MoonBridge.DR_NEED_IDR
            }

            return try {
                // Submit CSD separately with BUFFER_FLAG_CODEC_CONFIG when combined payload won't fit
                if (csdBuffer.size() > 0) {
                    val csd = csdBuffer.toByteArray()
                    val inIdx = dequeueInputBufferBounded(dec)
                    if (inIdx < 0) {
                        return if (!running.get() || stopped.get()) MoonBridge.DR_OK else MoonBridge.DR_NEED_IDR
                    }
                    val inBuf = dec.getInputBuffer(inIdx)
                    if (inBuf == null) {
                        dec.queueInputBuffer(inIdx, 0, 0, 0L, 0)
                        return MoonBridge.DR_NEED_IDR
                    }
                    inBuf.clear()
                    if (csd.size + decodeUnitLength <= inBuf.capacity()) {
                        inBuf.put(csd)
                        inBuf.put(decodeUnitData, 0, decodeUnitLength)
                        csdBuffer.reset()
                        val flags = if (frameType == MoonBridge.FRAME_TYPE_IDR) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                        dec.queueInputBuffer(inIdx, 0, csd.size + decodeUnitLength, System.nanoTime() / 1_000L, flags)
                        if (frameType == MoonBridge.FRAME_TYPE_IDR) hasQueuedFirstIdr = true
                        return MoonBridge.DR_OK
                    } else if (csd.size <= inBuf.capacity()) {
                        inBuf.put(csd)
                        csdBuffer.reset()
                        dec.queueInputBuffer(inIdx, 0, csd.size, 0L, MediaCodec.BUFFER_FLAG_CODEC_CONFIG)
                    } else {
                        dec.queueInputBuffer(inIdx, 0, 0, 0L, 0)
                        csdBuffer.reset()
                        return MoonBridge.DR_NEED_IDR
                    }
                }

                val inIdx = dequeueInputBufferBounded(dec)
                if (inIdx < 0) {
                    return if (!running.get() || stopped.get()) MoonBridge.DR_OK else MoonBridge.DR_NEED_IDR
                }
                val inBuf = dec.getInputBuffer(inIdx)
                if (inBuf == null) {
                    dec.queueInputBuffer(inIdx, 0, 0, 0L, 0)
                    return MoonBridge.DR_NEED_IDR
                }
                inBuf.clear()
                if (decodeUnitLength <= inBuf.remaining()) {
                    inBuf.put(decodeUnitData, 0, decodeUnitLength)
                } else {
                    dec.queueInputBuffer(inIdx, 0, 0, 0L, 0)
                    return MoonBridge.DR_NEED_IDR
                }
                val flags = if (frameType == MoonBridge.FRAME_TYPE_IDR) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                dec.queueInputBuffer(inIdx, 0, decodeUnitLength, System.nanoTime() / 1_000L, flags)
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
    }

    private fun dequeueInputBufferBounded(dec: MediaCodec): Int {
        // Bounded interruptible retry (up to 40ms across 10ms slices) prevents brief 6-12ms 2K HEVC
        // decode spikes or 443 jitter bursts from triggering spurious DR_NEED_IDR keyframe storms.
        val deadlineNs = System.nanoTime() + INPUT_DEQUEUE_MAX_BUDGET_NS
        while (running.get() && !stopped.get()) {
            val remainingUs = ((deadlineNs - System.nanoTime()) / 1_000L).coerceAtMost(INPUT_DEQUEUE_SLICE_US)
            if (remainingUs <= 0L) break
            val idx = dec.dequeueInputBuffer(remainingUs)
            if (idx >= 0) return idx
        }
        return -1
    }

    override fun stop() {
        stopped.set(true)
        running.set(false)
        val t = outputThread
        outputThread = null
        try {
            t?.interrupt()
            t?.join(450L)
        } catch (_: Exception) {
        }
        synchronized(codecLock) {
            try {
                codec?.stop()
            } catch (_: Exception) {
            }
        }
    }

    override fun cleanup() {
        stop()
        val dec = synchronized(codecLock) {
            val c = codec
            codec = null
            csdBuffer.reset()
            c
        }
        try {
            dec?.release()
        } catch (_: Exception) {
        }
    }

    // Omit CAPABILITY_DIRECT_SUBMIT so VideoStream feeds via dedicated decoder queue thread
    // instead of blocking UDP packet receive thread during dequeueInputBuffer.
    override fun getCapabilities(): Int =
        MoonBridge.CAPABILITY_REFERENCE_FRAME_INVALIDATION_AVC or
            MoonBridge.CAPABILITY_REFERENCE_FRAME_INVALIDATION_HEVC

    override fun setHdrMode(enabled: Boolean, hdrMetadata: ByteArray?) {
        // SDR high-refresh primary path
    }

    companion object {
        private const val INPUT_DEQUEUE_SLICE_US = 10_000L
        private const val INPUT_DEQUEUE_MAX_BUDGET_NS = 40_000_000L
    }
}
