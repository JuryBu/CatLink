package io.github.jurybu.catlink.remote

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import com.limelight.nvstream.av.audio.AudioRenderer
import com.limelight.nvstream.jni.MoonBridge
import io.github.jurybu.catlink.CatLinkDiagLogger
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Low-latency PCM AudioTrack player receiving Opus-decoded frames from libmoonlight-core.so.
 */
class RemoteAudioPlayer(
    initialEnabled: Boolean = true,
) : AudioRenderer {

    @Volatile
    private var track: AudioTrack? = null
    private val enabled = AtomicBoolean(initialEnabled)
    private val started = AtomicBoolean(false)

    fun setAudioEnabled(on: Boolean) {
        enabled.set(on)
    }

    fun isAudioEnabled(): Boolean = enabled.get()

    override fun setup(
        audioConfiguration: MoonBridge.AudioConfiguration,
        sampleRate: Int,
        samplesPerFrame: Int,
    ): Int {
        val channelMask = when (audioConfiguration.channelCount) {
            6 -> AudioFormat.CHANNEL_OUT_5POINT1
            8 -> AudioFormat.CHANNEL_OUT_7POINT1_SURROUND
            else -> AudioFormat.CHANNEL_OUT_STEREO
        }
        val minBuf = AudioTrack.getMinBufferSize(
            sampleRate,
            channelMask,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val frameBytes = samplesPerFrame * audioConfiguration.channelCount * 2
        val targetBuf = maxOf(minBuf, frameBytes * 4).coerceAtLeast(4096)

        var built: AudioTrack? = null
        return try {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_GAME)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val format = AudioFormat.Builder()
                .setSampleRate(sampleRate)
                .setChannelMask(channelMask)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .build()
            built = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(format)
                .setBufferSizeInBytes(targetBuf)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build()
            if (built.state != AudioTrack.STATE_INITIALIZED) {
                built.release()
                CatLinkDiagLogger.log("WARN", "RemoteAudio", "AudioTrack failed to initialize (state=${built.state})")
                return -1
            }
            track = built
            0
        } catch (t: Throwable) {
            try {
                built?.release()
            } catch (_: Exception) {
            }
            CatLinkDiagLogger.log("WARN", "RemoteAudio", "AudioTrack setup failed: ${t.message}")
            -1
        }
    }

    override fun start() {
        started.set(true)
        try {
            track?.play()
        } catch (_: Exception) {
        }
    }

    override fun playDecodedAudio(audioData: ShortArray) {
        if (!started.get() || !enabled.get()) return
        val t = track ?: return
        try {
            t.write(audioData, 0, audioData.size, AudioTrack.WRITE_NON_BLOCKING)
        } catch (_: Exception) {
        }
    }

    override fun stop() {
        started.set(false)
        try {
            track?.pause()
            track?.flush()
        } catch (_: Exception) {
        }
    }

    override fun cleanup() {
        stop()
        val t = track
        track = null
        try {
            t?.release()
        } catch (_: Exception) {
        }
    }
}
