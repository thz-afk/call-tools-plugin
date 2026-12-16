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
