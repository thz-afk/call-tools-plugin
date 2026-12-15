package dev.valenced.calltools.recorder

import android.media.AudioFormat
import android.media.AudioTrack
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.reflect.Method
import java.nio.ByteBuffer
import java.util.Collections
import java.util.WeakHashMap

/**
 * Captures decoded PCM written to [AudioTrack] inside the host process.
 *
 * Discord's voice stack mixes remote participants before playback, so this tap
 * yields one mixed stream. The hook only copies bytes into the recorder queue;
 * the original write always proceeds with the system buffer untouched.
 *
 * [AudioPlaybackCapture] is not used: voice-communication tracks default to
 * system-only capture policy, so a MediaProjection capture would read silence.
 */
class AudioTrackCapture(
    private val recorder: CallRecorder,
    private val includeNonVoiceSounds: () -> Boolean,
) {
    @Volatile
    var hookStatus: String = "not installed"
        private set

    @Volatile
    var capturedTracks: Int = 0
        private set

    private data class TrackInfo(
        val sampleRate: Int,
        val channels: Int,
        val encoding: Int,
        val usage: Int,
        val contentType: Int,
    )

    private val tracks: MutableMap<AudioTrack, TrackInfo> =
        Collections.synchronizedMap(WeakHashMap<AudioTrack, TrackInfo>())

    private val hook = object : XC_MethodHook() {
        override fun beforeHookedMethod(param: MethodHookParam) {
            if (!recorder.isRecording) return
            try {
                onWrite(param)
            } catch (_: Throwable) {
                // Capture must never break playback.
            }
        }
    }

    fun install(): String {
        return try {
            var hooked = 0
            for (method in AudioTrack::class.java.declaredMethods) {
                if (method.name != "write") continue
                if (!isSupportedWrite(method)) continue
                XposedBridge.hookMethod(method, hook)
                hooked++
            }
            hookStatus = if (hooked > 0) "hooked $hooked AudioTrack.write overloads" else "no AudioTrack.write overloads found"
            hookStatus
        } catch (t: Throwable) {
            hookStatus = "install failed: ${t.javaClass.simpleName}: ${t.message}"
            hookStatus
        }
    }

    fun statusDetail(): String = "$hookStatus; tracks seen=$capturedTracks"

    private fun isSupportedWrite(method: Method): Boolean {
        val types = method.parameterTypes
        if (types.isEmpty()) return false
        return when (types[0]) {
            ByteArray::class.java, ShortArray::class.java, FloatArray::class.java, ByteBuffer::class.java -> true
            else -> false
        }
    }

    private fun onWrite(param: XC_MethodHook.MethodHookParam) {
        val track = param.thisObject as? AudioTrack ?: return
        val info = trackInfo(track)
        val includeNonVoice = includeNonVoiceSounds()
        if (!CaptureFilter.shouldCapture(info.usage, info.contentType, includeNonVoice)) return

        val args = param.args
        if (args.isEmpty()) return
        val bytes: ByteArray = when (val source = args[0]) {
            is ByteArray -> {
                val offset = (args.getOrNull(1) as? Number)?.toInt() ?: 0
                val length = (args.getOrNull(2) as? Number)?.toInt()
                    ?: (source.size - offset)
                if (offset < 0 || length <= 0 || offset + length > source.size) return
                source.copyOfRange(offset, offset + length)
            }
            is ShortArray -> {
                val offset = (args.getOrNull(1) as? Number)?.toInt() ?: 0
                val length = (args.getOrNull(2) as? Number)?.toInt()
                    ?: (source.size - offset)
                if (offset < 0 || length <= 0 || offset + length > source.size) return
                PcmConvert.shortsToBytes(source.copyOfRange(offset, offset + length))
            }
            is FloatArray -> {
                if (info.encoding != AudioFormat.ENCODING_PCM_FLOAT) return
                val offset = (args.getOrNull(1) as? Number)?.toInt() ?: 0
                val length = (args.getOrNull(2) as? Number)?.toInt()
                    ?: (source.size - offset)
                if (offset < 0 || length <= 0 || offset + length > source.size) return
                val shorts = ShortArray(length)
                for (i in 0 until length) {
                    var v = source[offset + i]
                    if (v.isNaN()) v = 0.0f
                    shorts[i] = (v.coerceIn(-1.0f, 1.0f) * Short.MAX_VALUE).toInt().toShort()
                }
                PcmConvert.shortsToBytes(shorts)
            }
            is ByteBuffer -> {
                val length = (args.getOrNull(1) as? Number)?.toInt() ?: return
                if (length <= 0 || length > source.remaining()) return
                val duplicate = source.duplicate()
                val raw = ByteArray(length)
                duplicate.get(raw)
                if (info.encoding == AudioFormat.ENCODING_PCM_FLOAT) {
                    PcmConvert.floatBytesToShortBytes(raw, 0, raw.size)
                } else {
                    raw
                }
            }
            else -> return
        }
        if (bytes.isEmpty()) return
        val isVoice = info.usage == CaptureFilter.USAGE_VOICE_COMMUNICATION ||
            info.usage == CaptureFilter.USAGE_VOICE_COMMUNICATION_SIGNALLING ||
            info.contentType == CaptureFilter.CONTENT_TYPE_SPEECH
        recorder.offer(PcmFrame(bytes, info.sampleRate, info.channels, isVoice))
    }

    private fun trackInfo(track: AudioTrack): TrackInfo =
        tracks.getOrPut(track) {
            capturedTracks++
            val attributes = track.audioAttributes
            val format = track.format
            TrackInfo(
                sampleRate = track.sampleRate,
                channels = maxOf(1, format.channelCount),
                encoding = format.encoding,
                usage = attributes.usage,
                contentType = attributes.contentType,
            )
        }
}
