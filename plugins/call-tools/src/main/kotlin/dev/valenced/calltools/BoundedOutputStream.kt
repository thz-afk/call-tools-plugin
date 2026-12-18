package dev.valenced.calltools

import java.io.FilterOutputStream
import java.io.IOException
import java.io.OutputStream

/**
 * Enforces an output byte budget while bytes are being written, rather than
 * checking the completed file after disk space has already been consumed.
 */
internal class BoundedOutputStream(
    output: OutputStream,
    private val maxBytes: Long,
) : FilterOutputStream(output) {
    var bytesWritten: Long = 0L
        private set

    init {
        require(maxBytes >= 0L) { "Output byte limit must be non-negative." }
    }

    override fun write(value: Int) {
        ensureCapacity(1L)
        out.write(value)
        bytesWritten++
    }

    override fun write(buffer: ByteArray, offset: Int, length: Int) {
        if (offset < 0 || length < 0 || length > buffer.size - offset) {
            throw IndexOutOfBoundsException("Invalid output buffer range.")
        }
        ensureCapacity(length.toLong())
        out.write(buffer, offset, length)
        bytesWritten += length.toLong()
    }

    private fun ensureCapacity(additionalBytes: Long) {
        if (additionalBytes > maxBytes - bytesWritten) {
            throw IOException("Export exceeded its configured output size limit.")
        }
    }
}
