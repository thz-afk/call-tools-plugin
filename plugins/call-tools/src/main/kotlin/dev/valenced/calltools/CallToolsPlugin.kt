@file:JvmName("CallToolsPlugin")

package dev.valenced.calltools

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import app.valenced.bridge.asDelegate
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeAsyncMethod
import app.valenced.xposed.api.registerNativeMethod
import dev.valenced.calltools.recorder.AudioTrackCapture
import dev.valenced.calltools.recorder.CallRecorder
import dev.valenced.calltools.recorder.MicPermissionException
import dev.valenced.calltools.recorder.MicrophoneCapture
import dev.valenced.calltools.recorder.RecorderSession
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Native entry point. The JS bundle drives everything through bridge methods;
 * playback is never touched beyond copying decoded PCM out of
 * `AudioTrack.write` in the host process.
 */
@Suppress("UNUSED")
val callTools = plugin {
    val recorder = CallRecorder()
    val includeNonVoice = AtomicBoolean(false)
    val capture = AudioTrackCapture(recorder) { includeNonVoice.get() }
    val appContext = AtomicReference<Context?>()
    val appActivity = AtomicReference<Activity?>()
    val mic = MicrophoneCapture(recorder) { appContext.get() }

    start {
        withAppContext { context -> appContext.set(context) }
        withAppActivity { activity -> appActivity.set(activity) }

        val captureStatus = capture.install()
        log.i("Call Tools native loaded; capture: $captureStatus")

        fun newSessionDirectory(): File {
            val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
            val id = "call-$stamp-${UUID.randomUUID().toString().take(8)}"
            return File(storageDir, "recordings/$id")
        }

        registerNativeMethod("${manifest.id}.ping") {
            mapOf(
                "ok" to true,
                "version" to manifest.version.toString(),
                "captureHook" to capture.statusDetail(),
                "recorderState" to recorder.state.name.lowercase(),
                "micPermission" to mic.hasPermission(),
            )
        }

        registerNativeAsyncMethod("${manifest.id}.recorder.start") { rawArgs ->
            val args = rawArgs.asDelegate()
            val includeNonVoiceArg: Boolean by args.boolean(default = false)
            val recordMicArg: Boolean by args.boolean(default = false)
            includeNonVoice.set(includeNonVoiceArg)
            if (recorder.isRecording) {
                return@registerNativeAsyncMethod mapOf(
                    "error" to "recorder already running",
                    "state" to "recording",
                    "captureHook" to capture.statusDetail(),
                )
            }
            if (recordMicArg && !mic.hasPermission()) {
                return@registerNativeAsyncMethod mapOf(
                    "error" to "mic_permission_required",
                    "state" to "permission",
                    "captureHook" to capture.statusDetail(),
                    "micPermission" to false,
                )
            }
            val directory = newSessionDirectory()
            val session = RecorderSession(directory.name, directory, File(directory, "call.wav"))
            try {
                recorder.start(session)
            } catch (t: Throwable) {
                return@registerNativeAsyncMethod mapOf(
                    "error" to (t.message ?: "recorder start failed"),
                    "state" to recorder.state.name.lowercase(),
                    "sessionId" to session.sessionId,
                    "directory" to directory.absolutePath,
                    "wavPath" to session.wavFile.absolutePath,
                    "captureHook" to capture.statusDetail(),
                )
            }
            if (recordMicArg) {
                try {
                    mic.start()
                } catch (e: MicPermissionException) {
                    return@registerNativeAsyncMethod mapOf(
                        "error" to "mic_permission_required",
                        "state" to "permission",
                        "sessionId" to session.sessionId,
                        "directory" to directory.absolutePath,
                        "wavPath" to session.wavFile.absolutePath,
                        "captureHook" to capture.statusDetail(),
                    )
                } catch (t: Throwable) {
                    log.e(t) { "microphone capture failed" }
                }
            }
            mapOf(
                "error" to null,
                "state" to recorder.state.name.lowercase(),
                "sessionId" to session.sessionId,
                "directory" to directory.absolutePath,
                "wavPath" to session.wavFile.absolutePath,
                "captureHook" to capture.statusDetail(),
            )
        }

        registerNativeAsyncMethod("${manifest.id}.recorder.stop") {
            mic.stop()
            val result = recorder.stop()
            mapOf(
                "sessionId" to result.sessionId,
                "directory" to result.directoryPath,
                "wavPath" to result.wavPath,
                "sampleRate" to result.sampleRate.toDouble(),
                "channels" to result.channels.toDouble(),
                "dataBytes" to result.dataBytes.toDouble(),
                "samplesPerChannel" to result.samplesPerChannel.toDouble(),
                "durationMs" to result.durationMs.toDouble(),
                "acceptedFrames" to result.acceptedFrames.toDouble(),
                "droppedFrames" to result.droppedFrames.toDouble(),
                "droppedFormatFrames" to result.droppedFormatFrames.toDouble(),
                "maxAmplitude" to result.maxAmplitude.toDouble(),
                "silent" to result.silent,
                "error" to result.error,
            )
        }

        registerNativeMethod("${manifest.id}.recorder.status") {
            recorder.status() + mapOf(
                "captureHook" to capture.statusDetail(),
                "micPermission" to mic.hasPermission(),
            )
        }

        registerNativeAsyncMethod("${manifest.id}.recorder.share") { rawArgs ->
            val args = rawArgs.asDelegate()
            val path: String by args.string()
            val activity = appActivity.get()
            val context = appContext.get()
            val file = File(path)
            if (activity == null || context == null || !file.isFile) {
                return@registerNativeAsyncMethod mapOf(
                    "ok" to false,
                    "error" to "file or activity unavailable",
                )
            }
            try {
                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    file,
                )
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "audio/wav"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, file.name)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.startActivity(Intent.createChooser(intent, "Share recording"))
                mapOf("ok" to true, "error" to null)
            } catch (t: Throwable) {
                mapOf("ok" to false, "error" to (t.message ?: t.javaClass.simpleName))
            }
        }

        registerNativeAsyncMethod("${manifest.id}.recorder.openAppSettings") {
            val activity = appActivity.get()
            val context = appContext.get()
            if (activity == null || context == null) {
                return@registerNativeAsyncMethod mapOf("ok" to false, "error" to "activity unavailable")
            }
            val intent = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", context.packageName, null),
            )
            activity.startActivity(intent)
            mapOf("ok" to true, "error" to null)
        }
    }

    stop {
        mic.stop()
        recorder.stopQuietly()
        log.i("Call Tools native stopping")
    }
}
