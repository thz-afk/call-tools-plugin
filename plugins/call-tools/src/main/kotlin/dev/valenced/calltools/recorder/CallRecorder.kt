package dev.valenced.calltools.recorder

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** One captured PCM chunk. [data] is 16-bit little-endian interleaved samples. */
class PcmFrame(
    val data: ByteArray,
    val sampleRate: Int,
    val channels: Int,
    val isVoice: Boolean,
)

/** Capture decision inputs, kept as plain ints so the filter stays unit-testable on the JVM. */
object CaptureFilter {
    // AudioAttributes usage values (android.media.AudioAttributes).
    const val USAGE_MEDIA = 1
    const val USAGE_VOICE_COMMUNICATION = 2
    const val USAGE_VOICE_COMMUNICATION_SIGNALLING = 3
    const val USAGE_NOTIFICATION = 5

    // AudioAttributes content types.
    const val CONTENT_TYPE_UNKNOWN = 0
    const val CONTENT_TYPE_SPEECH = 1
    const val CONTENT_TYPE_MUSIC = 2
    const val CONTENT_TYPE_MOVIE = 3
    const val CONTENT_TYPE_SONIFICATION = 4

    fun shouldCapture(usage: Int, contentType: Int, includeNonVoice: Boolean): Boolean {
        val isVoiceTrack = usage == USAGE_VOICE_COMMUNICATION ||
            usage == USAGE_VOICE_COMMUNICATION_SIGNALLING
        val isSpeech = contentType == CONTENT_TYPE_SPEECH
        return isVoiceTrack || isSpeech || includeNonVoice
    }
}

/** Pure PCM conversions. All functions assume 16-bit little-endian samples. */
object PcmConvert {
    fun shortsToBytes(samples: ShortArray): ByteArray {
        val out = ByteArray(samples.size * 2)
        for (i in samples.indices) {
            val v = samples[i].toInt()
            out[i * 2] = (v and 0xFF).toByte()
            out[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
        }
        return out
    }

    fun bytesToShorts(data: ByteArray, offset: Int = 0, length: Int = data.size - offset): ShortArray {
        val count = length / 2
        val out = ShortArray(count)
        for (i in 0 until count) {
            val lo = data[offset + i * 2].toInt() and 0xFF
            val hi = data[offset + i * 2 + 1].toInt() and 0xFF
            out[i] = ((hi shl 8) or lo).toShort()
        }
        return out
    }

    /** Saturating sum of [source] into [target], zero-extended when lengths differ. */
    fun mixInto(target: ShortArray, source: ShortArray) {
        val n = minOf(target.size, source.size)
        for (i in 0 until n) {
            val sum = target[i].toInt() + source[i].toInt()
            target[i] = sum.coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        }
    }

    fun floatBytesToShortBytes(data: ByteArray, offset: Int, lengthBytes: Int): ByteArray {
        val floats = lengthBytes / 4
        val out = ByteArray(floats * 2)
        val buffer = ByteBuffer.wrap(data, offset, floats * 4).order(ByteOrder.nativeOrder())
        for (i in 0 until floats) {
            var v = buffer.getFloat(i * 4)
            if (v.isNaN()) v = 0.0f
            v = v.coerceIn(-1.0f, 1.0f)
            val s = (v * Short.MAX_VALUE.toFloat()).toInt()
            out[i * 2] = (s and 0xFF).toByte()
            out[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
        }
        return out
    }

    /**
     * Converts [frame] data to [targetChannels] without changing the sample rate.
     * Returns null for empty input. Channel handling: downmix by averaging,
     * duplicate mono to stereo.
     */
    fun convertChannels(data: ByteArray, fromChannels: Int, targetChannels: Int): ByteArray? {
        if (data.size < 2 || fromChannels <= 0 || targetChannels <= 0) return null
        if (fromChannels == targetChannels) return data
        val shorts = bytesToShorts(data)
        val frames = shorts.size / fromChannels
        if (frames == 0) return null
        val out = ShortArray(frames * targetChannels)
        if (targetChannels == 1) {
            for (f in 0 until frames) {
                var sum = 0
                for (c in 0 until fromChannels) sum += shorts[f * fromChannels + c].toInt()
                out[f] = (sum / fromChannels).toShort()
            }
        } else {
            // mono -> N channels: duplicate; N -> M (both >1): take first min channels, pad with last.
            for (f in 0 until frames) {
                for (c in 0 until targetChannels) {
                    val src = when {
                        fromChannels == 1 -> 0
                        c < fromChannels -> c
                        else -> fromChannels - 1
                    }
                    out[f * targetChannels + c] = shorts[f * fromChannels + src]
                }
            }
        }
        return shortsToBytes(out)
    }
}

object WavFile {
    fun headerBytes(sampleRate: Int, channels: Int, dataBytes: Long): ByteArray {
        val out = ByteArray(44)
        val buffer = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put(bytes("RIFF"))
        buffer.putInt((36 + dataBytes).toInt())
        buffer.put(bytes("WAVE"))
        buffer.put(bytes("fmt "))
        buffer.putInt(16)
        buffer.putShort(1) // PCM
        buffer.putShort(channels.toShort())
        buffer.putInt(sampleRate)
        buffer.putInt(sampleRate * channels * 2) // byte rate
        buffer.putShort((channels * 2).toShort()) // block align
        buffer.putShort(16) // bits per sample
        buffer.put(bytes("data"))
        buffer.putInt(dataBytes.toInt())
        return out
    }

    private fun bytes(s: String) = s.toByteArray(Charsets.US_ASCII)
}

data class RecorderSession(
    val sessionId: String,
    val directory: File,
    val wavFile: File,
)

data class RecorderResult(
    val sessionId: String,
    val directoryPath: String,
    val wavPath: String,
    val sampleRate: Int,
    val channels: Int,
    val dataBytes: Long,
    val samplesPerChannel: Long,
    val durationMs: Long,
    val acceptedFrames: Long,
    val droppedFrames: Long,
    val droppedFormatFrames: Long,
    val maxAmplitude: Int,
    val silent: Boolean,
    val error: String?,
)

/**
 * Non-blocking mixed recorder. Producers call [offer], which never waits for disk:
 * a bounded queue sits between the audio path and one writer thread, and a full
 * queue drops the chunk with a counter instead of blocking playback.
 *
 * The output format locks to the first accepted frame. Later frames at another
 * sample rate are dropped and counted; channel counts are converted.
 */
class CallRecorder(private val queueCapacity: Int = QUEUE_CAPACITY) {
    enum class State { IDLE, RECORDING }

    @Volatile
    var state: State = State.IDLE
        private set

    val isRecording: Boolean get() = state == State.RECORDING

    private val remoteQueue = ArrayBlockingQueue<PcmFrame>(queueCapacity)
    private val micQueue = ArrayBlockingQueue<PcmFrame>(queueCapacity / 2)
    private val running = AtomicBoolean(false)
    private var writerThread: Thread? = null
    private var session: RecorderSession? = null
    private var startedAtMs: Long = 0

    private val accepted = AtomicLong(0)
    private val dropped = AtomicLong(0)
    private val droppedFormat = AtomicLong(0)
    private val samplesWritten = AtomicLong(0)
    @Volatile private var maxAmplitude = 0
    @Volatile private var lockedSampleRate = 0
    @Volatile private var lockedChannels = 0

    @Synchronized
    fun start(session: RecorderSession): RecorderSession {
        check(state == State.IDLE) { "recorder already running" }
        this.session = session
        session.directory.mkdirs()
        remoteQueue.clear()
        micQueue.clear()
        accepted.set(0)
        dropped.set(0)
        droppedFormat.set(0)
        samplesWritten.set(0)
        maxAmplitude = 0
        lockedSampleRate = 0
        lockedChannels = 0
        startedAtMs = System.currentTimeMillis()
        running.set(true)
        state = State.RECORDING
        writerThread = Thread({ writerLoop(session) }, "call-tools-recorder").apply {
            isDaemon = true
            start()
        }
        return session
    }

    /** Queues one remote-audio frame without blocking. Returns false when dropped. */
    fun offer(frame: PcmFrame): Boolean {
        if (!isRecording) return false
        val copy = PcmFrame(frame.data.copyOf(), frame.sampleRate, frame.channels, frame.isVoice)
        return if (remoteQueue.offer(copy)) {
            accepted.incrementAndGet()
            true
        } else {
            dropped.incrementAndGet()
            false
        }
    }

    /** Queues one microphone frame without blocking. Returns false when dropped. */
    fun offerMic(frame: PcmFrame): Boolean {
        if (!isRecording) return false
        val copy = PcmFrame(frame.data.copyOf(), frame.sampleRate, frame.channels, frame.isVoice)
        return if (micQueue.offer(copy)) true else {
            dropped.incrementAndGet()
            false
        }
    }

    fun status(): Map<String, Any?> = mapOf(
        "state" to state.name.lowercase(),
        "acceptedFrames" to accepted.get().toDouble(),
        "droppedFrames" to dropped.get().toDouble(),
        "droppedFormatFrames" to droppedFormat.get().toDouble(),
        "samplesPerChannel" to samplesWritten.get().toDouble(),
        "sampleRate" to lockedSampleRate.toDouble(),
        "channels" to lockedChannels.toDouble(),
        "maxAmplitude" to maxAmplitude.toDouble(),
        "sessionId" to (session?.sessionId ?: ""),
        "wavPath" to (session?.wavFile?.absolutePath ?: ""),
        "directory" to (session?.directory?.absolutePath ?: ""),
    )

    @Synchronized
    fun stop(): RecorderResult {
        val current = session
        if (state == State.IDLE || current == null) {
            return RecorderResult(
                sessionId = "",
                directoryPath = "",
                wavPath = "",
                sampleRate = lockedSampleRate,
                channels = lockedChannels,
                dataBytes = 0,
                samplesPerChannel = 0,
                durationMs = 0,
                acceptedFrames = accepted.get(),
                droppedFrames = dropped.get(),
                droppedFormatFrames = droppedFormat.get(),
                maxAmplitude = maxAmplitude,
                silent = true,
                error = "recorder is not running",
            )
        }
        running.set(false)
        writerThread?.join(STOP_JOIN_MS)
        writerThread = null
        state = State.IDLE

        val dataBytes = samplesWritten.get() * lockedChannels * 2L
        var error: String? = null
        if (lockedSampleRate > 0 && lockedChannels > 0 && current.wavFile.isFile) {
            try {
                RandomAccessFile(current.wavFile, "rw").use { raf ->
                    raf.seek(0)
                    raf.write(WavFile.headerBytes(lockedSampleRate, lockedChannels, dataBytes))
                }
            } catch (t: Throwable) {
                error = "failed to finalize WAV header: ${t.message}"
            }
        } else {
            error = "no audio frames captured"
        }
        val silent = samplesWritten.get() == 0L || maxAmplitude == 0
        if (silent && error == null) error = "captured silence (no non-zero samples)"
        val durationMs = if (lockedSampleRate > 0) {
            samplesWritten.get() * 1000L / lockedSampleRate
        } else {
            System.currentTimeMillis() - startedAtMs
        }
        return RecorderResult(
            sessionId = current.sessionId,
            directoryPath = current.directory.absolutePath,
            wavPath = current.wavFile.absolutePath,
            sampleRate = lockedSampleRate,
            channels = lockedChannels,
            dataBytes = dataBytes,
            samplesPerChannel = samplesWritten.get(),
            durationMs = durationMs,
            acceptedFrames = accepted.get(),
            droppedFrames = dropped.get(),
            droppedFormatFrames = droppedFormat.get(),
            maxAmplitude = maxAmplitude,
            silent = silent,
            error = error,
        )
    }

    /** Stops without building a result; for plugin teardown. */
    fun stopQuietly() {
        if (isRecording) {
            try {
                stop()
            } catch (_: Throwable) {
                running.set(false)
                state = State.IDLE
            }
        }
    }

    private fun writerLoop(session: RecorderSession) {
        var out: FileOutputStream? = null
        try {
            out = FileOutputStream(session.wavFile)
            // Placeholder header; patched with real sizes on stop.
            out.write(ByteArray(44))
            while (running.get() || remoteQueue.isNotEmpty() || micQueue.isNotEmpty()) {
                val remote = remoteQueue.poll(POLL_MS, TimeUnit.MILLISECONDS)
                val mic = micQueue.poll()
                val frame = when {
                    remote != null && mic != null -> mixFrames(remote, mic)
                    remote != null -> remote
                    else -> mic
                } ?: continue
                val converted = convertToLockedFormat(frame) ?: continue
                writeConverted(out, converted)
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (_: Throwable) {
            // Writer failures surface through stop(): samples stay at zero and JS reports an error.
        } finally {
            try {
                out?.flush()
                out?.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun mixFrames(remote: PcmFrame, mic: PcmFrame): PcmFrame? {
        if (remote.sampleRate != mic.sampleRate) {
            droppedFormat.incrementAndGet()
            return remote
        }
        val remoteShorts = PcmConvert.bytesToShorts(remote.data)
        val micShorts = PcmConvert.bytesToShorts(mic.data)
        if (remote.channels != mic.channels) {
            // Mix in mono space, then let channel conversion duplicate to the locked layout.
            val r = downmix(remoteShorts, remote.channels)
            val m = downmix(micShorts, mic.channels)
            PcmConvert.mixInto(r, m)
            return PcmFrame(PcmConvert.shortsToBytes(r), remote.sampleRate, 1, remote.isVoice)
        }
        PcmConvert.mixInto(remoteShorts, micShorts)
        return PcmFrame(PcmConvert.shortsToBytes(remoteShorts), remote.sampleRate, remote.channels, remote.isVoice)
    }

    private fun downmix(shorts: ShortArray, channels: Int): ShortArray {
        if (channels <= 1) return shorts.copyOf()
        val frames = shorts.size / channels
        val out = ShortArray(frames)
        for (f in 0 until frames) {
            var sum = 0
            for (c in 0 until channels) sum += shorts[f * channels + c].toInt()
            out[f] = (sum / channels).toShort()
        }
        return out
    }

    private fun convertToLockedFormat(frame: PcmFrame): ByteArray? {
        if (lockedSampleRate == 0) {
            lockedSampleRate = frame.sampleRate
            lockedChannels = frame.channels
        }
        if (frame.sampleRate != lockedSampleRate) {
            droppedFormat.incrementAndGet()
            return null
        }
        return PcmConvert.convertChannels(frame.data, frame.channels, lockedChannels)
    }

    private fun writeConverted(out: FileOutputStream, data: ByteArray) {
        out.write(data)
        val shorts = PcmConvert.bytesToShorts(data)
        for (s in shorts) {
            val amp = kotlin.math.abs(s.toInt())
            if (amp > maxAmplitude) maxAmplitude = amp
        }
        if (lockedChannels > 0) {
            samplesWritten.addAndGet((shorts.size / lockedChannels).toLong())
        }
    }

    companion object {
        const val QUEUE_CAPACITY = 256
        private const val POLL_MS = 50L
        private const val STOP_JOIN_MS = 5000L
    }
}
