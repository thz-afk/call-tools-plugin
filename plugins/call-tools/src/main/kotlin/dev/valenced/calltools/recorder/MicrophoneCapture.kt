package dev.valenced.calltools.recorder

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder

class MicPermissionException : IllegalStateException("RECORD_AUDIO permission not granted")

/** Optional local microphone tap, mixed into the same WAV as remote audio. Off by default. */
class MicrophoneCapture(
    private val recorder: CallRecorder,
    private val contextProvider: () -> Context?,
) {
    @Volatile
    private var thread: Thread? = null

    @Volatile
    private var record: AudioRecord? = null

    fun hasPermission(): Boolean {
        val context = contextProvider() ?: return false
        return context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
    }

    @Synchronized
    fun start() {
        if (thread != null) return
        if (!hasPermission()) throw MicPermissionException()
        val minBuffer = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val audioRecord = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minBuffer, SAMPLE_RATE / 10 * 2),
        )
        check(audioRecord.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord init failed" }
        record = audioRecord
        audioRecord.startRecording()
        thread = Thread({ readLoop(audioRecord) }, "call-tools-mic").apply {
            isDaemon = true
            start()
        }
    }

    @Synchronized
    fun stop() {
        val current = record
        record = null
        thread = null
        try {
            current?.stop()
        } catch (_: Throwable) {
        }
        try {
            current?.release()
        } catch (_: Throwable) {
        }
    }

    private fun readLoop(audioRecord: AudioRecord) {
        val buffer = ByteArray(SAMPLE_RATE / 10 * 2)
        while (record === audioRecord && recorder.isRecording) {
            val read = try {
                audioRecord.read(buffer, 0, buffer.size)
            } catch (_: Throwable) {
                -1
            }
            if (read > 0) {
                recorder.offerMic(
                    PcmFrame(buffer.copyOf(read), SAMPLE_RATE, 1, isVoice = true),
                )
            } else {
                break
            }
        }
    }

    companion object {
        const val SAMPLE_RATE = 48000
    }
}
