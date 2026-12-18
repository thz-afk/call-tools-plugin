@file:JvmName("VoiceRecorderPlugin")

package dev.valenced.calltools

import android.content.ContentValues
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.MediaPlayer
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
import java.util.UUID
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
// Existing 3 GiB per-track ceiling also applies as a shared per-session quota.
private const val MAX_RECORDING_BYTES = 3L * 1024L * 1024L * 1024L
private const val MAX_EXPORT_ARCHIVE_BYTES = MAX_RECORDING_BYTES * 4L
private const val MAX_METADATA_CHARS = 16 * 1024 * 1024
private const val MAX_METADATA_DEPTH = 16
// Each independent sink owns a writer thread. Cap each capture-source family at
// 32 writers; the offline player can still read older exports with more tracks.
private const val MAX_AUDIO_TRACK_IDENTITIES = 32
private const val MAX_PENDING_AUDIO_BYTES_PER_FAMILY = 8L * 1024L * 1024L
private const val MAX_DISCORD_SNOWFLAKE = "18446744073709551615"

private fun isValidSoundboardId(value: String): Boolean =
    value.matches(Regex("^[1-9][0-9]{0,19}$")) &&
        (value.length < 20 || value <= MAX_DISCORD_SNOWFLAKE)

/** Returns normalized JSON plus a bounded warning when bridge metadata is unusable. */
private fun parseRecordingMetadata(raw: String): Pair<JSONObject, String?> {
    if (raw.length > MAX_METADATA_CHARS) {
        return JSONObject() to "Metadata payload exceeded the 16 MiB safety bound; participant metadata was omitted."
    }
    var depth = 0
    var structuralTokens = 0
    var inString = false
    var escaped = false
    for (ch in raw) {
        if (inString) {
            when {
                escaped -> escaped = false
                ch == '\\' -> escaped = true
                ch == '"' -> inString = false
            }
        } else {
            when (ch) {
                '"' -> inString = true
                '{', '[', '}', ']', ',', ':' -> {
                    structuralTokens++
                    if (structuralTokens > 1_500_000) {
                        return JSONObject() to "Metadata structural token count exceeded the safety bound; participant metadata was omitted."
                    }
                    if (ch == '{' || ch == '[') {
                        depth++
                        if (depth > MAX_METADATA_DEPTH) {
                            return JSONObject() to "Metadata nesting exceeded the depth-16 safety bound; participant metadata was omitted."
                        }
                    } else if (ch == '}' || ch == ']') {
                        depth--
                        if (depth < 0) return JSONObject() to "Malformed metadata structure; participant metadata was omitted."
                    }
                }
                else -> Unit
            }
        }
    }
    if (inString || depth != 0) {
        return JSONObject() to "Malformed metadata structure; participant metadata was omitted."
    }
    return try {
        JSONObject(raw) to null
    } catch (_: Exception) {
        JSONObject() to "Metadata was not valid JSON; participant metadata was omitted."
    }
}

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
    var soundboardPreview: MediaPlayer? = null
    val soundboardHandler = android.os.Handler(android.os.Looper.getMainLooper())
    // Valenced's current bridge registry is process-global and does not unregister
    // methods per plugin. Gate every entry point so stale handlers fail closed after stop.
    val nativePluginActive = AtomicBoolean(false)

    start {
        nativePluginActive.set(true)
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
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            android.os.SystemClock.elapsedRealtimeNanos()
        }

        registerNativeMethod("$PLUGIN_ID.recording.start") { args ->
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            require(args.size == 3 && args.all { it is Boolean }) {
                "recording.start requires exactly three boolean arguments; capture was not started."
            }
            activeController.start(
                args[0] as Boolean,
                args[1] as Boolean,
                args[2] as Boolean,
            )
        }

        registerNativeAsyncMethod("$PLUGIN_ID.recording.stop") { args ->
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            // Stop remains available even when a caller sends malformed metadata;
            // malformed bridge input is discarded and explicitly marked in export.
            val metadata = if (args.size == 1 && args[0] is String) {
                args[0] as String
            } else {
                "{\"metadataWarning\":\"Invalid native bridge arguments; metadata omitted.\"}"
            }
            activeController.finish(metadata)
        }

        registerNativeMethod("$PLUGIN_ID.recording.status") {
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            activeController.status()
        }

        registerNativeMethod("$PLUGIN_ID.soundboard.preview") { args ->
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            require(args.size == 1 && args[0] is String) {
                "soundboard.preview requires one sound ID."
            }
            val soundId = args[0] as String
            require(isValidSoundboardId(soundId)) {
                "Invalid Soundboard sound ID."
            }
            val accepted = soundboardHandler.post {
                runCatching {
                    soundboardPreview?.let { old ->
                        runCatching { old.stop() }
                        runCatching { old.release() }
                    }
                    val player = MediaPlayer()
                    soundboardPreview = player
                    player.setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build()
                    )
                    player.setDataSource("https://cdn.discordapp.com/soundboard-sounds/$soundId")
                    player.setOnPreparedListener { prepared ->
                        runCatching { prepared.start() }
                            .onFailure { log.w("Soundboard preview playback failed", it) }
                    }
                    player.setOnCompletionListener { completed ->
                        runCatching { completed.release() }
                        if (soundboardPreview === completed) soundboardPreview = null
                    }
                    player.setOnErrorListener { failed, what, extra ->
                        log.w("Soundboard preview failed (what=$what, extra=$extra)")
                        runCatching { failed.release() }
                        if (soundboardPreview === failed) soundboardPreview = null
                        true
                    }
                    player.prepareAsync()
                }.onFailure { error ->
                    log.w("Could not prepare Soundboard preview", error)
                    soundboardPreview?.let { runCatching { it.release() } }
                    soundboardPreview = null
                }
            }
            mapOf("started" to accepted)
        }

        registerNativeMethod("$PLUGIN_ID.soundboard.stopPreview") {
            check(nativePluginActive.get()) { "Call Tools native plugin is stopped." }
            val accepted = soundboardHandler.post {
                soundboardPreview?.let { player ->
                    runCatching { player.stop() }
                    runCatching { player.release() }
                }
                soundboardPreview = null
            }
            mapOf("stopped" to accepted)
        }
    }

    stop {
        // Disable bridge entry points before tearing down captures/hooks.
        nativePluginActive.set(false)
        soundboardHandler.post {
            soundboardPreview?.let { player ->
                runCatching { player.stop() }
                runCatching { player.release() }
            }
            soundboardPreview = null
        }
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
    private val trackIdentityLimitDrops = AtomicLong(0L)
    // Local speaking state comes from Discord's own speaking events on the JS
    // side; no RMS/VAD work runs on the microphone callback thread here.
    @Volatile private var includeNonVoiceAudio = false
    @Volatile private var hookedMethods = 0
    @Volatile private var hookFailures = 0
    @Volatile private var captureCallAudio = true
    private val lock = Any()
    private val identityLock = Any()
    // A controller instance is single-lifecycle. Once aborted it can never be reopened;
    // plugin restart creates a new controller instance.
    private val closed = AtomicBoolean(false)
    private val trackInventory = ConcurrentHashMap<Int, AudioTrackObservation>()
    private val additionalTrackSessions = ConcurrentHashMap<Int, AudioRecordingSession>()
    private val webRtcSessions = ConcurrentHashMap<Int, AudioRecordingSession>()
    private val webRtcSourceStats = ConcurrentHashMap<Int, LongArray>()
    private val webRtcAudioSeen = AtomicBoolean(false)
    private val primaryTrackIdentity = AtomicReference<Int?>(null)
    @Volatile private var webRtcRecordingBudget: RecordingBudget? = null
    @Volatile private var fallbackRecordingBudget: RecordingBudget? = null
    @Volatile private var microphoneRecordingBudget: RecordingBudget? = null
    @Volatile private var webRtcQueueBudget: RecordingBudget? = null
    @Volatile private var fallbackQueueBudget: RecordingBudget? = null
    @Volatile private var microphoneQueueBudget: RecordingBudget? = null
    @Volatile private var webRtcAddSinkHooks = 0
    @Volatile private var webRtcSinkMethodHooks = 0
    @Volatile private var webRtcDiscoveryError = ""
    @Volatile private var recordingDirectory: File? = null
    private val recoveryLock = Any()
    @Volatile private var recoveryStarted = false
    @Volatile private var recoveryInProgress = false
    @Volatile private var recoveredSessions = 0
    @Volatile private var recoveryError = ""
    @Volatile private var recoveryLastLocation = ""

    /** One writer per observed identity, bounded to the offline player's supported track count. */
    private fun <V : Any> boundedTrack(
        map: ConcurrentHashMap<Int, V>,
        identity: Int,
        create: () -> V,
    ): V? {
        map[identity]?.let { return it }
        return synchronized(identityLock) {
            map[identity] ?: if (map.size >= MAX_AUDIO_TRACK_IDENTITIES) {
                trackIdentityLimitDrops.updateAndGet { current -> if (current == Long.MAX_VALUE) current else current + 1L }
                null
            } else map.computeIfAbsent(identity) { create() }
        }
    }

    fun setContext(context: Context) {
        if (closed.get()) return
        appContext = context.applicationContext
        scheduleInterruptedSessionRecovery(context.applicationContext)
    }

    private fun scheduleInterruptedSessionRecovery(context: Context) {
        synchronized(recoveryLock) {
            if (recoveryStarted) return
            recoveryStarted = true
            recoveryInProgress = true
        }
        Thread({
            try {
                recoveredSessions += recoverInterruptedSessions(context)
            } catch (error: Throwable) {
                recoveryError = error.message ?: error.javaClass.simpleName
            } finally {
                recoveryInProgress = false
            }
        }, "ValencedCallRecovery").apply {
            isDaemon = true
            start()
        }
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
            scheduleInterruptedSessionRecovery(resolved.applicationContext)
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
        if (closed.get()) return
        val active = session ?: return
        if (!active.isActive || !captureCallAudio) return
        if (sampleRate !in 8_000..192_000 || channels !in 1..8 || frames <= 0) return
        if (bitsPerSample !in setOf(16, 32)) return

        val bytesPerSample = bitsPerSample / 8
        val requested = (frames.toLong() * channels * bytesPerSample).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        val duplicate = source.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val byteCount = minOf(requested, duplicate.remaining())
        val aligned = byteCount - byteCount % (channels * bytesPerSample)
        if (aligned <= 0 || !withinCaptureCallbackLimit(aligned.toLong())) return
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
        val budget = webRtcRecordingBudget ?: return
        val queueBudget = webRtcQueueBudget ?: return
        val target = boundedTrack(webRtcSessions, identity) {
            AudioRecordingSession(directory, active.startedAt, "webrtc-track-$identity.wav", active.startElapsedRealtimeNanos, budget, queueBudget)
        } ?: return
        target.offer(pcm16, AudioSpec(sampleRate, channels), identity)
        webRtcAudioSeen.set(true)
        boundedTrack(webRtcSourceStats, identity) { longArrayOf(0L, 0L, 0L) }?.let { stats ->
            stats[0]++
            stats[1] += pcm16.size.toLong()
            stats[2] = android.os.SystemClock.elapsedRealtimeNanos()
        }
    }

    fun start(includeNonVoice: Boolean, captureAudio: Boolean, captureLocalMic: Boolean): Map<String, Any> = synchronized(lock) {
        check(!closed.get()) { "This recorder instance has been stopped; create a new controller before recording." }
        check(resolveAppContext() != null) { "Discord application context is not ready yet." }
        check(!recoveryInProgress) { "O Call Tools ainda está recuperando gravações interrompidas; tente novamente em instantes." }
        check(session == null) { "A recording is already active." }
        check(hookedMethods > 0 || webRtcSinkMethodHooks > 0 || (captureLocalMic && microphoneReadHooks > 0)) {
            "Nenhum callback de áudio pronto para captura foi conectado. AudioTrack.addSink isolado não conta como captura: ainda falta observar onData, AudioTrack.write ou AudioRecord.read."
        }
        includeNonVoiceAudio = includeNonVoice
        captureCallAudio = captureAudio
        captureLocalMicrophone = captureLocalMic
        val timestamp = System.currentTimeMillis()
        val startedElapsedNanos = android.os.SystemClock.elapsedRealtimeNanos()
        val sessionSuffix = UUID.randomUUID().toString().replace("-", "").take(8)
        val recordingsRoot = File(pluginStorage, "recordings")
        requireChildPath(recordingsRoot, pluginStorage)
        check(recordingsRoot.isDirectory || recordingsRoot.mkdirs()) {
            "Could not create the recording directory."
        }
        requireChildPath(recordingsRoot, pluginStorage)
        val dir = File(recordingsRoot, "session-$timestamp-$sessionSuffix")
        requireChildPath(dir, recordingsRoot)
        check(dir.mkdir()) { "Could not create a unique recording session directory." }
        requireChildPath(dir, recordingsRoot)
        recordingDirectory = dir
        // Each source family is bounded by the existing 3 GiB per-file ceiling.
        // Separate budgets avoid silent/mixed fallback streams starving preferred WebRTC.
        val webRtcBudget = RecordingBudget(MAX_RECORDING_BYTES)
        val fallbackBudget = RecordingBudget(MAX_RECORDING_BYTES)
        val microphoneBudget = RecordingBudget(MAX_RECORDING_BYTES)
        val webRtcPendingBudget = RecordingBudget(MAX_PENDING_AUDIO_BYTES_PER_FAMILY)
        val fallbackPendingBudget = RecordingBudget(MAX_PENDING_AUDIO_BYTES_PER_FAMILY)
        val microphonePendingBudget = RecordingBudget(MAX_PENDING_AUDIO_BYTES_PER_FAMILY)
        webRtcRecordingBudget = webRtcBudget
        fallbackRecordingBudget = fallbackBudget
        microphoneRecordingBudget = microphoneBudget
        webRtcQueueBudget = webRtcPendingBudget
        fallbackQueueBudget = fallbackPendingBudget
        microphoneQueueBudget = microphonePendingBudget
        trackInventory.clear()
        trackIdentityLimitDrops.set(0L)
        additionalTrackSessions.clear()
        webRtcSessions.clear()
        webRtcSourceStats.clear()
        webRtcAudioSeen.set(false)
        primaryTrackIdentity.set(null)
        session = AudioRecordingSession(dir, timestamp, "audio.wav", startedElapsedNanos, fallbackBudget, fallbackPendingBudget)
        microphoneSession = if (captureLocalMic && microphoneReadHooks > 0) {
            AudioRecordingSession(dir, timestamp, "microphone.wav", startedElapsedNanos, microphoneBudget, microphonePendingBudget)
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
        if (closed.get()) return null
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
        val observation = boundedTrack(trackInventory, identity) {
            AudioTrackObservation(identity, usage, contentType, sampleRate, channelCount, encoding, audioSessionId)
        } ?: return null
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
        val offset = if (isByteBuffer) 0 else (args.getOrNull(1) as? Int) ?: run {
            observation.rejectedWrites.incrementAndGet()
            return null
        }
        val size = (args.getOrNull(if (isByteBuffer) 1 else 2) as? Int) ?: run {
            observation.rejectedWrites.incrementAndGet()
            return null
        }
        observation.requestedElements.addAndGet(size.toLong().coerceAtLeast(0))
        val outputBytesPerElement = when (data) {
            is ByteArray, is ByteBuffer -> if (encoding == AudioFormat.ENCODING_PCM_8BIT) 2L else 1L
            is ShortArray, is FloatArray -> 2L
            else -> return null
        }
        if (offset < 0 || size <= 0 ||
            !withinCaptureCallbackLimit(size.toLong() * outputBytesPerElement)) {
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
        if (closed.get() || writtenElements <= 0) return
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
                val budget = fallbackRecordingBudget ?: return
                val queueBudget = fallbackQueueBudget ?: return
                boundedTrack(additionalTrackSessions, pending.trackIdentity) {
                    AudioRecordingSession(directory, active.startedAt, "audio-track-${pending.trackIdentity}.wav", active.startElapsedRealtimeNanos, budget, queueBudget)
                } ?: return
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
        if (closed.get()) return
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
        val sourceStats = boundedTrack(microphoneSources, identity) { longArrayOf(source.toLong(), 0L, 0L, 0L) }
        sourceStats?.let { it[1]++ }
        if (!allowedSource) {
            sourceStats?.let { it[3]++ }
            return
        }

        val sampleRate = runCatching { record.sampleRate }.getOrDefault(0)
        val channels = runCatching { record.channelCount }.getOrDefault(0)
        val encoding = runCatching { record.audioFormat }.getOrDefault(AudioFormat.ENCODING_PCM_16BIT)
        if (sampleRate !in 8_000..192_000 || channels !in 1..8) {
            sourceStats?.let { it[3]++ }
            return
        }
        val spec = AudioSpec(sampleRate, channels)
        val data = args.firstOrNull() ?: return
        val offset = if (data is ByteBuffer) 0 else (args.getOrNull(1) as? Int) ?: run {
            sourceStats?.let { it[3]++ }
            return
        }
        val outputBytesPerElement = when (data) {
            is ByteArray, is ByteBuffer -> if (encoding == AudioFormat.ENCODING_PCM_8BIT) 2L else 1L
            is ShortArray, is FloatArray -> 2L
            else -> {
                sourceStats?.let { it[3]++ }
                return
            }
        }
        if (!withinCaptureCallbackLimit(readElements.toLong() * outputBytesPerElement)) {
            sourceStats?.let { it[3]++ }
            return
        }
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
            sourceStats?.let { it[3]++ }
            return
        }
        sourceStats?.let { it[2] += pcm.size.toLong() }
        active.offer(pcm, spec, identity)
    }

    fun finish(metadataText: String): Map<String, Any> = synchronized(lock) {
        check(!closed.get()) { "This recorder instance has been stopped." }
        val active = session ?: error("There is no active recording.")
        // Bound size and nesting before JSONObject parses data crossing native IPC.
        // A malformed metadata payload must not prevent the audio writer from stopping.
        val metadataParse = parseRecordingMetadata(metadataText)
        val parsedMetadata = metadataParse.first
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
            val exportSuffix = UUID.randomUUID().toString().replace("-", "").take(8)
            val mp4ExportDir = File(pluginStorage, "exports")
            requireChildPath(mp4ExportDir, pluginStorage)
            check(mp4ExportDir.isDirectory || mp4ExportDir.mkdirs()) { "Could not create export directory." }
            requireChildPath(mp4ExportDir, pluginStorage)
            val mp4File = File(mp4ExportDir, "Discord_Call_${stamp}_$exportSuffix.mp4")
            requireChildPath(mp4File, mp4ExportDir)
            check(!mp4File.exists()) { "Refusing to overwrite an existing MP4 export." }
            audioFilesForVideo.forEach { input -> requireChildPath(input.file, pluginStorage) }
            val videoResult = runCatching {
                check(selectedRemoteBytes > 0L && selectedRemoteFiles.any { it.exists() && it.length() > 44 }) {
                    "Nenhum áudio remoto da call foi capturado; não vou gerar vídeo com aparência de gravação completa usando somente o microfone local."
                }
                val rendered = CallMp4Renderer.render(mp4File, audioFilesForVideo, JSONObject(parsedMetadata.toString()))
                if (mp4File.length() !in 1_025L..MAX_RECORDING_BYTES) {
                    runCatching { mp4File.delete() }
                    error("O MP4 excedeu o limite local de exportação de 3 GB ou está incompleto.")
                }
                rendered
            }
            val metadataForExport = JSONObject(parsedMetadata.toString()).apply {
                metadataParse.second?.let { put("metadataWarning", it) }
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
            // Remove the plugin-private staging MP4 after any successful publication,
            // including MediaStore's (content Uri, null) result on Android Q+.
            if (videoPublish?.first != null) runCatching { mp4File.delete() }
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
            webRtcRecordingBudget = null
            fallbackRecordingBudget = null
            microphoneRecordingBudget = null
            webRtcQueueBudget = null
            fallbackQueueBudget = null
            microphoneQueueBudget = null
        }
    }

    fun abort() = synchronized(lock) {
        if (!closed.compareAndSet(false, true)) return@synchronized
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
        webRtcRecordingBudget = null
        fallbackRecordingBudget = null
        microphoneRecordingBudget = null
        webRtcQueueBudget = null
        fallbackQueueBudget = null
        microphoneQueueBudget = null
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
        "sessionReservedBytes" to ((webRtcRecordingBudget?.usedBytes() ?: 0L) +
            (fallbackRecordingBudget?.usedBytes() ?: 0L) +
            (microphoneRecordingBudget?.usedBytes() ?: 0L)),
        "microphoneSignal" to mapOf("peakSample" to (microphoneSession?.peakSample ?: 0), "rms" to (microphoneSession?.rms ?: 0.0), "audible" to (microphoneSession?.hasAudibleSignal == true)),
        "localSpeaking" to false,
        "localVadLastFrameNanos" to 0L,
        "microphoneSources" to microphoneSources.map { (id, stats) -> mapOf("identity" to id, "source" to stats[0], "readCalls" to stats[1], "capturedBytes" to stats[2], "rejectedReads" to stats[3]) },
        "droppedChunks" to (session?.droppedChunks ?: 0L),
        "microphoneDroppedChunks" to (microphoneSession?.droppedChunks ?: 0L),
        "trackInventory" to trackInventory.values.map { it.snapshot() }.sortedByDescending { (it["writeCalls"] as? Long) ?: 0L },
        "trackIdentityLimitDrops" to trackIdentityLimitDrops.get(),
        "voiceCommunicationTrackCount" to trackInventory.values.count { it.usage == AudioAttributes.USAGE_VOICE_COMMUNICATION },
        "unknownUsageTrackCount" to trackInventory.values.count { it.usage == AudioAttributes.USAGE_UNKNOWN },
        "hasApplicationContext" to (appContext != null),
        "recoveryInProgress" to recoveryInProgress,
        "recoveredSessions" to recoveredSessions,
        "recoveryError" to recoveryError,
        "recoveryLastLocation" to recoveryLastLocation,
        "recoverySegments" to (
            listOfNotNull(session, microphoneSession) +
                additionalTrackSessions.values.toList() +
                webRtcSessions.values.toList()
            ).sumOf { it.recoverySegments },
        "recoveryBytes" to (
            listOfNotNull(session, microphoneSession) +
                additionalTrackSessions.values.toList() +
                webRtcSessions.values.toList()
            ).sumOf { it.recoveryBytes },
        "recoveryFailures" to (
            listOfNotNull(session, microphoneSession) +
                additionalTrackSessions.values.toList() +
                webRtcSessions.values.toList()
            ).mapNotNull { it.recoveryFailure }.distinct().joinToString(" | "),
        "lastRecoveryCheckpointNanos" to (
            (
                listOfNotNull(session, microphoneSession) +
                    additionalTrackSessions.values.toList() +
                    webRtcSessions.values.toList()
            ).map { it.recoveryLastCheckpointNanos }.maxOrNull() ?: 0L
        ),
        "availableStorageBytes" to pluginStorage.usableSpace,
    )

    private fun recoverInterruptedSessions(context: Context): Int {
        val recordingsRoot = File(pluginStorage, "recordings")
        requireChildPath(recordingsRoot, pluginStorage)
        if (!recordingsRoot.isDirectory) return 0
        val sessionDirectories = recordingsRoot.listFiles()
            ?.filter { candidate ->
                candidate.name.matches(Regex("session-[0-9]{10,16}-[a-fA-F0-9]{8}")) &&
                    runCatching {
                        requireChildPath(candidate, recordingsRoot)
                        candidate.isDirectory
                    }.getOrDefault(false)
            }
            ?.sortedBy { it.name }
            ?.take(128)
            ?: return 0

        var recoveredCount = 0
        for (sessionDirectory in sessionDirectories) {
            try {
                requireChildPath(sessionDirectory, recordingsRoot)
                val recoveredMarker = File(sessionDirectory, ".recovered")
                requireChildPath(recoveredMarker, sessionDirectory)
                if (recoveredMarker.isFile) continue
                val segments = mutableListOf<RecoveredJournalSegment>()
                val recoveryRoot = File(sessionDirectory, "recovery")
                requireChildPath(recoveryRoot, sessionDirectory)
                val trackDirectories = recoveryRoot.listFiles()
                    ?.filter { candidate ->
                        candidate.name.matches(Regex("[A-Za-z0-9_-]{1,80}")) &&
                            runCatching {
                                requireChildPath(candidate, recoveryRoot)
                                candidate.isDirectory
                            }.getOrDefault(false)
                    }
                    ?.sortedBy { it.name }
                    ?.take(64)
                    ?: emptyList()

                for (trackDirectory in trackDirectories) {
                    requireChildPath(trackDirectory, recoveryRoot)
                    val candidates = trackDirectory.listFiles()
                        ?.filter { candidate ->
                            (candidate.name.endsWith(".part") || candidate.name.endsWith(".wav")) &&
                                runCatching {
                                    requireChildPath(candidate, trackDirectory)
                                    candidate.isFile
                                }.getOrDefault(false)
                        }
                        ?.sortedBy { it.name }
                        ?.take(4096)
                        ?: emptyList()
                    for (candidate in candidates) {
                        AudioRecoveryJournal.validateAndRepair(candidate, trackDirectory.name)
                            ?.let(segments::add)
                    }
                }

                // A completed primary WAV may exist if the process died after writer
                // finalization but before the ZIP export. Use it only when its journal
                // copy for that source is not already recoverable.
                val journalTrackNames = segments.map { it.trackName }.toSet()
                val primaryFiles = sessionDirectory.listFiles()
                    ?.filter { candidate ->
                        candidate.name.matches(Regex("[A-Za-z0-9_-]{1,80}\\.wav")) &&
                            runCatching {
                                requireChildPath(candidate, sessionDirectory)
                                candidate.isFile
                            }.getOrDefault(false)
                    }
                    ?.sortedBy { it.name }
                    ?.take(64)
                    ?: emptyList()
                for (primary in primaryFiles) {
                    val trackName = primary.name.removeSuffix(".wav")
                    if (trackName in journalTrackNames) continue
                    AudioRecoveryJournal.validateAndRepair(primary, trackName)
                        ?.let(segments::add)
                }

                if (segments.isEmpty()) continue
                val startedAt = sessionDirectory.name
                    .removePrefix("session-")
                    .substringBefore('-')
                    .toLongOrNull()
                    ?: sessionDirectory.lastModified()
                val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date(startedAt))
                val recoveryId = UUID.randomUUID().toString().replace("-", "").take(8)
                val zipName = "Discord_Call_RECOVERED_${stamp}_${recoveryId}.zip"
                val exportDirectory = File(pluginStorage, "exports")
                requireChildPath(exportDirectory, pluginStorage)
                check(exportDirectory.isDirectory || exportDirectory.mkdirs()) {
                    "Could not create recovery export directory."
                }
                requireChildPath(exportDirectory, pluginStorage)
                val temporaryZip = File(exportDirectory, zipName)
                requireChildPath(temporaryZip, exportDirectory)
                check(!temporaryZip.exists()) { "Refusing to overwrite an existing recovery archive." }
                check(temporaryZip.createNewFile()) { "Could not exclusively create recovery archive." }
                requireChildPath(temporaryZip, exportDirectory)

                val audioTracks = JSONArray()
                val integrity = JSONArray()
                val archiveEntries = mutableListOf<Pair<RecoveredJournalSegment, String>>()
                for (segment in segments.sortedWith(compareBy<RecoveredJournalSegment> { it.offsetMs }.thenBy { it.trackName }.thenBy { it.sequence })) {
                    requireChildPath(segment.file, sessionDirectory)
                    check(segment.file.isFile && segment.file.length() == 44L + segment.dataBytes) {
                        "Recovered segment changed after validation."
                    }
                    val safeTrackName = segment.trackName.take(60)
                    val archiveName = "recovered_${safeTrackName}_seg_${segment.sequence.coerceAtLeast(1).toString().padStart(5, '0')}.wav"
                    check(archiveName.matches(Regex("[A-Za-z0-9_-]{1,96}\\.wav"))) {
                        "Unsafe recovery archive entry."
                    }
                    archiveEntries += segment to archiveName
                    val kind = when {
                        segment.trackName.contains("microphone", ignoreCase = true) -> "local-microphone"
                        segment.trackName.contains("webrtc", ignoreCase = true) -> "webrtc-remote"
                        else -> "audiotrack-fallback"
                    }
                    audioTracks.put(JSONObject().apply {
                        put("identity", segment.trackName)
                        put("file", archiveName)
                        put("kind", kind)
                        put("capturedBytes", segment.dataBytes)
                        put("firstChunkOffsetMs", segment.offsetMs)
                        put("sampleRate", segment.sampleRate)
                        put("channels", segment.channels)
                    })
                    integrity.put(JSONObject().apply {
                        put("file", archiveName)
                        put("bytes", segment.dataBytes)
                        put("crc32", segment.crc32.toString(16))
                        put("track", segment.trackName)
                        put("sequence", segment.sequence)
                    })
                }

                val totalBytes = segments.sumOf { it.dataBytes }
                val metadata = JSONObject().apply {
                    put("sessionId", sessionDirectory.name)
                    put("startedAt", startedAt)
                    put("recoveredAt", System.currentTimeMillis())
                    put("recovered", true)
                    put("recoveryNotice", "Esta gravação foi recuperada de uma sessão interrompida. O áudio posterior ao último checkpoint pode estar ausente.")
                    put("audio", JSONObject().apply {
                        put("file", archiveEntries.first().second)
                        put("format", "PCM WAV segments")
                        put("capturedBytes", totalBytes)
                    })
                    put("audioTracks", audioTracks)
                    put("recoveryIntegrity", integrity)
                    put("participants", JSONArray())
                    put("speakingIntervals", JSONArray())
                }
                val playerHtml = buildPlayerHtml(metadata)
                try {
                    ZipOutputStream(BoundedOutputStream(FileOutputStream(temporaryZip), MAX_EXPORT_ARCHIVE_BYTES)).use { zip ->
                    val usedNames = mutableSetOf<String>()
                    for ((segment, archiveName) in archiveEntries) {
                        requireChildPath(segment.file, sessionDirectory)
                        check(segment.file.isFile && segment.file.length() == 44L + segment.dataBytes) {
                            "Recovery segment changed after validation."
                        }
                        check(usedNames.add(archiveName)) { "Duplicate recovery archive entry." }
                        zip.putNextEntry(ZipEntry(archiveName))
                        FileInputStream(segment.file).use { it.copyTo(zip) }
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
                        "Valenced Call Tools — gravação recuperada\n\nEsta sessão foi interrompida antes da exportação normal. Os segmentos WAV foram validados por cabeçalho RIFF e CRC32 e estão organizados em trilhas com offsets monotônicos. O conteúdo depois do último checkpoint pode não estar disponível. Participantes e eventos de fala não são reconstruídos quando a sessão JavaScript não chegou a persistir seus metadados.\n"
                            .toByteArray(Charsets.UTF_8),
                    )
                    zip.closeEntry()
                    }
                } catch (error: Throwable) {
                    runCatching {
                        requireChildPath(temporaryZip, exportDirectory)
                        temporaryZip.delete()
                    }
                    throw error
                }
                check(temporaryZip.isFile && temporaryZip.length() in 65..MAX_EXPORT_ARCHIVE_BYTES) {
                    "Recovered archive is empty or exceeds its size limit."
                }
                val published = runCatching { publishToDownloads(context, temporaryZip, zipName) }
                    .getOrElse { null to temporaryZip }
                val outputFile = published.second ?: temporaryZip
                val outputLocation = published.first?.toString() ?: outputFile.absolutePath
                check(published.first != null || outputFile.isFile) {
                    "Recovered archive could not be published."
                }
                requireChildPath(recoveredMarker, sessionDirectory)
                recoveredMarker.writeText(
                    "$zipName\n$outputLocation\n",
                    Charsets.UTF_8,
                )
                if (published.first != null) runCatching {
                    requireChildPath(temporaryZip, exportDirectory)
                    temporaryZip.delete()
                }
                // Delete only the verified, canonical session directory; symlink aliases
                // are rejected by requireChildPath before recursive deletion.
                requireChildPath(sessionDirectory, recordingsRoot)
                runCatching { sessionDirectory.deleteRecursively() }
                recoveryLastLocation = outputLocation
                recoveredCount++
            } catch (error: Throwable) {
                recoveryError = "${sessionDirectory.name}: ${error.message ?: error.javaClass.simpleName}"
            }
        }
        return recoveredCount
    }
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
    private val sessionBudget: RecordingBudget,
    private val queueBudget: RecordingBudget,
) {
    private data class Chunk(val data: ByteArray?, val spec: AudioSpec?, val capturedAtNanos: Long = 0L)
    private val queue = ArrayBlockingQueue<Chunk>(256)
    private val active = AtomicBoolean(true)
    private val bytesWritten = AtomicLong(0)
    private val signalSamples = AtomicLong(0)
    private val signalSumSquares = AtomicLong(0)
    private val signalPeak = AtomicLong(0)
    private val dropped = AtomicLong(0)
    @Volatile private var writerError: String? = null
    private val incompatible = AtomicLong(0)
    private val recoveryJournal = AudioRecoveryJournal(
        directory,
        audioFileName,
        startElapsedRealtimeNanos,
    )
    @Volatile private var recoveryError: String? = null
    private val formatLock = Any()
    @Volatile private var audioSpec: AudioSpec? = null
    @Volatile private var selectedTrackIdentity: Int? = null
    val audioFile = File(directory, audioFileName)
    private val wavFile = audioFile
    init {
        require(audioFileName.matches(Regex("[A-Za-z0-9_-]{1,80}\\.wav"))) {
            "Unsafe generated recording track name."
        }
        check(directory.isDirectory) { "Recording session directory is unavailable." }
        requireChildPath(audioFile, directory)
        check(!audioFile.exists()) { "Recording track already exists; refusing to overwrite it." }
        check(audioFile.createNewFile()) { "Could not exclusively create the recording track file." }
        requireChildPath(audioFile, directory)
    }
    private val firstChunkElapsedNanos = AtomicLong(0)
    val audioOffsetMs: Long get() = TimelineMath.offsetMs(firstChunkElapsedNanos.get(), startElapsedRealtimeNanos)
    private val writer = Thread(::writeAudio, "ValencedVoiceRecorderWriter").apply {
        isDaemon = true
        start()
    }

    val isActive: Boolean get() = active.get()
    val capturedBytes: Long get() = bytesWritten.get()
    val droppedChunks: Long get() = dropped.get()
    val recoverySegments: Int get() = recoveryJournal.segmentCount
    val recoveryBytes: Long get() = recoveryJournal.capturedBytes
    val recoveryLastCheckpointNanos: Long get() = recoveryJournal.checkpointNanos
    val recoveryFailure: String? get() = recoveryError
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
        if (!withinCaptureCallbackLimit(alignedSize.toLong())) {
            dropped.incrementAndGet()
            return
        }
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
        val byteCount = alignedData.size.toLong()
        if (bytesWritten.get() + byteCount > MAX_RECORDING_BYTES || !sessionBudget.reserve(byteCount)) {
            dropped.incrementAndGet()
            return
        }
        if (!queueBudget.reserve(byteCount)) {
            sessionBudget.release(byteCount)
            dropped.incrementAndGet()
            return
        }
        if (!queue.offer(Chunk(alignedData, spec, capturedAtNanos))) {
            queueBudget.release(byteCount)
            sessionBudget.release(byteCount)
            dropped.incrementAndGet()
        } else {
            // Anchor only to data actually accepted into the writer queue; a dropped
            // first callback must not shift the exported track's starting offset.
            firstChunkElapsedNanos.updateAndGet { previous ->
                if (previous == 0L || capturedAtNanos < previous) capturedAtNanos else previous
            }
        }
    }

    private fun writeAudio() {
        var file: RandomAccessFile? = null
        var expectedNextNanos = 0L
        try {
            requireChildPath(wavFile, directory)
            file = RandomAccessFile(wavFile, "rw")
            file.setLength(0)
            file.write(ByteArray(44))
            while (true) {
                val chunk = queue.take()
                val data = chunk.data ?: break
                try {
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
                    writeSilence(file, silenceBytes, frameBytes, spec, expectedNextNanos)
                }

                check(bytesWritten.get() + data.size.toLong() <= MAX_RECORDING_BYTES) {
                    "A gravação ultrapassou o limite local de 3 GB."
                }
                if (recoveryError == null) {
                    runCatching {
                        recoveryJournal.append(data, spec, capturedAt)
                    }.onFailure { error ->
                        recoveryError = error.message ?: error.javaClass.simpleName
                    }
                }
                // Commit the recovery copy first: if the primary WAV writer fails
                // on this chunk, the independent journal may still retain it.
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
                } finally {
                    queueBudget.release(data.size.toLong())
                }
            }
            val spec = audioSpec ?: AudioSpec(48_000, 2)
            writeWavHeader(file, bytesWritten.get(), spec)
            file.fd.sync()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (error: Throwable) {
            writerError = error.message ?: error.javaClass.simpleName
            active.set(false)
        } finally {
            // Release queue reservations for chunks not processed if the writer fails.
            while (true) {
                val pending = queue.poll() ?: break
                pending.data?.let { data ->
                    queueBudget.release(data.size.toLong())
                    sessionBudget.release(data.size.toLong())
                }
            }
            runCatching { recoveryJournal.finish() }.onFailure { error ->
                if (recoveryError == null) recoveryError = error.message ?: error.javaClass.simpleName
            }
            runCatching { file?.close() }
        }
    }

    private fun writeSilence(
        file: RandomAccessFile,
        byteCount: Long,
        frameBytes: Int,
        spec: AudioSpec,
        firstAtNanos: Long,
    ) {
        if (byteCount <= 0L) return
        check(bytesWritten.get() + byteCount <= MAX_RECORDING_BYTES) {
            "A linha temporal excedeu o limite local de 3 GB ao preservar um intervalo sem áudio."
        }
        check(sessionBudget.reserve(byteCount)) {
            "O limite de 3 GB da família de captura foi atingido ao preservar um intervalo sem áudio."
        }
        val rawBlockSize = 16 * 1024
        val alignedBlockSize = rawBlockSize - rawBlockSize % frameBytes
        val block = ByteArray(alignedBlockSize.coerceAtLeast(frameBytes))
        var remaining = byteCount
        var nextAtNanos = firstAtNanos
        while (remaining > 0L) {
            val count = minOf(remaining, block.size.toLong()).toInt()
            if (recoveryError == null) {
                runCatching {
                    val silence = if (count == block.size) block else block.copyOf(count)
                    recoveryJournal.append(silence, spec, nextAtNanos)
                }.onFailure { error ->
                    recoveryError = error.message ?: error.javaClass.simpleName
                }
            }
            file.write(block, 0, count)
            bytesWritten.addAndGet(count.toLong())
            nextAtNanos += TimelineMath.chunkDurationNanos(count / frameBytes, spec.sampleRate)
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
        val zipName = "Discord_Call_${stamp}_${UUID.randomUUID().toString().replace("-", "").take(8)}.zip"
        check(zipName.matches(Regex("Discord_Call_[0-9]{8}_[0-9]{6}_[A-Fa-f0-9]{8}\\.zip"))) {
            "Unsafe generated recording archive name."
        }
        val exportDir = File(pluginStorage, "exports")
        requireChildPath(exportDir, pluginStorage)
        check(exportDir.isDirectory || exportDir.mkdirs()) { "Could not create export directory." }
        requireChildPath(exportDir, pluginStorage)
        val temporaryZip = File(exportDir, zipName)
        requireChildPath(temporaryZip, exportDir)
        check(!temporaryZip.exists()) { "Refusing to overwrite an existing recording archive." }
        check(temporaryZip.createNewFile()) { "Could not exclusively create recording archive." }
        requireChildPath(temporaryZip, exportDir)
        require(extraAudioFiles.size <= MAX_AUDIO_TRACK_IDENTITIES + 2) { "Too many export files." }
        // The local microphone is an additional player track beside at most 32 remote sinks.
        require((audioTracksForPlayer?.size ?: extraAudioTrackMetadata.size) <= MAX_AUDIO_TRACK_IDENTITIES + 1) { "Too many audio source tracks." }
        // Final metadata may grow after native fields are appended. Re-validate and
        // degrade to bounded minimal metadata rather than stranding a completed WAV.
        val finalMetadataParse = parseRecordingMetadata(metadataText)
        val metadata = finalMetadataParse.first
        finalMetadataParse.second?.let { metadata.put("metadataWarning", it) }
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
        requireChildPath(wavFile, directory)
        check(wavFile.isFile && wavFile.length() in 45..MAX_RECORDING_BYTES) {
            "Primary audio track is missing, empty or exceeds the recording limit."
        }
        try {
            ZipOutputStream(BoundedOutputStream(FileOutputStream(temporaryZip), MAX_EXPORT_ARCHIVE_BYTES)).use { zip ->
            zip.putNextEntry(ZipEntry("audio.wav"))
            FileInputStream(wavFile).use { it.copyTo(zip) }
            zip.closeEntry()
            val seenEntries = mutableSetOf("audio.wav", "session.json", "index.html", "README.txt")
            for (extra in extraAudioFiles) {
                requireChildPath(extra, pluginStorage)
                require(extra.isFile && extra.length() in 45..MAX_RECORDING_BYTES) {
                    "Generated export file is missing, empty, or exceeds the per-file recording limit."
                }
                require(extra.name.matches(Regex("(?:[A-Za-z0-9_-]{1,96}\\.wav|Discord_Call_[0-9]{8}_[0-9]{6}_[A-Fa-f0-9]{8}\\.mp4)"))) {
                    "Unsafe generated export entry name; export aborted."
                }
                require(seenEntries.add(extra.name)) { "Duplicate generated export entry name." }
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
        } catch (error: Throwable) {
            runCatching {
                requireChildPath(temporaryZip, exportDir)
                temporaryZip.delete()
            }
            throw error
        }
        check(temporaryZip.isFile && temporaryZip.length() in 65..MAX_EXPORT_ARCHIVE_BYTES) {
            "Recording archive is empty or exceeds its size limit."
        }

        val published = runCatching { publishToDownloads(context, temporaryZip, zipName) }
            .getOrElse { null to temporaryZip }
        val outputFile = published.second ?: temporaryZip

        runCatching {
            requireChildPath(directory, pluginStorage)
            directory.deleteRecursively()
        }
        // A successful MediaStore publication returns (content Uri, null) on
        // Android Q+, so testing `second != null` leaves a private staging copy behind.
        if (published.first != null) runCatching { temporaryZip.delete() }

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
        // Treat plugin shutdown as an interrupted-but-recoverable recording:
        // enqueue a sentinel after accepted chunks, allow the writer to checkpoint
        // and finalize the recovery segments, and never delete the session directory.
        if (active.getAndSet(false)) {
            while (writer.isAlive) {
                if (queue.offer(Chunk(null, null), 100, TimeUnit.MILLISECONDS)) break
            }
        }
        writer.join(TimeUnit.SECONDS.toMillis(20))
        if (writer.isAlive) writer.interrupt()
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
    require(displayName.matches(Regex("Discord_Call_(?:RECOVERED_)?[0-9]{8}_[0-9]{6}_[A-Fa-f0-9]{8}\\.(zip|mp4)"))) {
        "Unsafe generated export display name."
    }
    val sourceRoot = source.parentFile ?: error("Export source has no parent directory.")
    requireChildPath(source, sourceRoot)
    check(source.isFile && source.length() in 1..MAX_EXPORT_ARCHIVE_BYTES) { "Export source is missing or invalid." }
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

    val fallbackRoot = context.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: context.filesDir
    val fallbackDirectory = File(fallbackRoot, "Valenced Calls")
    requireChildPath(fallbackDirectory, fallbackRoot)
    check(fallbackDirectory.isDirectory || fallbackDirectory.mkdirs()) { "Could not create private export directory." }
    requireChildPath(fallbackDirectory, fallbackRoot)
    val fallback = File(fallbackDirectory, displayName)
    requireChildPath(fallback, fallbackDirectory)
    check(!fallback.exists()) { "Refusing to overwrite an existing export file." }
    check(fallback.createNewFile()) { "Could not exclusively create the export destination." }
    requireChildPath(fallback, fallbackDirectory)
    try {
        FileInputStream(source).use { input ->
            FileOutputStream(fallback).use { output -> input.copyTo(output) }
        }
    } catch (error: Throwable) {
        runCatching {
            requireChildPath(fallback, fallbackDirectory)
            fallback.delete()
        }
        throw error
    }
    return Uri.fromFile(fallback) to fallback
}

private fun buildPlayerHtml(metadata: JSONObject): String {
    val safeJson = escapeJsonForHtmlScript(metadata.toString())
    // A per-export nonce permits only this fixed player script; no unsafe-inline.
    val scriptNonce = UUID.randomUUID().toString().replace("-", "")
    return """<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-$scriptNonce'; style-src 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Valenced — gravação da call</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#111318;color:#f1f2f4}*{box-sizing:border-box}body{margin:0;padding:24px;max-width:980px;margin-inline:auto}.card{background:#1b1e25;border:1px solid #30343d;border-radius:18px;padding:20px;margin:14px 0}.muted{color:#a5aab5;font-size:13px}.top{display:flex;align-items:center;gap:12px}.dot{width:10px;height:10px;border-radius:50%;background:#ed4245;box-shadow:0 0 0 5px #ed424522}.title{font-size:21px;font-weight:750}.audio{width:100%;margin-top:18px}.video{display:block;width:100%;max-height:72vh;background:#08090b;border-radius:12px;margin-top:18px}.participant{display:flex;align-items:center;gap:12px;padding:10px 4px;border-bottom:1px solid #30343d}.participant:last-child{border:0}.avatar{width:42px;height:42px;border-radius:50%;background:#343943;display:flex;align-items:center;justify-content:center;font-weight:800;color:#fff;flex:0 0 42px}.name{font-weight:650;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.state{font-size:12px;color:#a5aab5;border-radius:999px;padding:5px 9px;background:#2a2e36}.speaking .state{color:#fff;background:#248046}.speaking .avatar{outline:3px solid #3ba55d}.bar{height:9px;border-radius:20px;background:#30343d;overflow:hidden;margin-top:14px}.progress{height:100%;width:0;background:#3ba55d}.meta{display:flex;justify-content:space-between;gap:10px;margin-top:8px}.empty{padding:20px;color:#a5aab5;text-align:center}
</style></head><body>
<div class="card"><div class="top"><span class="dot"></span><div><div class="title">Gravação da chamada</div><div class="muted">MP4 da call com áudio, participantes e indicadores sincronizados</div></div></div><video id="callVideo" class="video" controls playsinline preload="metadata" hidden></video><audio id="masterAudio" class="audio" controls preload="metadata"></audio><div id="audioTracks" hidden></div><div class="bar"><div id="progress" class="progress"></div></div><div class="meta muted"><span id="elapsed">00:00</span><span id="duration">--:--</span></div></div>
<div class="card"><div class="title">Participantes e atividade de voz</div><p class="muted">O contorno verde indica quem estava falando no instante atual da reprodução.</p><div id="participants"></div></div>
<script id="calltools-session-data" type="application/json">$safeJson</script>
<script nonce="$scriptNonce">
// JSON.parse preserves a hostile "__proto__" key as data; object-literal
// interpolation would instead trigger JavaScript's special prototype setter.
const DATA=JSON.parse(document.getElementById('calltools-session-data').textContent||'{}');
const video=document.getElementById('callVideo');
const master=document.getElementById('masterAudio');
const audioRoot=document.getElementById('audioTracks');
const safeVideoName=String(DATA.video?.fileName||'');
const useVideo=DATA.video?.created===true&&/^Discord_Call_[0-9]{8}_[0-9]{6}_[A-Fa-f0-9]{8}\.mp4$/.test(safeVideoName);
if(useVideo){video.src=safeVideoName;video.hidden=false;master.hidden=true;}
const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const safeAudioFile=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,96}\.wav$/.test(value);
const safeOffset=value=>value===undefined||(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=86400000);
const trackDefs=(Array.isArray(DATA.audioTracks)&&DATA.audioTracks.length<=512?DATA.audioTracks:[]).filter(def=>isRecord(def)&&safeAudioFile(def.file)&&typeof def.capturedBytes==='number'&&Number.isSafeInteger(def.capturedBytes)&&def.capturedBytes>0&&safeOffset(def.firstChunkOffsetMs));
const microphone=DATA.microphone;
if(isRecord(microphone)&&safeAudioFile(microphone.file)&&typeof microphone.capturedBytes==='number'&&Number.isSafeInteger(microphone.capturedBytes)&&microphone.capturedBytes>0&&safeOffset(microphone.firstChunkOffsetMs)&&!trackDefs.some(def=>def.file===microphone.file)&&trackDefs.length<512)trackDefs.push({file:microphone.file,capturedBytes:microphone.capturedBytes,firstChunkOffsetMs:microphone.firstChunkOffsetMs,kind:'microphone'});
const audioTracks=[];
if(!useVideo){for(const def of trackDefs){const player=document.createElement('audio');player.preload='auto';player.src=def.file;audioRoot.append(player);audioTracks.push({audio:player,offset:(def.firstChunkOffsetMs??0)/1000,file:def.file});}if(audioTracks.length){master.src=audioTracks[0].file;audioTracks[0].audio=master;}else{const empty=document.createElement('p');empty.className='muted';empty.textContent='Nenhuma faixa com áudio foi capturada.';audioRoot.append(empty);}}
const events=Array.isArray(DATA.speakingIntervals)&&DATA.speakingIntervals.length<=100000?DATA.speakingIntervals:[];
const participantsRaw=Array.isArray(DATA.participants)&&DATA.participants.length<=10000?DATA.participants:[];
const participants=[];const participantIds=new Set();let totalPresenceIntervals=0;
for(const person of participantsRaw){if(!isRecord(person)||typeof person.userId!=='string'||!/^[1-9][0-9]{16,19}$/.test(person.userId)||participantIds.has(person.userId))continue;const username=typeof person.username==='string'&&person.username.length<=256?person.username:person.userId;const display=typeof person.displayName==='string'&&person.displayName.length<=256?person.displayName:username;let intervals=[];if(Array.isArray(person.presenceIntervals)&&person.presenceIntervals.length>0){if(person.presenceIntervals.length>1000||totalPresenceIntervals+person.presenceIntervals.length>100000)continue;let previousEnd=-1;let valid=true;for(const interval of person.presenceIntervals){if(!isRecord(interval)||typeof interval.startMs!=='number'||!Number.isFinite(interval.startMs)||interval.startMs<0||(interval.endMs!==null&&(typeof interval.endMs!=='number'||!Number.isFinite(interval.endMs)||interval.endMs<interval.startMs))||interval.startMs<previousEnd){valid=false;break;}intervals.push({startMs:interval.startMs,endMs:interval.endMs});previousEnd=interval.endMs===null?Infinity:interval.endMs;}if(!valid)continue;}else{const joined=person.joinedAtMs===undefined||person.joinedAtMs===null?0:person.joinedAtMs;const left=person.leftAtMs===undefined?null:person.leftAtMs;if(typeof joined!=='number'||!Number.isFinite(joined)||joined<0||(left!==null&&(typeof left!=='number'||!Number.isFinite(left)||left<joined)))continue;intervals=[{startMs:joined,endMs:left}];}participantIds.add(person.userId);totalPresenceIntervals+=intervals.length;participants.push({userId:person.userId,username,displayName:display,presenceIntervals:intervals});}
const eventIndex=new Map();
for(const event of events){if(!event||typeof event.userId!=='string'||!/^[1-9][0-9]{16,19}$/.test(event.userId)||typeof event.startMs!=='number'||!Number.isFinite(event.startMs)||typeof event.endMs!=='number'||!Number.isFinite(event.endMs)||event.startMs<0||event.endMs<event.startMs)continue;const list=eventIndex.get(event.userId)||[];if(list.length<100000){list.push([event.startMs,event.endMs]);eventIndex.set(event.userId,list);}}
for(const list of eventIndex.values())list.sort((a,b)=>a[0]-b[0]);
const isSpeaking=(id,timelineMs)=>{const list=eventIndex.get(id);if(!list)return false;let lo=0,hi=list.length;while(lo<hi){const mid=(lo+hi)>>>1;if(list[mid][0]<=timelineMs)lo=mid+1;else hi=mid;}return lo>0&&timelineMs<=list[lo-1][1];};
const root=document.getElementById('participants');
const rows=new Map();
const fmt=s=>{s=Math.max(0,Math.floor(Number.isFinite(Number(s))?Number(s):0));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')};
const hiddenFormat=/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
const displayName=value=>String(value||'Participante').slice(0,256).replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g,'').slice(0,80);
const initials=value=>String(value||'?').trim().split(/\s+/).slice(0,2).map(x=>Array.from(x)[0]||'').join('').toUpperCase()||'?';
const colorFor=id=>{let n=0;for(const c of String(id||''))n=(n*31+c.charCodeAt(0))>>>0;return 'hsl('+(n%360)+' 48% 38%)'};
for(const p of participants){const row=document.createElement('div');row.className='participant';const avatar=document.createElement('div');avatar.className='avatar pseudo';avatar.style.background=colorFor(p.userId);avatar.textContent=initials(displayName(p.displayName||p.username||p.userId));const name=document.createElement('div');name.className='name';const rawName=p.displayName||p.username||p.userId;const suspicious=hiddenFormat.test(rawName);name.textContent=displayName(rawName)+(suspicious?' ⚠':'');if(suspicious)name.title='O nome contém caracteres invisíveis/de formatação; a identidade é o ID do Discord.';const state=document.createElement('span');state.className='state';state.textContent='Em silêncio';row.append(avatar,name,state);root.append(row);rows.set(p.userId,{row,state,participant:p});}
if(!participants.length){const empty=document.createElement('div');empty.className='empty';empty.textContent='Nenhum evento de fala foi recebido nesta versão do Discord.';root.append(empty);}
function currentTimeline(){if(useVideo)return video.currentTime||0;const masterItem=audioTracks.find(item=>item.audio===master)||audioTracks[0];return masterItem?masterItem.audio.currentTime+masterItem.offset:0;}
function syncTracks(){if(useVideo||!master||!audioTracks.length)return;const masterItem=audioTracks.find(item=>item.audio===master)||audioTracks[0];if(!masterItem)return;const timeline=currentTimeline();for(const item of audioTracks){const target=item.audio;if(target===master)continue;const desired=timeline-item.offset;if(desired<0){target.pause();continue;}if(target.readyState>=1&&Math.abs(target.currentTime-desired)>0.075)target.currentTime=Math.max(0,desired);if(!master.paused&&target.paused)target.play().catch(()=>{ /* Playback remains user-controlled if browser autoplay is denied. */ });else if(master.paused&&!target.paused)target.pause();}}
function update(){const timeline=currentTimeline();const timelineMs=timeline*1000;const player=useVideo?video:master;for(const [id,ui] of rows){const presence=ui.participant.presenceIntervals;let lo=0,hi=presence.length;while(lo<hi){const mid=(lo+hi)>>>1;if(presence[mid].startMs<=timelineMs)lo=mid+1;else hi=mid;}const interval=lo>0?presence[lo-1]:null;const present=!!interval&&(interval.endMs===null||timelineMs<=interval.endMs);const last=presence[presence.length-1];const lastEnd=last?(last.endMs===null?Infinity:last.endMs/1000):0;ui.row.style.display=present?'flex':'none';const active=present&&isSpeaking(id,timelineMs);ui.row.classList.toggle('speaking',active);ui.state.textContent=active?'Falando':(!present&&timeline>lastEnd?'Saiu':'Em silêncio');}document.getElementById('elapsed').textContent=fmt(timeline);document.getElementById('duration').textContent=fmt(player.duration);document.getElementById('progress').style.width=(player.duration?Math.min(100,player.currentTime/player.duration*100):0)+'%';}
const playback=useVideo?video:master;
playback.addEventListener('play',()=>{if(useVideo)return;syncTracks();for(const item of audioTracks){if(item.audio!==master&&item.audio.readyState>=1){const desired=currentTimeline()-item.offset;if(desired>=0){item.audio.currentTime=desired;item.audio.play().catch(()=>{ /* Playback remains user-controlled if browser autoplay is denied. */ });}}}});
playback.addEventListener('pause',()=>{for(const item of audioTracks)if(item.audio!==master)item.audio.pause();});
playback.addEventListener('seeking',syncTracks);
playback.addEventListener('timeupdate',()=>{syncTracks();update();});
playback.addEventListener('loadedmetadata',update);
for(const item of audioTracks){if(item.audio===master)continue;item.audio.addEventListener('loadedmetadata',syncTracks);}
update();
</script></body></html>"""
}
