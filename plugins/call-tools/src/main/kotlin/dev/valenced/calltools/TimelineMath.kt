package dev.valenced.calltools

/**
 * Pure timeline arithmetic for the recorder writer. Kept free of Android
 * types so the JVM tests can exercise gap preservation and drift handling.
 */
internal object TimelineMath {
    /** Whole PCM frames that fit in [gapNanos] at [sampleRate]. */
    fun gapFrames(gapNanos: Long, sampleRate: Int): Long {
        if (gapNanos <= 0L || sampleRate <= 0) return 0L
        val wholeSeconds = gapNanos / 1_000_000_000L
        val remainderNanos = gapNanos % 1_000_000_000L
        return wholeSeconds * sampleRate.toLong() +
            remainderNanos * sampleRate.toLong() / 1_000_000_000L
    }

    /** Duration of [frames] PCM frames in nanoseconds at [sampleRate]. */
    fun chunkDurationNanos(frames: Int, sampleRate: Int): Long {
        if (frames <= 0 || sampleRate <= 0) return 0L
        return frames.toLong() * 1_000_000_000L / sampleRate
    }

    /**
     * Next expected chunk timestamp after writing a chunk captured at
     * [capturedAtNanos]. Late chunks re-anchor to their capture time plus
     * their own duration; on-time chunks extend the expected timeline.
     */
    fun nextExpected(expectedNextNanos: Long, capturedAtNanos: Long, frames: Int, sampleRate: Int): Long {
        val base = maxOf(expectedNextNanos, capturedAtNanos)
        return base + chunkDurationNanos(frames, sampleRate)
    }

    /** Offset in milliseconds of a chunk captured at [capturedAtNanos] since session start. */
    fun offsetMs(capturedAtNanos: Long, startElapsedRealtimeNanos: Long): Long {
        if (capturedAtNanos <= 0L) return 0L
        return ((capturedAtNanos - startElapsedRealtimeNanos).coerceAtLeast(0L) / 1_000_000L)
    }
}


/**
 * Atomic byte quota shared by all audio tracks of one capture-source family.
 * It bounds aggregate disk growth without allowing duplicate fallback capture
 * to consume the budget reserved for preferred WebRTC or local microphone data.
 */
internal class RecordingBudget(private val maxBytes: Long) {
    private val reservedBytes = java.util.concurrent.atomic.AtomicLong(0L)

    fun reserve(byteCount: Long): Boolean {
        if (byteCount < 0L) return false
        while (true) {
            val current = reservedBytes.get()
            if (byteCount > maxBytes - current) return false
            if (reservedBytes.compareAndSet(current, current + byteCount)) return true
        }
    }

    fun release(byteCount: Long) {
        if (byteCount <= 0L) return
        while (true) {
            val current = reservedBytes.get()
            val next = (current - byteCount).coerceAtLeast(0L)
            if (reservedBytes.compareAndSet(current, next)) return
        }
    }

    fun usedBytes(): Long = reservedBytes.get()
}


/** Escapes HTML raw-text delimiters while keeping the payload valid JSON. */
internal fun escapeJsonForHtmlScript(json: String): String = buildString(json.length) {
    for (char in json) {
        when (char) {
            '<' -> append("\\u003c")
            '>' -> append("\\u003e")
            '&' -> append("\\u0026")
            '\u2028' -> append("\\u2028")
            '\u2029' -> append("\\u2029")
            else -> append(char)
        }
    }
}


/** Maximum converted PCM accepted from one host audio callback. */
internal const val MAX_CAPTURE_CALLBACK_BYTES = 256L * 1024L
internal fun withinCaptureCallbackLimit(byteCount: Long): Boolean =
    byteCount in 1L..MAX_CAPTURE_CALLBACK_BYTES
