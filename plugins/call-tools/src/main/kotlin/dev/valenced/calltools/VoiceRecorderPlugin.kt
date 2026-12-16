@file:JvmName("VoiceRecorderPlugin")

package dev.valenced.calltools

import android.content.ContentValues
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeAsyncMethod
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.json.JSONObject
import org.json.JSONArray
import java.util.concurrent.atomic.AtomicReference

private const val PLUGIN_ID = "dev.valenced.call-tools"
private const val PENDING_WRITE_KEY = "dev.valenced.call-tools.pending-write"
private const val MAX_RECORDING_BYTES = 3L * 1024L * 1024L * 1024L

/**
 * Native half of Call Tools. The hook only observes AudioTrack.write buffers and never modifies
 * the original arguments, buffer positions, return values, or playback path. Android/Discord
 * versions can use a different output path; a loaded plugin is not proof that audio was captured.
 */
@Suppress("UNUSED")
val callToolsNativePlugin = plugin {
    var controller: VoiceRecorderController? = null
    val unhooks = mutableListOf<XC_MethodHook.Unhook>()
    var webRtcObserver: WebRtcAudioObserver? = null

    start {
        val activeController = VoiceRecorderController(storageDir)
        controller = activeController
        var hookFailures = 0
        withAppContext { context -> activeController.setContext(context.applicationContext) }

        // Preferred remote path: decoded WebRTC AudioTrackSink callbacks, before Android mixing.
        val observer = WebRtcAudioObserver(classLoader, dexFinder, activeController) { message, error ->
            if (error != null) log.w(message, error) else log.i(message)
        }
        webRtcObserver = observer
        unhooks += observer.install()

        val writeMethods = AudioTrack::class.java.methods
            .filter { it.name == "write" && Modifier.isPublic(it.modifiers) }
            .distinctBy(::methodSignature)

        for (writeMethod in writeMethods) {
            runCatching {
                val unhook = XposedBridge.hookMethod(writeMethod, object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        try {
                            val track = param.thisObject as? AudioTrack ?: return
                            val capture = activeController.prepareWrite(track, param.args) ?: return
                            param.setObjectExtra(PENDING_WRITE_KEY, capture)
                        } catch (_: Throwable) {
                            // Never let recorder failures escape into Discord's real-time audio path.
                        }
                    }

                    override fun afterHookedMethod(param: MethodHookParam) {
                        try {
                            if (param.hasThrowable()) return
                            val capture = param.getObjectExtra(PENDING_WRITE_KEY) as? PendingWrite ?: return
                            val written = (param.result as? Number)?.toInt() ?: return
                            activeController.commitWrite(capture, written)
                        } catch (_: Throwable) {
                            // A recording failure must never interfere with the call audio.
                        }
                    }
                })
                unhooks += unhook
            }.onFailure { error ->
                hookFailures++
                log.w("Failed to hook AudioTrack.${methodSignature(writeMethod)}", error)
            }
        }

        activeController.setHookStatus(writeMethods.size - hookFailures, hookFailures)
        log.i("Call Tools recorder attached ${writeMethods.size - hookFailures} AudioTrack.write overloads; $hookFailures failed")

        val readMethods = AudioRecord::class.java.methods
            .filter { it.name == "read" && Modifier.isPublic(it.modifiers) }
            .distinctBy(::methodSignature)
        var readHookFailures = 0
        for (readMethod in readMethods) {
            runCatching {
                val unhook = XposedBridge.hookMethod(readMethod, object : XC_MethodHook() {
                    override fun afterHookedMethod(param: MethodHookParam) {
                        try {
                            if (param.hasThrowable()) return
                            val record = param.thisObject as? AudioRecord ?: return
                            val readElements = (param.result as? Number)?.toInt() ?: return
                            activeController.captureMicrophoneRead(record, param.args, readElements)
                        } catch (_: Throwable) {
                            // The original microphone read must never be affected by recording.
                        }
                    }
                })
                unhooks += unhook
            }.onFailure { error ->
                readHookFailures++
                log.w("Failed to hook AudioRecord.${methodSignature(readMethod)}", error)
            }
        }
        activeController.setMicrophoneHookStatus(readMethods.size - readHookFailures, readHookFailures)
        log.i("Call Tools recorder attached ${readMethods.size - readHookFailures} AudioRecord.read overloads; $readHookFailures failed")

        registerNativeMethod("$PLUGIN_ID.recording.clock") {
            android.os.SystemClock.elapsedRealtimeNanos()
        }

        registerNativeMethod("$PLUGIN_ID.recording.start") { args ->
            val includeNonVoice = args.getOrNull(0) as? Boolean ?: false
            val captureAudio = args.getOrNull(1) as? Boolean ?: true
            val captureLocalMic = args.getOrNull(2) as? Boolean ?: true
            activeController.start(includeNonVoice, captureAudio, captureLocalMic)
        }

        registerNativeAsyncMethod("$PLUGIN_ID.recording.stop") { args ->
            val metadata = args.firstOrNull()?.toString() ?: "{}"
            activeController.finish(metadata)
        }

        registerNativeMethod("$PLUGIN_ID.recording.status") {
            activeController.status()
        }
    }

    stop {
        runCatching { controller?.abort() }
        // The WebRTC observer discovers and installs sink callbacks after startup. Remove those
        // dynamic hooks too; the startup list alone does not contain callbacks added later.
        runCatching { webRtcObserver?.unhookAll() }
        unhooks.asReversed().forEach { unhook -> runCatching { unhook.unhook() } }
        unhooks.clear()
        controller = null
        webRtcObserver = null
    }
}

private fun methodSignature(method: Method): String =
    method.parameterTypes.joinToString(prefix = "${method.name}(", postfix = ")") { it.simpleName }

internal data class AudioSpec(
    val sampleRate: Int,
    val channels: Int,
)

internal data class PendingWrite(
    val pcm16: ByteArray,
    val spec: AudioSpec,
    val trackIdentity: Int,
    /** PCM bytes produced per result element, divided by resultDivisor. */
    val resultBytesNumerator: Int,
    val resultDivisor: Int = 1,
)

private class AudioTrackObservation(
    val identity: Int,
    val usage: Int,
    val contentType: Int,
    val sampleRate: Int,
    val channels: Int,
    val encoding: Int,
    val audioSessionId: Int,
) {
    val writeCalls = AtomicLong(0)
    val acceptedWrites = AtomicLong(0)
    val rejectedWrites = AtomicLong(0)
    val acceptedBytes = AtomicLong(0)
    val requestedElements = AtomicLong(0)
    val firstWriteNanos = AtomicLong(0)
    val lastWriteNanos = AtomicLong(0)

    fun snapshot(): Map<String, Any> = mapOf(
        "identity" to identity,
        "usage" to usage,
        "contentType" to contentType,
        "sampleRate" to sampleRate,
        "channels" to channels,
        "encoding" to encoding,
        "audioSessionId" to audioSessionId,
        "writeCalls" to writeCalls.get(),
        "acceptedWrites" to acceptedWrites.get(),
        "rejectedWrites" to rejectedWrites.get(),
        "acceptedBytes" to acceptedBytes.get(),
        "requestedElements" to requestedElements.get(),
        "firstWriteNanos" to firstWriteNanos.get(),
        "lastWriteNanos" to lastWriteNanos.get(),
    )
}

internal class VoiceRecorderController(private val pluginStorage: File) {
    @Volatile private var appContext: Context? = null
    @Volatile private var session: AudioRecordingSession? = null
    @Volatile private var microphoneSession: AudioRecordingSession? = null
    @Volatile private var captureLocalMicrophone = true
    @Volatile private var microphoneReadHooks = 0
    @Volatile private var microphoneReadHookFailures = 0
    private val microphoneSources = ConcurrentHashMap<Int, LongArray>()
    // Local speaking state comes from Discord's own speaking events on the JS
    // side; no RMS/VAD work runs on the microphone callback thread here.
    @Volatile private var includeNonVoiceAudio = false
    @Volatile private var hookedMethods = 0
    @Volatile private var hookFailures = 0
    @Volatile private var captureCallAudio = true
    private val lock = Any()
    private val trackInventory = ConcurrentHashMap<Int, AudioTrackObservation>()
    private val additionalTrackSessions = ConcurrentHashMap<Int, AudioRecordingSession>()
    private val webRtcSessions = ConcurrentHashMap<Int, AudioRecordingSession>()
    private val webRtcSourceStats = ConcurrentHashMap<Int, LongArray>()
    private val webRtcAudioSeen = AtomicBoolean(false)
    private val primaryTrackIdentity = AtomicReference<Int?>(null)
    @Volatile private var webRtcAddSinkHooks = 0
    @Volatile private var webRtcSinkMethodHooks = 0
    @Volatile private var webRtcDiscoveryError = ""
    @Volatile private var recordingDirectory: File? = null

    fun setContext(context: Context) {
        appContext = context
    }

    /**
     * Falls back to ActivityThread.currentApplication() when the host never
     * fired withAppContext (observed on device when the plugin is enabled
     * after the app is already running). Runs inside the host process, so
     * the Application instance is always reachable this way.
     */
    private fun resolveAppContext(): Context? {
        appContext?.let { return it }
        val resolved = runCatching {
            val threadClass = Class.forName("android.app.ActivityThread")
            val method = threadClass.getMethod("currentApplication")
            method.invoke(null) as? Context
        }.getOrNull()
        if (resolved != null) {
            appContext = resolved.applicationContext
        }
        return appContext
    }

    fun setHookStatus(hooked: Int, failures: Int) {
        hookedMethods = hooked
        hookFailures = failures
    }

    fun setMicrophoneHookStatus(hooked: Int, failures: Int) {
        microphoneReadHooks = hooked
        microphoneReadHookFailures = failures
    }

    fun setWebRtcHookStatus(addSinkHooks: Int, sinkMethodHooks: Int, discoveryError: String = "") {
        webRtcAddSinkHooks = addSinkHooks
        webRtcSinkMethodHooks = sinkMethodHooks
        webRtcDiscoveryError = discoveryError
    }

    /** Copies decoded remote PCM delivered by WebRTC to an AudioTrackSink, without mutating it. */
    fun captureWebRtcAudio(
        sinkIdentity: Int,
        source: ByteBuffer,
        bitsPerSample: Int,
        sampleRate: Int,
        channels: Int,
        frames: Int,
    ) {
        val active = session ?: return
        if (!active.isActive || !captureCallAudio) return
        if (sampleRate !in 8_000..192_000 || channels !in 1..8 || frames <= 0) return
        if (bitsPerSample !in setOf(16, 32)) return

        val bytesPerSample = bitsPerSample / 8
        val requested = (frames.toLong() * channels * bytesPerSample).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        val duplicate = source.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val byteCount = minOf(requested, duplicate.remaining())
        val aligned = byteCount - byteCount % (channels * bytesPerSample)
        if (aligned <= 0) return
        val raw = ByteArray(aligned)
        duplicate.limit(duplicate.position() + aligned)
        duplicate.get(raw)
        val pcm16 = when (bitsPerSample) {
            16 -> raw
            32 -> {
                val input = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
                floatsToPcm16(FloatArray(raw.size / 4) { input.float })
            }
            else -> return
        }
        val identity = sinkIdentity
        val directory = recordingDirectory ?: return
        val target = webRtcSessions.computeIfAbsent(identity) {
            AudioRecordingSession(directory, active.startedAt, "webrtc-track-$identity.wav", active.startElapsedRealtimeNanos)
        }
        target.offer(pcm16, AudioSpec(sampleRate, channels), identity)
        webRtcAudioSeen.set(true)
        val stats = webRtcSourceStats.computeIfAbsent(identity) { longArrayOf(0L, 0L, 0L) }
        stats[0]++
        stats[1] += pcm16.size.toLong()
        stats[2] = android.os.SystemClock.elapsedRealtimeNanos()
    }

    fun start(includeNonVoice: Boolean, captureAudio: Boolean, captureLocalMic: Boolean): Map<String, Any> = synchronized(lock) {
        check(resolveAppContext() != null) { "Discord application context is not ready yet." }
        check(session == null) { "A recording is already active." }
        check(hookedMethods > 0 || webRtcSinkMethodHooks > 0 || (captureLocalMic && microphoneReadHooks > 0)) {
            "Nenhum callback de áudio pronto para captura foi conectado. AudioTrack.addSink isolado não conta como captura: ainda falta observar onData, AudioTrack.write ou AudioRecord.read."
        }
        includeNonVoiceAudio = includeNonVoice
        captureCallAudio = captureAudio
        captureLocalMicrophone = captureLocalMic
        val timestamp = System.currentTimeMillis()
        val startedElapsedNanos = android.os.SystemClock.elapsedRealtimeNanos()
        val dir = File(pluginStorage, "recordings/session-$timestamp").apply {
            if (!exists() && !mkdirs()) error("Could not create the recording directory.")
        }
        recordingDirectory = dir
        trackInventory.clear()
        additionalTrackSessions.clear()
        webRtcSessions.clear()
        webRtcSourceStats.clear()
        webRtcAudioSeen.set(false)
        primaryTrackIdentity.set(null)
        session = AudioRecordingSession(dir, timestamp, "audio.wav", startedElapsedNanos)
        microphoneSession = if (captureLocalMic && microphoneReadHooks > 0) {
            AudioRecordingSession(dir, timestamp, "microphone.wav", startedElapsedNanos)
        } else null
        microphoneSources.clear()
        mapOf(
            "started" to true,
            "startedAt" to timestamp,
            "startedElapsedRealtimeNanos" to startedElapsedNanos,
            "hookedMethods" to hookedMethods,
            "hookFailures" to hookFailures,
            "webRtcAddSinkHooks" to webRtcAddSinkHooks,
            "webRtcSinkMethodHooks" to webRtcSinkMethodHooks,
            "webRtcDiscoveryError" to webRtcDiscoveryError,
            "fallbackCaptureMode" to (captureAudio && !webRtcAudioSeen.get()),
            "microphoneReadHooks" to microphoneReadHooks,
            "microphoneReadHookFailures" to microphoneReadHookFailures,
            "captureLocalMic" to (microphoneSession != null),
            "status" to if (captureAudio) "waiting_for_webrtc_or_playback_audio" else "markers_only",
        )
    }

    fun prepareWrite(track: AudioTrack, args: Array<Any?>): PendingWrite? {
        val active = session ?: return null
        if (!active.isActive || !captureCallAudio) return null

        val identity = System.identityHashCode(track)
        val usage = runCatching { track.audioAttributes.usage }
            .getOrDefault(AudioAttributes.USAGE_UNKNOWN)
        val contentType = runCatching { track.audioAttributes.contentType }
            .getOrDefault(AudioAttributes.CONTENT_TYPE_UNKNOWN)
        val sampleRate = runCatching { track.sampleRate }.getOrDefault(0)
        val channelCount = runCatching { track.channelCount }.getOrDefault(0)
        val encoding = runCatching { track.audioFormat }.getOrDefault(AudioFormat.ENCODING_INVALID)
        val audioSessionId = runCatching { track.audioSessionId }.getOrDefault(-1)
        val observation = trackInventory.computeIfAbsent(identity) {
            AudioTrackObservation(identity, usage, contentType, sampleRate, channelCount, encoding, audioSessionId)
        }
        observation.writeCalls.incrementAndGet()
        val now = android.os.SystemClock.elapsedRealtimeNanos()
        observation.firstWriteNanos.compareAndSet(0, now)
        observation.lastWriteNanos.set(now)

        // If Discord does not expose a WebRTC sink, AudioTrack.write is the only
        // remote-playback fallback. Some Discord builds label call playback as MEDIA
        // or UNKNOWN instead of VOICE_COMMUNICATION; accept those two usages only in
        // that fallback mode. Ringtone/notification/signalling usages remain excluded.
        // A method hook being installed does not prove that Discord ever calls it.
        // Keep AudioTrack fallback enabled until the first real WebRTC PCM frame arrives.
        val audioTrackFallbackVoice = !webRtcAudioSeen.get() &&
            (usage == AudioAttributes.USAGE_MEDIA || usage == AudioAttributes.USAGE_UNKNOWN)
        val voiceTrack = usage == AudioAttributes.USAGE_VOICE_COMMUNICATION ||
            contentType == AudioAttributes.CONTENT_TYPE_SPEECH || audioTrackFallbackVoice
        val allowedNonVoice = includeNonVoiceAudio && usage != AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING
        if (!voiceTrack && !allowedNonVoice) {
            observation.rejectedWrites.incrementAndGet()
            return null
        }
        if (sampleRate <= 0 || channelCount !in 1..8) {
            observation.rejectedWrites.incrementAndGet()
            return null
        }

        val spec = AudioSpec(sampleRate, channelCount)
        val data = args.firstOrNull() ?: run {
            observation.rejectedWrites.incrementAndGet()
            return null
        }
        // AudioTrack array overloads use (buffer, offset, size[, mode]); ByteBuffer uses
        // (buffer, size, mode). Never mutate the source buffer's position/limit.
        val isByteBuffer = data is ByteBuffer
        val offset = if (isByteBuffer) 0 else (args.getOrNull(1) as? Number)?.toInt() ?: 0
        val size = (args.getOrNull(if (isByteBuffer) 1 else 2) as? Number)?.toInt() ?: run {
            observation.rejectedWrites.incrementAndGet()
            return null
        }
        observation.requestedElements.addAndGet(size.toLong().coerceAtLeast(0))
        if (offset < 0 || size <= 0) {
            observation.rejectedWrites.incrementAndGet()
            return null
        }

        val pending = runCatching {
            when (data) {
                is ByteArray -> {
                    val end = (offset.toLong() + size).coerceAtMost(data.size.toLong()).toInt()
                    if (offset >= end) return null
                    val copy = data.copyOfRange(offset, end)
                    when (encoding) {
                        AudioFormat.ENCODING_PCM_16BIT -> PendingWrite(copy.copyOf(copy.size - copy.size % 2), spec, identity, 1)
                        AudioFormat.ENCODING_PCM_8BIT -> PendingWrite(pcm8ToPcm16(copy), spec, identity, 2)
                        else -> null
                    }
                }
                is ShortArray -> {
                    val end = (offset.toLong() + size).coerceAtMost(data.size.toLong()).toInt()
                    if (offset >= end) return null
                    PendingWrite(shortsToPcm16(data.copyOfRange(offset, end)), spec, identity, 2)
                }
                is FloatArray -> {
                    val end = (offset.toLong() + size).coerceAtMost(data.size.toLong()).toInt()
                    if (offset >= end) return null
                    PendingWrite(floatsToPcm16(data.copyOfRange(offset, end)), spec, identity, 2)
                }
                is ByteBuffer -> {
                    val duplicate = data.duplicate().order(ByteOrder.LITTLE_ENDIAN)
                    val byteCount = size.coerceAtMost(duplicate.remaining())
                    if (byteCount <= 0) return null
                    duplicate.limit(duplicate.position() + byteCount)
                    when (encoding) {
                        AudioFormat.ENCODING_PCM_16BIT -> {
                            val bytes = ByteArray(byteCount - byteCount % 2)
                            duplicate.get(bytes)
                            PendingWrite(bytes, spec, identity, 1)
                        }
                        AudioFormat.ENCODING_PCM_8BIT -> {
                            val bytes = ByteArray(byteCount)
                            duplicate.get(bytes)
                            PendingWrite(pcm8ToPcm16(bytes), spec, identity, 2)
                        }
                        AudioFormat.ENCODING_PCM_FLOAT -> {
                            val floats = ByteArray(byteCount - byteCount % 4)
                            duplicate.get(floats)
                            val input = ByteBuffer.wrap(floats).order(ByteOrder.LITTLE_ENDIAN)
                            val samples = FloatArray(floats.size / 4) { input.float }
                            PendingWrite(floatsToPcm16(samples), spec, identity, 2, 4)
                        }
                        else -> null
                    }
                }
                else -> null
            }
        }.getOrNull()

        if (pending == null) observation.rejectedWrites.incrementAndGet()
        return pending
    }

    fun commitWrite(pending: PendingWrite, writtenElements: Int) {
        if (writtenElements <= 0) return
        val active = session ?: return
        val byteCount = (writtenElements.toLong() * pending.resultBytesNumerator / pending.resultDivisor)
            .coerceAtMost(pending.pcm16.size.toLong())
            .toInt()
        val aligned = byteCount - byteCount % 2
        if (aligned <= 0) return
        val target = when {
            primaryTrackIdentity.compareAndSet(null, pending.trackIdentity) -> active
            primaryTrackIdentity.get() == pending.trackIdentity -> active
            else -> {
                val directory = recordingDirectory ?: return
                additionalTrackSessions.computeIfAbsent(pending.trackIdentity) {
                    AudioRecordingSession(directory, active.startedAt, "audio-track-${pending.trackIdentity}.wav", active.startElapsedRealtimeNanos)
                }
            }
        }
        target.offer(pending.pcm16.copyOf(aligned), pending.spec, pending.trackIdentity)
        trackInventory[pending.trackIdentity]?.let { observation ->
            observation.acceptedWrites.incrementAndGet()
            observation.acceptedBytes.addAndGet(aligned.toLong())
        }
    }

    /** Copies the data returned by Discord's existing AudioRecord.read call after it completes.
     * This does not open a second microphone and does not alter the buffer/result returned to Discord.
     */
    fun captureMicrophoneRead(record: AudioRecord, args: Array<Any?>, readElements: Int) {
        val active = microphoneSession ?: return
        if (!active.isActive || !captureLocalMicrophone || readElements <= 0) return

        val source = runCatching { record.audioSource }.getOrDefault(MediaRecorder.AudioSource.DEFAULT)
        // Only common speech/microphone input sources are accepted. Other sources are inventory-only.
        val allowedSource = source in setOf(
            MediaRecorder.AudioSource.DEFAULT,
            MediaRecorder.AudioSource.MIC,
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.UNPROCESSED,
        )
        val identity = System.identityHashCode(record)
        val sourceStats = microphoneSources.computeIfAbsent(identity) { longArrayOf(source.toLong(), 0L, 0L, 0L) }
        sourceStats[1]++
        if (!allowedSource) {
            sourceStats[3]++
            return
        }

        val sampleRate = runCatching { record.sampleRate }.getOrDefault(0)
        val channels = runCatching { record.channelCount }.getOrDefault(0)
        val encoding = runCatching { record.audioFormat }.getOrDefault(AudioFormat.ENCODING_PCM_16BIT)
        if (sampleRate !in 8_000..192_000 || channels !in 1..8) {
            sourceStats[3]++
            return
        }
        val spec = AudioSpec(sampleRate, channels)
        val data = args.firstOrNull() ?: return
        val offset = (args.getOrNull(1) as? Number)?.toInt() ?: 0
        val pcm = runCatching {
            when (data) {
                is ByteArray -> {
                    val count = readElements.coerceAtMost((data.size - offset).coerceAtLeast(0))
                    if (offset < 0 || count <= 0) return
                    val bytes = data.copyOfRange(offset, offset + count)
                    when (encoding) {
                        AudioFormat.ENCODING_PCM_16BIT -> bytes.copyOf(bytes.size - bytes.size % 2)
                        AudioFormat.ENCODING_PCM_8BIT -> pcm8ToPcm16(bytes)
                        else -> null
                    }
                }
                is ShortArray -> {
                    val count = readElements.coerceAtMost((data.size - offset).coerceAtLeast(0))
                    if (offset < 0 || count <= 0) return
                    shortsToPcm16(data.copyOfRange(offset, offset + count))
                }
                is FloatArray -> {
                    val count = readElements.coerceAtMost((data.size - offset).coerceAtLeast(0))
                    if (offset < 0 || count <= 0) return
                    floatsToPcm16(data.copyOfRange(offset, offset + count))
                }
                is ByteBuffer -> {
                    // AudioRecord's direct ByteBuffer overload writes from the beginning and
                    // returns bytes read; read the beginning without changing the caller buffer.
                    val count = readElements.coerceAtMost(data.capacity())
                    if (count <= 0) return
                    val duplicate = data.duplicate().order(ByteOrder.nativeOrder())
                    duplicate.position(0)
                    duplicate.limit(count)
                    when (encoding) {
                        AudioFormat.ENCODING_PCM_16BIT -> ByteArray(count - count % 2).also { duplicate.get(it) }
                        AudioFormat.ENCODING_PCM_8BIT -> ByteArray(count).also { duplicate.get(it) }.let(::pcm8ToPcm16)
                        AudioFormat.ENCODING_PCM_FLOAT -> {
                            val raw = ByteArray(count - count % 4)
                            duplicate.get(raw)
                            val input = ByteBuffer.wrap(raw).order(ByteOrder.nativeOrder())
                            floatsToPcm16(FloatArray(raw.size / 4) { input.float })
                        }
                        else -> null
                    }
                }
                else -> null
            }
        }.getOrNull()
        if (pcm == null || pcm.isEmpty()) {
            sourceStats[3]++
            return
        }
        sourceStats[2] += pcm.size.toLong()
        active.offer(pcm, spec, identity)
    }

    fun finish(metadataText: String): Map<String, Any> = synchronized(lock) {
        val active = session ?: error("There is no active recording.")
        val context = resolveAppContext() ?: error("Discord application context is unavailable.")
        val microphone = microphoneSession
        val extraTracks = additionalTrackSessions.toMap()
        val webRtcTracks = webRtcSessions.toMap()
        try {
            microphone?.finishAudioOnly()
            extraTracks.values.forEach { it.finishAudioOnly() }
            webRtcTracks.values.forEach { it.finishAudioOnly() }
            active.finishAudioOnly()

            // Prefer WebRTC only when it contains actual PCM signal. A callback can be installed
            // successfully yet deliver silence or an unrelated sink; byte count alone is not proof
            // that the remote call audio was captured.
            val audibleWebRtcTracks = webRtcTracks.filterValues { it.hasAudibleSignal }
            val audibleFallbackTracks = buildMap {
                if (active.hasAudibleSignal) put(primaryTrackIdentity.get() ?: -1, active)
                extraTracks.forEach { (identity, trackSession) ->
                    if (trackSession.hasAudibleSignal) put(identity, trackSession)
                }
            }
            val webRtcBytes = webRtcTracks.values.sumOf { it.capturedBytes }
            val preferWebRtc = audibleWebRtcTracks.isNotEmpty()
            val selectedRemoteBytes = if (preferWebRtc) audibleWebRtcTracks.values.sumOf { it.capturedBytes }
                else audibleFallbackTracks.values.sumOf { it.capturedBytes }

            val selectedRemoteMetadata: List<Map<String, Any>> = if (preferWebRtc) {
                audibleWebRtcTracks.map { (identity, trackSession) ->
                    mapOf(
                        "identity" to identity,
                        "file" to trackSession.audioFile.name,
                        "kind" to "webrtc-remote",
                        "capturedBytes" to trackSession.capturedBytes,
                        "firstChunkOffsetMs" to trackSession.audioOffsetMs,
                        "sampleRate" to trackSession.sampleRate,
                        "channels" to trackSession.channels,
                        "peakSample" to trackSession.peakSample,
                        "rms" to trackSession.rms,
                        "audible" to trackSession.hasAudibleSignal,
                    )
                }
            } else {
                buildList {
                    if (active.hasAudibleSignal) add(mapOf(
                        "identity" to (primaryTrackIdentity.get() ?: -1), "file" to active.audioFile.name,
                        "kind" to "audiotrack-fallback", "capturedBytes" to active.capturedBytes,
                        "firstChunkOffsetMs" to active.audioOffsetMs, "sampleRate" to active.sampleRate,
                        "channels" to active.channels,
                        "peakSample" to active.peakSample,
                        "rms" to active.rms,
                        "audible" to active.hasAudibleSignal,
                    ))
                    extraTracks.forEach { (identity, trackSession) ->
                        if (trackSession.hasAudibleSignal) add(mapOf(
                            "identity" to identity, "file" to trackSession.audioFile.name,
                            "kind" to "audiotrack-fallback", "capturedBytes" to trackSession.capturedBytes,
                            "firstChunkOffsetMs" to trackSession.audioOffsetMs, "sampleRate" to trackSession.sampleRate,
                            "channels" to trackSession.channels,
                            "peakSample" to trackSession.peakSample,
                            "rms" to trackSession.rms,
                            "audible" to trackSession.hasAudibleSignal,
                        ))
                    }
                }
            }

            val selectedRemoteFiles = if (preferWebRtc) {
                audibleWebRtcTracks.values.map { it.audioFile }
            } else {
                audibleFallbackTracks.values.map { it.audioFile }
            }
            val audioFilesForVideo = buildList {
                selectedRemoteFiles.filter { it.exists() && it.length() > 44 }.forEach { file ->
                    val offset = when (file) {
                        active.audioFile -> active.audioOffsetMs
                        microphone?.audioFile -> microphone.audioOffsetMs
                        else -> (webRtcTracks.values + extraTracks.values).firstOrNull { it.audioFile == file }?.audioOffsetMs ?: 0L
                    }
                    add(CallMp4Renderer.AudioInput(file, offset, file.name))
                }
                microphone?.audioFile?.takeIf { it.exists() && it.length() > 44 && microphone.hasAudibleSignal }?.let { add(CallMp4Renderer.AudioInput(it, microphone.audioOffsetMs, "local-microphone")) }
            }
            val playerTracks = selectedRemoteMetadata.toMutableList()
            if (microphone?.hasAudibleSignal == true) playerTracks += mapOf(
                "identity" to "local-microphone", "file" to "microphone.wav", "kind" to "local-microphone",
                "capturedBytes" to microphone.capturedBytes, "firstChunkOffsetMs" to microphone.audioOffsetMs,
                "sampleRate" to microphone.sampleRate, "channels" to microphone.channels,
                "peakSample" to microphone.peakSample, "rms" to microphone.rms, "audible" to true,
            )

            val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date(active.startedAt))
            val mp4File = File(pluginStorage, "exports/Discord_Call_$stamp.mp4")
            val videoResult = runCatching {
                check(selectedRemoteBytes > 0L && selectedRemoteFiles.any { it.exists() && it.length() > 44 }) {
                    "Nenhum áudio remoto da call foi capturado; não vou gerar vídeo com aparência de gravação completa usando somente o microfone local."
                }
                CallMp4Renderer.render(mp4File, audioFilesForVideo, runCatching { JSONObject(metadataText) }.getOrElse { JSONObject() })
            }
            val metadataForExport = runCatching { JSONObject(metadataText) }.getOrElse { JSONObject() }.apply {
                put("selectedRemoteCaptureSource", if (preferWebRtc) "webrtc-decoded-audio-sink" else "audiotrack-write-fallback")
                put("webRtcCapturedBytes", webRtcBytes)
                put("audioTimeline", "Cada bloco PCM recebe timestamp monotônico; intervalos descartados são preservados como silêncio, não comprimidos.")
                put("audio", optJSONObject("audio") ?: JSONObject())
                put("video", if (videoResult.isSuccess) JSONObject(videoResult.getOrThrow()).apply {
                    put("created", true)
                } else JSONObject().apply {
                    put("created", false)
                    put("error", videoResult.exceptionOrNull()?.message ?: "MP4 não pôde ser gerado nesta versão do Android.")
                })
            }.toString()
            val extraFiles = selectedRemoteFiles.filter { it != active.audioFile && it.exists() && it.length() > 44 } +
                listOfNotNull(microphone?.audioFile?.takeIf { it.exists() && it.length() > 44 }) +
                listOfNotNull(mp4File.takeIf { videoResult.isSuccess && it.exists() && it.length() > 44 })
            val result = active.finish(
                metadataForExport,
                context,
                pluginStorage,
                extraAudioFiles = extraFiles,
                microphoneCapturedBytes = microphone?.capturedBytes ?: 0L,
                microphoneOffsetMs = microphone?.audioOffsetMs ?: 0L,
                extraAudioTrackMetadata = selectedRemoteMetadata,
                totalRemoteCapturedBytes = selectedRemoteBytes,
                audioTracksForPlayer = playerTracks,
            )
            val videoPublish = if (videoResult.isSuccess) runCatching { publishToDownloads(context, mp4File, mp4File.name, "video/mp4") }.getOrNull() else null
            if (videoPublish?.second != null) runCatching { mp4File.delete() }
            result + mapOf(
                "remoteTrackCount" to selectedRemoteMetadata.size,
                "remoteCapturedBytes" to selectedRemoteBytes,
                "webRtcCapturedBytes" to webRtcBytes,
                "webRtcTrackCount" to webRtcTracks.values.count { it.capturedBytes > 0L },
                "webRtcAddSinkHooks" to webRtcAddSinkHooks,
                "webRtcSinkMethodHooks" to webRtcSinkMethodHooks,
                "webRtcDiscoveryError" to webRtcDiscoveryError,
                "webRtcSourceStats" to webRtcSourceStats.map { (id, stats) ->
                    val trackSession = webRtcTracks[id]
                    mapOf(
                        "identity" to id, "frames" to stats[0], "bytes" to stats[1], "lastFrameNanos" to stats[2],
                        "peakSample" to (trackSession?.peakSample ?: 0), "rms" to (trackSession?.rms ?: 0.0),
                        "audible" to (trackSession?.hasAudibleSignal == true),
                    )
                },
                "trackInventory" to trackInventory.values.map { it.snapshot() },
                "hasVideo" to videoResult.isSuccess,
                "hasRemoteCallAudio" to (selectedRemoteBytes > 0L),
                "hasLocalVoice" to (microphone?.hasAudibleSignal == true),
                "remoteAudioSignal" to selectedRemoteMetadata.map { mapOf("file" to it["file"], "peakSample" to it["peakSample"], "rms" to it["rms"], "audible" to it["audible"]) },
                "localAudioSignal" to mapOf("peakSample" to (microphone?.peakSample ?: 0), "rms" to (microphone?.rms ?: 0.0), "audible" to (microphone?.hasAudibleSignal == true)),
                "videoFileName" to if (videoResult.isSuccess) mp4File.name else "",
                "videoUri" to (videoPublish?.first?.toString() ?: if (videoResult.isSuccess) Uri.fromFile(mp4File).toString() else ""),
                "videoBytes" to (if (videoResult.isSuccess) videoResult.getOrNull()?.get("bytes") ?: 0L else 0L),
                "videoError" to (videoResult.exceptionOrNull()?.message ?: ""),
            )
        } finally {
            session = null
            microphoneSession = null
            additionalTrackSessions.clear()
            webRtcSessions.clear()
            webRtcSourceStats.clear()
            webRtcAudioSeen.set(false)
            primaryTrackIdentity.set(null)
            recordingDirectory = null
        }
    }

    fun abort() = synchronized(lock) {
        val active = session
        val microphone = microphoneSession
        val extras = additionalTrackSessions.values.toList()
        val webRtc = webRtcSessions.values.toList()
        session = null
        microphoneSession = null
        additionalTrackSessions.clear()
        webRtcSessions.clear()
        webRtcSourceStats.clear()
        webRtcAudioSeen.set(false)
        primaryTrackIdentity.set(null)
        recordingDirectory = null
        active?.abort()
        microphone?.abort()
        extras.forEach { it.abort() }
        webRtc.forEach { it.abort() }
    }

    fun status(): Map<String, Any> = mapOf(
        "recording" to (session?.isActive == true),
        "hookedMethods" to hookedMethods,
        "hookFailures" to hookFailures,
        "webRtcAddSinkHooks" to webRtcAddSinkHooks,
        "webRtcSinkMethodHooks" to webRtcSinkMethodHooks,
        "webRtcDiscoveryError" to webRtcDiscoveryError,
        "fallbackCaptureMode" to (session?.isActive == true && captureCallAudio && !webRtcAudioSeen.get()),
        "webRtcCapturedBytes" to webRtcSessions.values.sumOf { it.capturedBytes },
        "audioTrackWriteCalls" to trackInventory.values.sumOf { it.writeCalls.get() },
        "audioTrackAcceptedWrites" to trackInventory.values.sumOf { it.acceptedWrites.get() },
        "audioTrackRejectedWrites" to trackInventory.values.sumOf { it.rejectedWrites.get() },
        "microphoneReadCalls" to microphoneSources.values.sumOf { it[1] },
        "microphoneRejectedReads" to microphoneSources.values.sumOf { it[3] },
        "webRtcTrackInventory" to webRtcSourceStats.map { (id, stats) ->
            val trackSession = webRtcSessions[id]
            mapOf(
                "identity" to id, "frames" to stats[0], "bytes" to stats[1], "lastFrameNanos" to stats[2],
                "peakSample" to (trackSession?.peakSample ?: 0), "rms" to (trackSession?.rms ?: 0.0),
                "audible" to (trackSession?.hasAudibleSignal == true),
            )
        },
        "microphoneReadHooks" to microphoneReadHooks,
        "microphoneReadHookFailures" to microphoneReadHookFailures,
        "captureLocalMic" to captureLocalMicrophone,
        "capturedBytes" to ((session?.capturedBytes ?: 0L) + additionalTrackSessions.values.sumOf { it.capturedBytes }),
        "primaryTrackCapturedBytes" to (session?.capturedBytes ?: 0L),
        "primaryTrackSignal" to mapOf("peakSample" to (session?.peakSample ?: 0), "rms" to (session?.rms ?: 0.0), "audible" to (session?.hasAudibleSignal == true)),
        "additionalTrackCapturedBytes" to additionalTrackSessions.mapValues { it.value.capturedBytes },
        "microphoneCapturedBytes" to (microphoneSession?.capturedBytes ?: 0L),
        "microphoneSignal" to mapOf("peakSample" to (microphoneSession?.peakSample ?: 0), "rms" to (microphoneSession?.rms ?: 0.0), "audible" to (microphoneSession?.hasAudibleSignal == true)),
        "localSpeaking" to false,
        "localVadLastFrameNanos" to 0L,
        "microphoneSources" to microphoneSources.map { (id, stats) -> mapOf("identity" to id, "source" to stats[0], "readCalls" to stats[1], "capturedBytes" to stats[2], "rejectedReads" to stats[3]) },
        "droppedChunks" to (session?.droppedChunks ?: 0L),
        "microphoneDroppedChunks" to (microphoneSession?.droppedChunks ?: 0L),
        "trackInventory" to trackInventory.values.map { it.snapshot() }.sortedByDescending { (it["writeCalls"] as? Long) ?: 0L },
        "voiceCommunicationTrackCount" to trackInventory.values.count { it.usage == AudioAttributes.USAGE_VOICE_COMMUNICATION },
        "unknownUsageTrackCount" to trackInventory.values.count { it.usage == AudioAttributes.USAGE_UNKNOWN },
        "hasApplicationContext" to (appContext != null),
    )
}

private fun pcm8ToPcm16(input: ByteArray): ByteArray {
    val output = ByteArray(input.size * 2)
    var out = 0
    for (value in input) {
        val sample = ((value.toInt() and 0xff) - 128) shl 8
        output[out++] = (sample and 0xff).toByte()
        output[out++] = (sample shr 8).toByte()
    }
    return output
}

private fun shortsToPcm16(input: ShortArray): ByteArray {
    val output = ByteArray(input.size * 2)
    var out = 0
    for (sample in input) {
        output[out++] = (sample.toInt() and 0xff).toByte()
        output[out++] = (sample.toInt() shr 8).toByte()
    }
    return output
}

private fun floatsToPcm16(input: FloatArray): ByteArray {
    val output = ByteArray(input.size * 2)
    var out = 0
    for (value in input) {
        val sample = (value.coerceIn(-1f, 1f) * 32767f).toInt().coerceIn(-32768, 32767)
        output[out++] = (sample and 0xff).toByte()
        output[out++] = (sample shr 8).toByte()
    }
    return output
}

private class AudioRecordingSession(
    private val directory: File,
    val startedAt: Long,
    audioFileName: String = "audio.wav",
    val startElapsedRealtimeNanos: Long = android.os.SystemClock.elapsedRealtimeNanos(),
) {
    private data class Chunk(val data: ByteArray?, val spec: AudioSpec?, val capturedAtNanos: Long = 0L)
    private val queue = ArrayBlockingQueue<Chunk>(256)
    private val active = AtomicBoolean(true)
    private val bytesWritten = AtomicLong(0)
    private val signalSamples = AtomicLong(0)
    private val signalSumSquares = AtomicLong(0)
    private val signalPeak = AtomicLong(0)
    private val dropped = AtomicLong(0)
    private val queuedBytes = AtomicLong(0)
    @Volatile private var writerError: String? = null
    private val incompatible = AtomicLong(0)
    private val formatLock = Any()
    @Volatile private var audioSpec: AudioSpec? = null
    @Volatile private var selectedTrackIdentity: Int? = null
    val audioFile = File(directory, audioFileName)
    private val wavFile = audioFile
    private val firstChunkElapsedNanos = AtomicLong(0)
    val audioOffsetMs: Long get() = TimelineMath.offsetMs(firstChunkElapsedNanos.get(), startElapsedRealtimeNanos)
    private val writer = Thread(::writeAudio, "ValencedVoiceRecorderWriter").apply {
        isDaemon = true
        start()
    }

    val isActive: Boolean get() = active.get()
    val capturedBytes: Long get() = bytesWritten.get()
    val droppedChunks: Long get() = dropped.get()
    val peakSample: Int get() = signalPeak.get().toInt()
    val rms: Double get() = if (signalSamples.get() == 0L) 0.0 else kotlin.math.sqrt(signalSumSquares.get().toDouble() / signalSamples.get().toDouble())
    // Require non-trivial PCM energy, not just a WAV header or zero-filled buffers.
    val hasAudibleSignal: Boolean get() = signalSamples.get() > 0L && peakSample >= 32 && rms >= 8.0
    val sampleRate: Int get() = audioSpec?.sampleRate ?: 0
    val channels: Int get() = audioSpec?.channels ?: 0

    fun offer(data: ByteArray, spec: AudioSpec, trackIdentity: Int) {
        if (!active.get() || data.isEmpty()) return
        val frameBytes = spec.channels * 2
        val alignedSize = data.size - data.size % frameBytes
        if (alignedSize <= 0) return
        val alignedData = if (alignedSize == data.size) data else data.copyOf(alignedSize)
        val capturedAtNanos = android.os.SystemClock.elapsedRealtimeNanos()
        synchronized(formatLock) {
            val selected = selectedTrackIdentity
            if (selected == null) selectedTrackIdentity = trackIdentity
            else if (selected != trackIdentity) {
                // Do not concatenate independent AudioTrack streams: that would corrupt timing.
                incompatible.incrementAndGet()
                return
            }
            val current = audioSpec
            if (current == null) audioSpec = spec
            else if (current != spec) {
                incompatible.incrementAndGet()
                return
            }
        }
        firstChunkElapsedNanos.compareAndSet(0, capturedAtNanos)
        val queuedAfterReservation = queuedBytes.addAndGet(alignedData.size.toLong())
        if (bytesWritten.get() + queuedAfterReservation > MAX_RECORDING_BYTES) {
            queuedBytes.addAndGet(-alignedData.size.toLong())
            dropped.incrementAndGet()
            return
        }
        if (!queue.offer(Chunk(alignedData, spec, capturedAtNanos))) {
            queuedBytes.addAndGet(-alignedData.size.toLong())
            dropped.incrementAndGet()
        }
    }

    private fun writeAudio() {
        var file: RandomAccessFile? = null
        var expectedNextNanos = 0L
        try {
            file = RandomAccessFile(wavFile, "rw")
            file.setLength(0)
            file.write(ByteArray(44))
            while (true) {
                val chunk = queue.take()
                val data = chunk.data ?: break
                val spec = chunk.spec ?: error("Audio chunk sem formato.")
                val frameBytes = spec.channels * 2
                val capturedAt = chunk.capturedAtNanos

                // A fila pode descartar um bloco quando está cheia. Preserve o relógio de captura
                // preenchendo o intervalo perdido com silêncio; não comprima o tempo e não
                // desloque a fala seguinte para trás na timeline.
                if (expectedNextNanos > 0L && capturedAt > expectedNextNanos) {
                    val gapFrames = TimelineMath.gapFrames(capturedAt - expectedNextNanos, spec.sampleRate)
                    check(gapFrames <= MAX_RECORDING_BYTES / frameBytes) {
                        "O intervalo sem áudio excedeu o limite de tamanho da gravação."
                    }
                    val silenceBytes = gapFrames * frameBytes
                    writeSilence(file, silenceBytes, frameBytes)
                }

                check(bytesWritten.get() + data.size.toLong() <= MAX_RECORDING_BYTES) {
                    "A gravação ultrapassou o limite local de 3 GB."
                }
                file.write(data)
                bytesWritten.addAndGet(data.size.toLong())
                // Audio is processed on the writer thread, never on Discord's real-time callback.
                // Track peak/RMS so an all-zero or near-zero stream cannot be reported as a call recording.
                var sampleIndex = 0
                var localPeak = 0L
                var localSamples = 0L
                var localSquares = 0L
                while (sampleIndex + 1 < data.size) {
                    val sample = ((data[sampleIndex].toInt() and 0xff) or (data[sampleIndex + 1].toInt() shl 8)).toShort().toInt()
                    val absolute = kotlin.math.abs(sample).toLong()
                    if (absolute > localPeak) localPeak = absolute
                    localSquares += sample.toLong() * sample.toLong()
                    localSamples++
                    sampleIndex += 2
                }
                if (localSamples > 0L) {
                    signalSamples.addAndGet(localSamples)
                    signalSumSquares.addAndGet(localSquares)
                    signalPeak.updateAndGet { previous -> maxOf(previous, localPeak) }
                }
                val frames = data.size / frameBytes
                expectedNextNanos = TimelineMath.nextExpected(expectedNextNanos, capturedAt, frames, spec.sampleRate)
                queuedBytes.addAndGet(-data.size.toLong())
            }
            val spec = audioSpec ?: AudioSpec(48_000, 2)
            writeWavHeader(file, bytesWritten.get(), spec)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (error: Throwable) {
            writerError = error.message ?: error.javaClass.simpleName
            active.set(false)
        } finally {
            runCatching { file?.close() }
        }
    }

    private fun writeSilence(file: RandomAccessFile, byteCount: Long, frameBytes: Int) {
        if (byteCount <= 0L) return
        check(bytesWritten.get() + byteCount <= MAX_RECORDING_BYTES) {
            "A linha temporal excedeu o limite local de 3 GB ao preservar um intervalo sem áudio."
        }
        val rawBlockSize = 16 * 1024
        val alignedBlockSize = rawBlockSize - rawBlockSize % frameBytes
        val block = ByteArray(alignedBlockSize.coerceAtLeast(frameBytes))
        var remaining = byteCount
        while (remaining > 0L) {
            val count = minOf(remaining, block.size.toLong()).toInt()
            file.write(block, 0, count)
            bytesWritten.addAndGet(count.toLong())
            remaining -= count
        }
    }

    fun finishAudioOnly() {
        if (active.getAndSet(false)) {
            // Do not block forever if the writer already failed while the queue was full.
            while (writer.isAlive) {
                if (queue.offer(Chunk(null, null), 100, TimeUnit.MILLISECONDS)) break
            }
        }
        writer.join(TimeUnit.SECONDS.toMillis(20))
        check(!writer.isAlive) { "Audio writer did not finish in time; the export was not finalized." }
        check(writerError == null) { "Audio writer failed: ${writerError ?: "unknown error"}" }
    }

    fun finish(
        metadataText: String,
        context: Context,
        pluginStorage: File,
        extraAudioFiles: List<File> = emptyList(),
        microphoneCapturedBytes: Long = 0L,
        microphoneOffsetMs: Long = 0L,
        extraAudioTrackMetadata: List<Map<String, Any>> = emptyList(),
        totalRemoteCapturedBytes: Long = bytesWritten.get(),
        audioTracksForPlayer: List<Map<String, Any>>? = null,
    ): Map<String, Any> {
        finishAudioOnly()
        val spec = audioSpec ?: AudioSpec(48_000, 2)
        val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date(startedAt))
        val zipName = "Discord_Call_$stamp.zip"
        val exportDir = File(pluginStorage, "exports").apply { mkdirs() }
        val temporaryZip = File(exportDir, zipName)
        val metadata = runCatching { JSONObject(metadataText) }.getOrElse { JSONObject() }
        metadata.put("startedAt", startedAt)
        metadata.put("exportedAt", System.currentTimeMillis())
        metadata.put("audio", JSONObject().apply {
            put("file", "audio.wav")
            put("format", "PCM WAV")
            put("sampleRate", spec.sampleRate)
            put("channels", spec.channels)
            put("capturedBytes", bytesWritten.get())
            put("droppedChunks", dropped.get())
            put("incompatibleFormatChunks", incompatible.get())
            put("source", "Primary PCM capture slot; inspect audioTracks for the selected WebRTC sink or AudioTrack sources")
            put("trackIdentity", selectedTrackIdentity ?: JSONObject.NULL)
            put("firstChunkOffsetMs", audioOffsetMs)
        })
        metadata.put("microphone", JSONObject().apply {
            put("file", if (microphoneCapturedBytes > 0) "microphone.wav" else JSONObject.NULL)
            put("capturedBytes", microphoneCapturedBytes)
            put("firstChunkOffsetMs", microphoneOffsetMs)
            put("source", "AudioRecord.read observer; Discord's existing microphone input")
        })
        val remoteTracks = JSONArray()
        val chosenTracks = audioTracksForPlayer ?: buildList {
            add(mapOf(
                "identity" to (selectedTrackIdentity ?: -1), "file" to "audio.wav",
                "kind" to "audiotrack-fallback", "capturedBytes" to bytesWritten.get(),
                "firstChunkOffsetMs" to audioOffsetMs, "sampleRate" to spec.sampleRate, "channels" to spec.channels,
            ))
            addAll(extraAudioTrackMetadata)
            if (microphoneCapturedBytes > 0L) add(mapOf(
                "identity" to "local-microphone", "file" to "microphone.wav", "kind" to "local-microphone",
                "capturedBytes" to microphoneCapturedBytes, "firstChunkOffsetMs" to microphoneOffsetMs,
            ))
        }
        for (track in chosenTracks) remoteTracks.put(JSONObject(track))
        metadata.put("audioTracks", remoteTracks)
        metadata.put("remoteCapturedBytesTotal", totalRemoteCapturedBytes)

        val playerHtml = buildPlayerHtml(metadata)
        ZipOutputStream(FileOutputStream(temporaryZip)).use { zip ->
            zip.putNextEntry(ZipEntry("audio.wav"))
            FileInputStream(wavFile).use { it.copyTo(zip) }
            zip.closeEntry()
            for (extra in extraAudioFiles) {
                zip.putNextEntry(ZipEntry(extra.name))
                FileInputStream(extra).use { it.copyTo(zip) }
                zip.closeEntry()
            }

            zip.putNextEntry(ZipEntry("session.json"))
            zip.write(metadata.toString(2).toByteArray(Charsets.UTF_8))
            zip.closeEntry()

            zip.putNextEntry(ZipEntry("index.html"))
            zip.write(playerHtml.toByteArray(Charsets.UTF_8))
            zip.closeEntry()

            zip.putNextEntry(ZipEntry("README.txt"))
            zip.write(
                "Valenced Call Recording\n\nOpen index.html in a browser after extracting this ZIP. WebRTC sink WAVs are separate decoded streams where the Discord build exposes AudioTrackSink.onData; AudioTrack fallback WAVs are independent playback outputs. microphone.wav, when present, observes an AudioRecord input already used by Discord. Every PCM chunk carries a monotonic timestamp; gaps are preserved as silence so the timeline is not shortened after dropped buffers. A WebRTC sink identity is not assumed to be a Discord user ID. Speaker rows use actual Discord speaking events. When compatible Android MediaCodec H.264/AAC encoders and remote call audio are available, this build also produces a synchronized MP4 video. If remote audio is missing or encoding is unavailable, session.json records the exact reason and does not generate a false complete-call video.\n"
                    .toByteArray(Charsets.UTF_8),
            )
            zip.closeEntry()
        }

        val published = runCatching { publishToDownloads(context, temporaryZip, zipName) }
            .getOrElse { null to temporaryZip }
        val outputFile = published.second ?: temporaryZip

        runCatching { directory.deleteRecursively() }
        if (published.second != null) runCatching { temporaryZip.delete() }

        return mapOf(
            "saved" to true,
            "fileName" to zipName,
            "uri" to (published.first?.toString() ?: Uri.fromFile(outputFile).toString()),
            "location" to (published.first?.toString() ?: outputFile.absolutePath),
            "capturedBytes" to totalRemoteCapturedBytes,
            "primaryTrackCapturedBytes" to bytesWritten.get(),
            "microphoneCapturedBytes" to microphoneCapturedBytes,
            "droppedChunks" to dropped.get(),
            "incompatibleFormatChunks" to incompatible.get(),
            "hasAudio" to (totalRemoteCapturedBytes > 0 || microphoneCapturedBytes > 0),
        )
    }

    fun abort() {
        if (!active.getAndSet(false)) return
        queue.clear()
        queue.offer(Chunk(null, null))
        writer.join(2_000)
        runCatching { directory.deleteRecursively() }
    }

    private fun writeWavHeader(file: RandomAccessFile, audioBytes: Long, spec: AudioSpec) {
        val safeBytes = audioBytes.coerceAtMost(0xfffffff0L).toInt()
        val channels = spec.channels.coerceIn(1, 8)
        val sampleRate = spec.sampleRate
        file.seek(0)
        file.write("RIFF".toByteArray(Charsets.US_ASCII))
        file.writeIntLE(36 + safeBytes)
        file.write("WAVEfmt ".toByteArray(Charsets.US_ASCII))
        file.writeIntLE(16)
        file.writeShortLE(1)
        file.writeShortLE(channels)
        file.writeIntLE(sampleRate)
        file.writeIntLE(sampleRate * channels * 2)
        file.writeShortLE(channels * 2)
        file.writeShortLE(16)
        file.write("data".toByteArray(Charsets.US_ASCII))
        file.writeIntLE(safeBytes)
    }
}

private fun RandomAccessFile.writeIntLE(value: Int) {
    write(value and 0xff)
    write((value shr 8) and 0xff)
    write((value shr 16) and 0xff)
    write((value shr 24) and 0xff)
}

private fun RandomAccessFile.writeShortLE(value: Int) {
    write(value and 0xff)
    write((value shr 8) and 0xff)
}

private fun publishToDownloads(
    context: Context,
    source: File,
    displayName: String,
    mimeType: String = "application/zip",
): Pair<Uri?, File?> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Valenced Calls")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: error("Android did not create a Downloads entry.")
        try {
            resolver.openOutputStream(uri, "w")?.use { output ->
                FileInputStream(source).use { it.copyTo(output) }
            } ?: error("Could not open the Downloads destination.")
            val completed = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, completed, null, null)
            return uri to null
        } catch (error: Throwable) {
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
    }

    val fallback = File(
        context.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: context.filesDir,
        "Valenced Calls/$displayName",
    )
    fallback.parentFile?.mkdirs()
    FileInputStream(source).use { input ->
        FileOutputStream(fallback).use { output -> input.copyTo(output) }
    }
    return Uri.fromFile(fallback) to fallback
}

private fun buildPlayerHtml(metadata: JSONObject): String {
    val safeJson = metadata.toString()
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    return """<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Valenced — gravação da call</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#111318;color:#f1f2f4}*{box-sizing:border-box}body{margin:0;padding:24px;max-width:980px;margin-inline:auto}.card{background:#1b1e25;border:1px solid #30343d;border-radius:18px;padding:20px;margin:14px 0}.muted{color:#a5aab5;font-size:13px}.top{display:flex;align-items:center;gap:12px}.dot{width:10px;height:10px;border-radius:50%;background:#ed4245;box-shadow:0 0 0 5px #ed424522}.title{font-size:21px;font-weight:750}.audio{width:100%;margin-top:18px}.video{display:block;width:100%;max-height:72vh;background:#08090b;border-radius:12px;margin-top:18px}.participant{display:flex;align-items:center;gap:12px;padding:10px 4px;border-bottom:1px solid #30343d}.participant:last-child{border:0}.avatar{width:42px;height:42px;border-radius:50%;background:#343943;display:flex;align-items:center;justify-content:center;font-weight:800;color:#fff;flex:0 0 42px}.name{font-weight:650;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.state{font-size:12px;color:#a5aab5;border-radius:999px;padding:5px 9px;background:#2a2e36}.speaking .state{color:#fff;background:#248046}.speaking .avatar{outline:3px solid #3ba55d}.bar{height:9px;border-radius:20px;background:#30343d;overflow:hidden;margin-top:14px}.progress{height:100%;width:0;background:#3ba55d}.meta{display:flex;justify-content:space-between;gap:10px;margin-top:8px}.empty{padding:20px;color:#a5aab5;text-align:center}
</style></head><body>
<div class="card"><div class="top"><span class="dot"></span><div><div class="title">Gravação da chamada</div><div class="muted">MP4 da call com áudio, participantes e indicadores sincronizados</div></div></div><video id="callVideo" class="video" controls playsinline preload="metadata" hidden></video><audio id="masterAudio" class="audio" controls preload="metadata"></audio><div id="audioTracks" hidden></div><div class="bar"><div id="progress" class="progress"></div></div><div class="meta muted"><span id="elapsed">00:00</span><span id="duration">--:--</span></div></div>
<div class="card"><div class="title">Participantes e atividade de voz</div><p class="muted">O contorno verde indica quem estava falando no instante atual da reprodução.</p><div id="participants"></div></div>
<script>
const DATA=$safeJson;
const video=document.getElementById('callVideo');
const master=document.getElementById('masterAudio');
const audioRoot=document.getElementById('audioTracks');
const safeVideoName=String(DATA.video?.fileName||'');
const useVideo=DATA.video?.created===true&&/^Discord_Call_[0-9]{8}_[0-9]{6}\.mp4$/.test(safeVideoName);
if(useVideo){video.src=safeVideoName;video.hidden=false;master.hidden=true;}
const trackDefs=(Array.isArray(DATA.audioTracks)?DATA.audioTracks:[]).filter(def=>def.file&&Number(def.capturedBytes||0)>0);
if(DATA.microphone?.file&&Number(DATA.microphone?.capturedBytes||0)>0&&!trackDefs.some(def=>String(def.file)===String(DATA.microphone.file)))trackDefs.push({file:DATA.microphone.file,capturedBytes:DATA.microphone.capturedBytes,firstChunkOffsetMs:DATA.microphone.firstChunkOffsetMs,kind:'microphone'});
const audioTracks=[];
if(!useVideo){for(const def of trackDefs){const player=document.createElement('audio');player.preload='auto';player.src=String(def.file);audioRoot.append(player);audioTracks.push({audio:player,offset:Number(def.firstChunkOffsetMs||0)/1000,file:String(def.file)});}if(audioTracks.length){master.src=audioTracks[0].file;audioTracks[0].audio=master;}else{const empty=document.createElement('p');empty.className='muted';empty.textContent='Nenhuma faixa com áudio foi capturada.';audioRoot.append(empty);}}
const events=Array.isArray(DATA.speakingIntervals)?DATA.speakingIntervals:[];
const participants=Array.isArray(DATA.participants)?DATA.participants:[];
const root=document.getElementById('participants');
const rows=new Map();
const fmt=s=>{s=Math.max(0,Math.floor(s||0));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')};
const initials=value=>String(value||'?').trim().split(/\s+/).slice(0,2).map(x=>Array.from(x)[0]||'').join('').toUpperCase()||'?';
const colorFor=id=>{let n=0;for(const c of String(id||''))n=(n*31+c.charCodeAt(0))>>>0;return 'hsl('+(n%360)+' 48% 38%)'};
for(const p of participants){const row=document.createElement('div');row.className='participant';const avatar=document.createElement('div');avatar.className='avatar pseudo';avatar.style.background=colorFor(p.userId);avatar.textContent=initials(p.displayName||p.username||p.userId);const name=document.createElement('div');name.className='name';name.textContent=String(p.displayName||p.username||p.userId||'Participante').slice(0,80);const state=document.createElement('span');state.className='state';state.textContent='Em silêncio';row.append(avatar,name,state);root.append(row);rows.set(String(p.userId),{row,state,participant:p});}
if(!participants.length){const empty=document.createElement('div');empty.className='empty';empty.textContent='Nenhum evento de fala foi recebido nesta versão do Discord.';root.append(empty);}
function currentTimeline(){if(useVideo)return video.currentTime||0;const masterItem=audioTracks.find(item=>item.audio===master)||audioTracks[0];return masterItem?masterItem.audio.currentTime+masterItem.offset:0;}
function syncTracks(){if(useVideo||!master||!audioTracks.length)return;const masterItem=audioTracks.find(item=>item.audio===master)||audioTracks[0];if(!masterItem)return;const timeline=currentTimeline();for(const item of audioTracks){const target=item.audio;if(target===master)continue;const desired=timeline-item.offset;if(desired<0){target.pause();continue;}if(target.readyState>=1&&Math.abs(target.currentTime-desired)>0.075)target.currentTime=Math.max(0,desired);if(!master.paused&&target.paused)target.play().catch(()=>{});else if(master.paused&&!target.paused)target.pause();}}
function update(){const timeline=currentTimeline();const player=useVideo?video:master;for(const [id,ui] of rows){const presence=Array.isArray(ui.participant.presenceIntervals)&&ui.participant.presenceIntervals.length?ui.participant.presenceIntervals:[{startMs:ui.participant.joinedAtMs??0,endMs:ui.participant.leftAtMs??null}];const interval=presence.find(item=>timeline>=Number(item.startMs||0)/1000&&(item.endMs==null||timeline<=Number(item.endMs)/1000));const present=!!interval;const lastEnd=presence.reduce((latest,item)=>item.endMs==null?Infinity:Math.max(latest,Number(item.endMs)/1000),0);ui.row.style.display=present?'flex':'none';const active=present&&events.some(e=>String(e.userId)===id&&timeline>=Number(e.startMs||0)/1000&&timeline<=Number(e.endMs||0)/1000);ui.row.classList.toggle('speaking',active);ui.state.textContent=active?'Falando':(!present&&timeline>lastEnd?'Saiu':'Em silêncio');}document.getElementById('elapsed').textContent=fmt(timeline);document.getElementById('duration').textContent=fmt(player.duration);document.getElementById('progress').style.width=(player.duration?Math.min(100,player.currentTime/player.duration*100):0)+'%';}
const playback=useVideo?video:master;
playback.addEventListener('play',()=>{if(useVideo)return;syncTracks();for(const item of audioTracks){if(item.audio!==master&&item.audio.readyState>=1){const desired=currentTimeline()-item.offset;if(desired>=0){item.audio.currentTime=desired;item.audio.play().catch(()=>{});}}}});
playback.addEventListener('pause',()=>{for(const item of audioTracks)if(item.audio!==master)item.audio.pause();});
playback.addEventListener('seeking',syncTracks);
playback.addEventListener('timeupdate',()=>{syncTracks();update();});
playback.addEventListener('loadedmetadata',update);
for(const item of audioTracks){if(item.audio===master)continue;item.audio.addEventListener('loadedmetadata',syncTracks);}
update();
</script></body></html>"""
}
