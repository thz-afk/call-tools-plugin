package dev.valenced.calltools

import java.io.File
import java.io.RandomAccessFile

/** Executable smoke tests for the real journal class, without Android dependencies. */
object AudioRecoveryJournalSmoke {
    @JvmStatic
    fun main(args: Array<String>) {
        require(args.isNotEmpty()) { "expected test mode" }
        when (args[0]) {
            "normal" -> normalSegments(File(args[1]))
            "crash-write" -> crashWriter(File(args[1]))
            "recover-crash" -> recoverCrash(File(args[1]))
            "corrupt" -> rejectCorruption(File(args[1]))
            "header-repair" -> repairTornHeader(File(args[1]))
            else -> error("unknown test mode")
        }
    }

    private fun pcm(bytes: Int): ByteArray = ByteArray(bytes) { index ->
        ((index * 37 + 11) % 251).toByte()
    }

    private fun normalSegments(directory: File) {
        check(directory.mkdirs() || directory.isDirectory)
        val sessionStart = 10_000_000_000L
        val journal = AudioRecoveryJournal(directory, "webrtc_track.wav", sessionStart)
        // 400 kB at 8 kHz mono is 25 seconds; journal segments are 20 seconds.
        journal.append(pcm(400_000), AudioSpec(8_000, 1), sessionStart + 1_000_000_000L)
        check(journal.segmentCount == 2) { "expected two short segments" }
        journal.finish()

        val trackDir = File(File(directory, "recovery"), "webrtc_track")
        val files = trackDir.listFiles()?.filter { it.extension == "wav" }?.sortedBy { it.name }
            ?: error("missing completed WAV segments")
        check(files.size == 2) { "expected two finalized WAV segments" }
        val recovered = files.mapNotNull {
            AudioRecoveryJournal.validateAndRepair(it, "webrtc_track")
        }
        check(recovered.size == 2) { "both finalized segments should pass validation" }
        check(recovered.sumOf { it.dataBytes } == 400_000L)
        check(recovered.first().offsetMs == 1_000L) {
            "offset must be read from metadata column 4, not checksum: ${recovered.first().offsetMs}"
        }
        check(recovered.last().offsetMs >= 20_000L)
        check(recovered.all { it.crc32 > 0L })
        check(AudioRecoveryJournal.validateAndRepair(files.first(), "../escape") == null) {
            "untrusted track names must be rejected"
        }
        val symlinkAlias = File(trackDir, "segment_99999.wav")
        val symlinkRejected = runCatching {
            java.nio.file.Files.createSymbolicLink(symlinkAlias.toPath(), files.first().toPath())
            AudioRecoveryJournal.validateAndRepair(symlinkAlias, "webrtc_track") == null
        }.getOrDefault(true)
        check(symlinkRejected) { "recovery must reject symlink aliases, even inside its root" }
        println("PASS normal segmentation, WAV headers, CRC, timeline, and recovery path guards")
    }

    private fun crashWriter(directory: File) {
        check(directory.mkdirs() || directory.isDirectory)
        val sessionStart = 40_000_000_000L
        val journal = AudioRecoveryJournal(directory, "webrtc_track.wav", sessionStart)
        journal.append(pcm(128_000), AudioSpec(16_000, 1), sessionStart + 500_000_000L)
        println("READY")
        System.out.flush()
        // The shell harness sends SIGKILL here to simulate process death mid-recording.
        Thread.sleep(60_000L)
    }

    private fun recoverCrash(directory: File) {
        val trackDir = File(File(directory, "recovery"), "webrtc_track")
        val partial = trackDir.listFiles()?.firstOrNull { it.extension == "part" }
            ?: error("expected an interrupted .part file")
        val recovered = AudioRecoveryJournal.validateAndRepair(partial, "webrtc_track")
            ?: error("last committed checkpoint should survive SIGKILL")
        check(recovered.file.extension == "wav")
        check(recovered.dataBytes == 128_000L)
        check(recovered.offsetMs == 500L)
        check(recovered.file.length() == 44L + recovered.dataBytes)
        println("PASS SIGKILL recovery of last fsynced PCM checkpoint")
    }

    private fun repairTornHeader(directory: File) {
        check(directory.mkdirs() || directory.isDirectory)
        val sessionStart = 60_000_000_000L
        val journal = AudioRecoveryJournal(directory, "remote.wav", sessionStart)
        val spec = AudioSpec(48_000, 2)
        // This crosses the 2 MiB checkpoint threshold, then finish publishes
        // a newer checkpoint by atomically replacing an existing sidecar.
        journal.append(pcm(2_100_000), spec, sessionStart + 250_000_000L)
        journal.append(pcm(100_000), spec, sessionStart + 11_000_000_000L)
        journal.finish()

        val file = File(File(File(directory, "recovery"), "remote"), "segment_00001.wav")
        RandomAccessFile(file, "rw").use { output ->
            output.seek(0L)
            output.write("BROKEN!!".toByteArray())
            output.fd.sync()
        }
        val recovered = AudioRecoveryJournal.validateAndRepair(file, "remote")
            ?: error("valid sidecar must reconstruct a torn WAV header")
        check(recovered.dataBytes == 2_200_000L)
        check(recovered.offsetMs == 250L)
        check(recovered.file.length() == 44L + 2_200_000L)
        RandomAccessFile(recovered.file, "r").use { input ->
            val header = ByteArray(44)
            input.readFully(header)
            check(String(header, 0, 4) == "RIFF")
            check(String(header, 8, 8) == "WAVEfmt ")
            check(String(header, 36, 4) == "data")
        }
        println("PASS torn WAV header rebuilt from last atomic CRC checkpoint")
    }

    private fun rejectCorruption(directory: File) {
        check(directory.mkdirs() || directory.isDirectory)
        val journal = AudioRecoveryJournal(directory, "microphone.wav", 50_000_000_000L)
        journal.append(pcm(32_000), AudioSpec(8_000, 1), 50_000_000_000L)
        journal.finish()
        val file = File(File(File(directory, "recovery"), "microphone"), "segment_00001.wav")
        RandomAccessFile(file, "rw").use { output ->
            output.seek(64L)
            output.write((output.read().let { if (it < 0) 0x7f else it xor 0x7f }))
            output.fd.sync()
        }
        check(AudioRecoveryJournal.validateAndRepair(file, "microphone") == null) {
            "CRC mismatch must not be silently accepted"
        }
        println("PASS CRC mismatch rejected")
    }
}
