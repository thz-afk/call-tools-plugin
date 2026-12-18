package dev.valenced.calltools

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.util.zip.CRC32

/**
 * A second, independently named copy of the PCM stream.
 *
 * Each source gets its own directory and short, self-contained WAV segments.
 * The writer thread owns this object: no audio callback performs filesystem I/O.
 * Checkpoints sync PCM first, then publish a WAV header and a tiny sidecar.
 */
internal class AudioRecoveryJournal(
    recordingDirectory: File,
    audioFileName: String,
    private val sessionStartElapsedRealtimeNanos: Long,
) {
    private data class ActiveSegment(
        val sequence: Int,
        val partialFile: File,
        val metaFile: File,
        val output: RandomAccessFile,
        val spec: AudioSpec,
        val offsetMs: Long,
        val crc: CRC32 = CRC32(),
        var dataBytes: Long = 0L,
        var lastCheckpointNanos: Long = 0L,
        var lastCheckpointBytes: Long = 0L,
    )

    private val trackName = audioFileName.removeSuffix(".wav")
    private val trackDirectory = File(File(recordingDirectory, "recovery"), trackName)
    private var active: ActiveSegment? = null
    private var nextSequence = 1
    private var completedSegments = 0
    private var totalBytes = 0L
    private var lastCheckpointNanos = 0L
    private var finished = false

    val segmentCount: Int
        get() = completedSegments + if (active != null) 1 else 0
    val capturedBytes: Long
        get() = totalBytes
    val checkpointNanos: Long
        get() = lastCheckpointNanos

    init {
        require(trackName.matches(Regex("[A-Za-z0-9_-]{1,80}"))) {
            "Unsafe recovery track name."
        }
        // The track name is an identifier, never a path supplied by the caller.
        // Reject an existing symlink in any component before creating/writing files.
        requireChildPath(trackDirectory, recordingDirectory)
    }

    fun append(data: ByteArray, spec: AudioSpec, capturedAtNanos: Long) {
        check(!finished) { "Recovery journal is already finalized." }
        if (data.isEmpty()) return
        val frameBytes = spec.channels * 2
        require(spec.sampleRate in 8_000..192_000 && spec.channels in 1..8)
        require(data.size % frameBytes == 0) { "Recovery PCM is not frame-aligned." }

        var sourceOffset = 0
        var segmentTimestamp = capturedAtNanos
        while (sourceOffset < data.size) {
            var segment = active
            if (segment != null && segment.spec != spec) {
                finalizeActiveSegment()
                segment = null
            }
            if (segment == null) {
                segment = openSegment(spec, segmentTimestamp)
                active = segment
            }

            val segmentLimit = segmentLimitBytes(spec)
            val remainingCapacity = segmentLimit - segment.dataBytes
            if (remainingCapacity <= 0L) {
                finalizeActiveSegment()
                continue
            }
            val remaining = data.size - sourceOffset
            var count = minOf(remaining.toLong(), remainingCapacity).toInt()
            count -= count % frameBytes
            if (count <= 0) {
                finalizeActiveSegment()
                continue
            }

            segment.output.write(data, sourceOffset, count)
            segment.crc.update(data, sourceOffset, count)
            segment.dataBytes += count.toLong()
            totalBytes += count.toLong()
            sourceOffset += count
            val frames = count / frameBytes
            segmentTimestamp += TimelineMath.chunkDurationNanos(frames, spec.sampleRate)

            val now = System.nanoTime()
            if (
                segment.lastCheckpointBytes == 0L ||
                now - segment.lastCheckpointNanos >= CHECKPOINT_INTERVAL_NANOS ||
                segment.dataBytes - segment.lastCheckpointBytes >= CHECKPOINT_BYTE_INTERVAL
            ) {
                checkpoint(segment, now)
            }
            if (segment.dataBytes >= segmentLimitBytes(spec)) {
                finalizeActiveSegment()
            }
        }
    }

    fun finish() {
        if (finished) return
        finalizeActiveSegment()
        finished = true
    }

    private fun openSegment(spec: AudioSpec, capturedAtNanos: Long): ActiveSegment {
        val recoveryRoot = File(trackDirectory.parentFile, "")
        requireChildPath(trackDirectory, recoveryRoot)
        if (!trackDirectory.exists() && !trackDirectory.mkdirs()) {
            throw IOException("Could not create recovery journal directory.")
        }
        check(trackDirectory.isDirectory && !trackDirectory.isSymbolicLinkCompat()) {
            "Recovery journal directory is not a regular directory."
        }
        val sequence = nextSequence++
        val stem = "segment_${sequence.toString().padStart(5, '0')}"
        val partial = File(trackDirectory, "$stem.part")
        val meta = File(trackDirectory, "$stem.meta")
        requireChildPath(partial, trackDirectory)
        requireChildPath(meta, trackDirectory)
        check(!partial.exists() && !meta.exists()) { "Recovery segment already exists." }
        // createNewFile is an exclusive create: refuse an existing file or symlink
        // instead of letting RandomAccessFile("rw") follow and truncate it.
        check(partial.createNewFile()) { "Recovery segment path already exists." }
        requireChildPath(partial, trackDirectory)
        check(partial.isFile && !partial.isSymbolicLinkCompat()) {
            "Recovery segment path is not a regular file."
        }
        val output = RandomAccessFile(partial, "rw")
        output.setLength(0L)
        output.write(ByteArray(WAV_HEADER_BYTES))
        return ActiveSegment(
            sequence = sequence,
            partialFile = partial,
            metaFile = meta,
            output = output,
            spec = spec,
            offsetMs = TimelineMath.offsetMs(
                capturedAtNanos,
                sessionStartElapsedRealtimeNanos,
            ),
            lastCheckpointNanos = System.nanoTime(),
        )
    }

    private fun checkpoint(segment: ActiveSegment, nowNanos: Long) {
        // Force the PCM payload before publishing a header that claims those bytes exist.
        segment.output.fd.sync()
        writeWavHeader(segment.output, segment.dataBytes, segment.spec)
        segment.output.fd.sync()
        segment.output.seek(WAV_HEADER_BYTES.toLong() + segment.dataBytes)
        writeMetaAtomically(
            segment.metaFile,
            segment.spec,
            segment.dataBytes,
            segment.offsetMs,
            segment.crc.value,
        )
        segment.lastCheckpointNanos = nowNanos
        segment.lastCheckpointBytes = segment.dataBytes
        lastCheckpointNanos = nowNanos
    }

    private fun finalizeActiveSegment() {
        val segment = active ?: return
        try {
            if (segment.dataBytes > 0L) {
                checkpoint(segment, System.nanoTime())
            }
            segment.output.close()
            val completed = File(
                segment.partialFile.parentFile,
                segment.partialFile.name.removeSuffix(".part") + ".wav",
            )
            requireChildPath(segment.partialFile, trackDirectory)
            requireChildPath(segment.metaFile, trackDirectory)
            requireChildPath(completed, trackDirectory)
            if (segment.dataBytes > 0L) {
                if (completed.exists() || !segment.partialFile.renameTo(completed)) {
                    throw IOException("Could not atomically finalize recovery segment.")
                }
                completedSegments++
            } else {
                segment.partialFile.delete()
                segment.metaFile.delete()
            }
        } finally {
            active = null
        }
    }

    private fun writeMetaAtomically(
        target: File,
        spec: AudioSpec,
        dataBytes: Long,
        offsetMs: Long,
        crc32: Long,
    ) {
        requireChildPath(target, trackDirectory)
        val temp = File(target.parentFile, target.name + ".tmp")
        requireChildPath(temp, trackDirectory)
        check(!target.exists() || (target.isFile && !target.isSymbolicLinkCompat())) {
            "Recovery metadata target is not a regular file."
        }
        if (temp.exists()) {
            requireChildPath(temp, trackDirectory)
            check(temp.isFile && !temp.isSymbolicLinkCompat()) {
                "Recovery metadata temporary path is not a regular file."
            }
            check(temp.delete()) { "Could not remove stale recovery metadata temporary file." }
        }
        check(temp.createNewFile()) { "Could not exclusively create recovery metadata temporary file." }
        requireChildPath(temp, trackDirectory)
        val body = listOf(
            "v1",
            spec.sampleRate.toString(),
            spec.channels.toString(),
            dataBytes.toString(),
            offsetMs.toString(),
            crc32.toString(),
        ).joinToString("\n", postfix = "\n")
        FileOutputStream(temp).use { output ->
            output.write(body.toByteArray(Charsets.US_ASCII))
            output.fd.sync()
        }
        // On Android/Linux rename replaces an existing regular file atomically.
        // Never delete the previous checkpoint first: a crash between delete and
        // rename would discard the only committed recovery marker.
        if (!temp.renameTo(target)) {
            throw IOException("Could not atomically publish recovery checkpoint metadata; previous checkpoint was preserved.")
        }
    }

    private fun segmentLimitBytes(spec: AudioSpec): Long {
        val bytesPerSecond = spec.sampleRate.toLong() * spec.channels.toLong() * 2L
        return maxOf(bytesPerSecond, bytesPerSecond * SEGMENT_SECONDS)
    }

    private fun writeWavHeader(file: RandomAccessFile, dataBytes: Long, spec: AudioSpec) {
        val safeBytes = dataBytes.coerceAtMost(0xfffffff0L).toInt()
        val channels = spec.channels.coerceIn(1, 8)
        val sampleRate = spec.sampleRate
        file.seek(0L)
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

    companion object {
        private const val WAV_HEADER_BYTES = 44
        private const val SEGMENT_SECONDS = 20L
        private const val CHECKPOINT_INTERVAL_NANOS = 2_000_000_000L
        private const val CHECKPOINT_BYTE_INTERVAL = 2L * 1024L * 1024L
        private const val MAX_SEGMENT_BYTES = 3L * 1024L * 1024L * 1024L

        /**
         * Validates an existing segment, trims bytes after its last committed
         * WAV header, checks its CRC when the sidecar matches that checkpoint,
         * and promotes an interrupted .part file to .wav.
         */
        fun validateAndRepair(file: File, trackName: String): RecoveredJournalSegment? {
            if (!trackName.matches(Regex("[A-Za-z0-9_-]{1,80}"))) return null
            val validSegmentName = file.name.matches(Regex("segment_[0-9]{5,10}\\.(part|wav)"))
            val validPrimaryName = file.name == "$trackName.wav"
            if (!validSegmentName && !validPrimaryName) return null
            return runCatching {
                val parent = file.parentFile ?: return null
                requireChildPath(file, parent)
                check(file.isFile && !file.isSymbolicLinkCompat())
                val metaFile = File(
                    parent,
                    file.name.removeSuffix(".part").removeSuffix(".wav") + ".meta",
                )
                requireChildPath(metaFile, parent)
                val meta = readMeta(metaFile, parent)
                RandomAccessFile(file, "rw").use { input ->
                    if (input.length() < WAV_HEADER_BYTES) return null
                    val header = ByteArray(WAV_HEADER_BYTES)
                    input.seek(0L)
                    input.readFully(header)
                    val headerValid =
                        String(header, 0, 4, Charsets.US_ASCII) == "RIFF" &&
                            String(header, 8, 8, Charsets.US_ASCII) == "WAVEfmt " &&
                            String(header, 36, 4, Charsets.US_ASCII) == "data" &&
                            readUInt16LE(header, 20) == 1L &&
                            readUInt16LE(header, 34) == 16L

                    // The sidecar is the commit record: PCM is synced first, then
                    // the WAV header, then this CRC-protected metadata. It can
                    // therefore reconstruct a torn header or trim bytes written
                    // after the last durable checkpoint.
                    val sampleRate: Int
                    val channels: Int
                    val committedBytes: Long
                    val offsetMs: Long
                    val expectedCrc: Long?
                    if (meta != null) {
                        sampleRate = meta[0].toInt()
                        channels = meta[1].toInt()
                        committedBytes = meta[2]
                        offsetMs = meta[3]
                        expectedCrc = meta[4]
                    } else {
                        // Compatibility path for a valid WAV created before the
                        // sidecar format existed. No checksum can be asserted.
                        if (!headerValid) return null
                        channels = readUInt16LE(header, 22).toInt()
                        sampleRate = readUInt32LE(header, 24).toInt()
                        committedBytes = readUInt32LE(header, 40)
                        offsetMs = 0L
                        expectedCrc = null
                    }

                    val frameBytes = channels * 2
                    if (
                        channels !in 1..8 ||
                        sampleRate !in 8_000..192_000 ||
                        committedBytes <= 0L ||
                        committedBytes > MAX_SEGMENT_BYTES ||
                        committedBytes % frameBytes != 0L ||
                        input.length() < WAV_HEADER_BYTES + committedBytes
                    ) return null

                    val crc = CRC32()
                    input.seek(WAV_HEADER_BYTES.toLong())
                    val buffer = ByteArray(64 * 1024)
                    var remaining = committedBytes
                    while (remaining > 0L) {
                        val count = minOf(buffer.size.toLong(), remaining).toInt()
                        input.readFully(buffer, 0, count)
                        crc.update(buffer, 0, count)
                        remaining -= count.toLong()
                    }
                    if (expectedCrc != null && expectedCrc != crc.value) return null

                    // Rebuild even a damaged header from the last committed spec
                    // and byte count, then discard any uncommitted tail.
                    input.setLength(WAV_HEADER_BYTES + committedBytes)
                    writeWavHeader(input, committedBytes, sampleRate, channels)
                    input.fd.sync()

                    val outputFile = if (file.name.endsWith(".part")) {
                        File(parent, file.name.removeSuffix(".part") + ".wav").also { output ->
                            requireChildPath(output, parent)
                            if (output.exists() || !file.renameTo(output)) return null
                        }
                    } else file

                    RecoveredJournalSegment(
                        file = outputFile,
                        trackName = trackName,
                        sequence = file.name.substringAfter("segment_").substringBefore('.').toIntOrNull() ?: 0,
                        sampleRate = sampleRate,
                        channels = channels,
                        dataBytes = committedBytes,
                        offsetMs = offsetMs,
                        crc32 = crc.value,
                    )
                }
            }.getOrNull()
        }

        private fun writeWavHeader(
            file: RandomAccessFile,
            dataBytes: Long,
            sampleRate: Int,
            channels: Int,
        ) {
            val safeBytes = dataBytes.coerceAtMost(0xfffffff0L).toInt()
            file.seek(0L)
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

        private fun readMeta(file: File, root: File): List<Long>? {
            requireChildPath(file, root)
            if (!file.isFile || file.isSymbolicLinkCompat() || file.length() > 2048L) return null
            val values = runCatching { file.readLines(Charsets.US_ASCII) }.getOrNull() ?: return null
            if (values.size < 6 || values[0] != "v1") return null
            val parsed = values.drop(1).take(5).map { it.toLongOrNull() ?: return null }
            if (
                parsed[0] !in 8_000L..192_000L ||
                parsed[1] !in 1L..8L ||
                parsed[2] <= 0L ||
                parsed[2] > MAX_SEGMENT_BYTES ||
                parsed[3] < 0L ||
                parsed[4] !in 0L..0xffff_ffffL
            ) return null
            return parsed
        }

        private fun readUInt16LE(data: ByteArray, offset: Int): Long =
            ((data[offset].toInt() and 0xff) or
                ((data[offset + 1].toInt() and 0xff) shl 8)).toLong()

        private fun readUInt32LE(data: ByteArray, offset: Int): Long =
            (data[offset].toLong() and 0xffL) or
                ((data[offset + 1].toLong() and 0xffL) shl 8) or
                ((data[offset + 2].toLong() and 0xffL) shl 16) or
                ((data[offset + 3].toLong() and 0xffL) shl 24)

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
    }
}

private fun File.isSymbolicLinkCompat(): Boolean =
    runCatching { absoluteFile.path != canonicalFile.path }.getOrDefault(true)

internal data class RecoveredJournalSegment(
    val file: File,
    val trackName: String,
    val sequence: Int,
    val sampleRate: Int,
    val channels: Int,
    val dataBytes: Long,
    val offsetMs: Long,
    val crc32: Long,
)
