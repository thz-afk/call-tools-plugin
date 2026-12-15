package dev.valenced.calltools.recorder.tests

import dev.valenced.calltools.recorder.CallRecorder
import dev.valenced.calltools.recorder.CaptureFilter
import dev.valenced.calltools.recorder.PcmConvert
import dev.valenced.calltools.recorder.PcmFrame
import dev.valenced.calltools.recorder.RecorderSession
import java.io.File
import java.nio.file.Files

private var failures = 0

private fun check(name: String, condition: Boolean, detail: String = "") {
    if (condition) {
        println("ok - $name")
    } else {
        failures++
        println("FAIL - $name $detail")
    }
}

private fun sineFrame(samples: Int, sampleRate: Int = 48000, channels: Int = 1): PcmFrame {
    val shorts = ShortArray(samples * channels)
    for (i in 0 until samples) {
        val v = (sin(i.toDouble() * 0.1) * 12000).toInt().toShort()
        for (c in 0 until channels) shorts[i * channels + c] = v
    }
    return PcmFrame(PcmConvert.shortsToBytes(shorts), sampleRate, channels, isVoice = true)
}

private fun sin(x: Double): Double {
    var s = x
    var term = x
    var n = 1
    while (n < 20) {
        term *= -x * x / ((2 * n) * (2 * n + 1))
        s += term
        n++
    }
    return s
}

fun main() {
    // CaptureFilter matrix.
    check("voice usage captured", CaptureFilter.shouldCapture(CaptureFilter.USAGE_VOICE_COMMUNICATION, CaptureFilter.CONTENT_TYPE_UNKNOWN, false))
    check("speech captured", CaptureFilter.shouldCapture(CaptureFilter.USAGE_MEDIA, CaptureFilter.CONTENT_TYPE_SPEECH, false))
    check("music rejected by default", !CaptureFilter.shouldCapture(CaptureFilter.USAGE_MEDIA, CaptureFilter.CONTENT_TYPE_MUSIC, false))
    check("music captured when enabled", CaptureFilter.shouldCapture(CaptureFilter.USAGE_MEDIA, CaptureFilter.CONTENT_TYPE_MUSIC, true))
    check("notification rejected by default", !CaptureFilter.shouldCapture(CaptureFilter.USAGE_NOTIFICATION, CaptureFilter.CONTENT_TYPE_SONIFICATION, false))

    // PCM round trip.
    val original = shortArrayOf(0, 1, -1, 32767, -32768, 12345)
    val roundTrip = PcmConvert.bytesToShorts(PcmConvert.shortsToBytes(original))
    check("pcm round trip", original.contentEquals(roundTrip))

    // Saturating mix.
    val target = shortArrayOf(Short.MAX_VALUE, -5, 10)
    PcmConvert.mixInto(target, shortArrayOf(100, -100, 5))
    check("mix saturates", target[0] == Short.MAX_VALUE && target[1] == (-105).toShort() && target[2] == 15.toShort(),
        "got ${target.contentToString()}")

    // Channel conversion: stereo -> mono averages, mono -> stereo duplicates.
    val stereo = PcmConvert.shortsToBytes(shortArrayOf(100, 300, -100, 100))
    val mono = PcmConvert.convertChannels(stereo, 2, 1)
    check("stereo to mono averages", mono != null && PcmConvert.bytesToShorts(mono).contentEquals(shortArrayOf(200, 0)))
    val monoIn = PcmConvert.shortsToBytes(shortArrayOf(7, -7))
    val stereoOut = PcmConvert.convertChannels(monoIn, 1, 2)
    check("mono to stereo duplicates", stereoOut != null && PcmConvert.bytesToShorts(stereoOut).contentEquals(shortArrayOf(7, 7, -7, -7)))

    // Recorder: rejected before start, real samples after.
    val recorder = CallRecorder()
    check("offer before start rejected", !recorder.offer(sineFrame(480)))

    val dir = Files.createTempDirectory("calltools-test").toFile()
    val sessionDir = File(dir, "session1")
    val session = RecorderSession("session1", sessionDir, File(sessionDir, "call.wav"))
    recorder.start(session)
    check("offer accepted while recording", recorder.offer(sineFrame(4800)))
    recorder.offer(sineFrame(4800))
    // Different sample rate after the format locked: dropped and counted.
    recorder.offer(sineFrame(4410, sampleRate = 44100))
    val result = recorder.stop()
    check("wav file exists", session.wavFile.isFile && session.wavFile.length() > 44)
    check("samples counted", result.samplesPerChannel == 9600L, "got ${result.samplesPerChannel}")
    check("non-silent detected", !result.silent && result.maxAmplitude > 0, "amp=${result.maxAmplitude}")
    check("format mismatch counted", result.droppedFormatFrames >= 1, "got ${result.droppedFormatFrames}")
    check("duration derived from samples", result.durationMs == 200L, "got ${result.durationMs}")
    val bytes = session.wavFile.readBytes()
    check("wav header patched", bytes.copyOfRange(0, 4).contentEquals(byteArrayOf('R'.code.toByte(), 'I'.code.toByte(), 'F'.code.toByte(), 'F'.code.toByte())) &&
        bytes.copyOfRange(36, 40).contentEquals(byteArrayOf('d'.code.toByte(), 'a'.code.toByte(), 't'.code.toByte(), 'a'.code.toByte())),
        "header=${bytes.copyOfRange(0, 44).toList()}")

    // Silence must be reported as failure, never as success.
    val silentRecorder = CallRecorder()
    val silentDir = File(dir, "session2")
    silentRecorder.start(RecorderSession("session2", silentDir, File(silentDir, "call.wav")))
    silentRecorder.offer(PcmFrame(ByteArray(4800 * 2), 48000, 1, isVoice = true))
    val silentResult = silentRecorder.stop()
    check("silent capture flagged", silentResult.silent && silentResult.error != null)

    // Empty recording errors too.
    val emptyRecorder = CallRecorder()
    val emptyDir = File(dir, "session3")
    emptyRecorder.start(RecorderSession("session3", emptyDir, File(emptyDir, "call.wav")))
    val emptyResult = emptyRecorder.stop()
    check("empty capture flagged", emptyResult.silent && emptyResult.error != null)

    if (failures > 0) {
        println("$failures failures")
        kotlin.system.exitProcess(1)
    }
    println("all recorder tests passed")
}
