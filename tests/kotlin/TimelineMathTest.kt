package dev.valenced.calltools.tests

import dev.valenced.calltools.TimelineMath
import dev.valenced.calltools.RecordingBudget
import dev.valenced.calltools.escapeJsonForHtmlScript
import dev.valenced.calltools.withinCaptureCallbackLimit
import dev.valenced.calltools.requireChildPath
import dev.valenced.calltools.BoundedOutputStream

private var failures = 0

private fun check(name: String, condition: Boolean, detail: String = "") {
    if (condition) {
        println("ok - $name")
    } else {
        failures++
        println("FAIL - $name $detail")
    }
}

fun main() {
    // 1 second of gap at 48 kHz is exactly 48000 frames; 250 ms is 12000.
    check("gap 1s @48k", TimelineMath.gapFrames(1_000_000_000L, 48000) == 48000L)
    check("gap 250ms @48k", TimelineMath.gapFrames(250_000_000L, 48000) == 12000L)
    check("gap zero/negative", TimelineMath.gapFrames(0L, 48000) == 0L && TimelineMath.gapFrames(-5L, 48000) == 0L)
    check("gap sub-frame floors", TimelineMath.gapFrames(1_000L, 48000) == 0L)
    check("gap 1s @44.1k", TimelineMath.gapFrames(1_000_000_000L, 44100) == 44100L)

    // 480 frames (10 ms) at 48 kHz.
    check("chunk duration 10ms", TimelineMath.chunkDurationNanos(480, 48000) == 10_000_000L)
    check("chunk duration empty", TimelineMath.chunkDurationNanos(0, 48000) == 0L)

    // On-time chunk extends expected timeline; late chunk re-anchors without
    // compressing (expected = captured + own duration, not captured+duration+gap again).
    val start = 1_000_000_000L
    val afterFirst = TimelineMath.nextExpected(start, start, 480, 48000)
    check("on-time extends", afterFirst == start + 10_000_000L)
    val lateCaptured = afterFirst + 50_000_000L
    val afterLate = TimelineMath.nextExpected(afterFirst, lateCaptured, 480, 48000)
    check("late re-anchors", afterLate == lateCaptured + 10_000_000L, "got $afterLate")
    val earlyCaptured = afterLate - 5_000_000L
    val afterEarly = TimelineMath.nextExpected(afterLate, earlyCaptured, 480, 48000)
    check("early keeps timeline", afterEarly == afterLate + 10_000_000L, "got $afterEarly")

    // Drift: ten 10 ms chunks captured exactly on schedule keep a 100 ms timeline.
    var expected = start
    var captured = start
    repeat(10) {
        expected = TimelineMath.nextExpected(expected, captured, 480, 48000)
        captured += 10_000_000L
    }
    check("no drift over 10 chunks", expected - start == 100_000_000L, "got ${expected - start}")

    check("offset basic", TimelineMath.offsetMs(start + 250_000_000L, start) == 250L)
    check("offset before start clamps", TimelineMath.offsetMs(start - 1L, start) == 0L)
    check("offset zero capture", TimelineMath.offsetMs(0L, start) == 0L)

    // A per-source-family quota is shared by all tracks and safe under concurrent reservations.
    val budget = RecordingBudget(100L)
    check("budget reserves within quota", budget.reserve(60L) && budget.usedBytes() == 60L)
    check("budget rejects over-quota reservation", !budget.reserve(41L) && budget.usedBytes() == 60L)
    budget.release(20L)
    check("budget releases failed queue reservation", budget.usedBytes() == 40L)
    check("budget accepts after release", budget.reserve(60L) && budget.usedBytes() == 100L)
    check("budget remains capped", !budget.reserve(1L) && budget.usedBytes() == 100L)
    budget.release(1000L)
    check("budget does not underflow", budget.usedBytes() == 0L)

    val concurrentBudget = RecordingBudget(10L)
    val concurrentSuccesses = java.util.concurrent.atomic.AtomicInteger(0)
    val workers = List(100) {
        Thread {
            if (concurrentBudget.reserve(1L)) concurrentSuccesses.incrementAndGet()
        }.apply { start() }
    }
    workers.forEach { it.join() }
    check("budget reservations remain atomic under concurrency", concurrentSuccesses.get() == 10 && concurrentBudget.usedBytes() == 10L)
    check("capture callback limit accepts bounded PCM", withinCaptureCallbackLimit(256L * 1024L))
    check("capture callback limit rejects empty, oversized and overflow values", !withinCaptureCallbackLimit(0L) && !withinCaptureCallbackLimit(256L * 1024L + 1L) && !withinCaptureCallbackLimit(Long.MAX_VALUE))

    val tempRoot = java.nio.file.Files.createTempDirectory("calltools-path-test").toFile()
    val inside = java.io.File(tempRoot, "recordings/session-1/audio.wav")
    val outside = java.io.File(tempRoot.parentFile, "${tempRoot.name}-sibling/audio.wav")
    check("canonical path guard accepts app-owned descendants", runCatching { requireChildPath(inside, tempRoot) }.isSuccess)
    check("canonical path guard rejects traversal and prefix siblings", runCatching { requireChildPath(java.io.File(tempRoot, "../${outside.parentFile.name}/audio.wav"), tempRoot) }.isFailure && runCatching { requireChildPath(outside, tempRoot) }.isFailure)
    outside.parentFile.mkdirs()
    val symlink = java.io.File(tempRoot, "link-out")
    val symlinkCheck = runCatching {
        java.nio.file.Files.createSymbolicLink(symlink.toPath(), outside.parentFile.toPath())
        runCatching { requireChildPath(java.io.File(symlink, "audio.wav"), tempRoot) }.isFailure
    }.getOrDefault(true)
    check("canonical path guard rejects symlink escapes when symlinks are supported", symlinkCheck)
    val internalTarget = java.io.File(tempRoot, "internal-target").apply { mkdirs() }
    val internalAlias = java.io.File(tempRoot, "internal-alias")
    val internalSymlinkCheck = runCatching {
        java.nio.file.Files.createSymbolicLink(internalAlias.toPath(), internalTarget.toPath())
        runCatching { requireChildPath(java.io.File(internalAlias, "audio.wav"), tempRoot) }.isFailure
    }.getOrDefault(true)
    check("canonical path guard rejects symlink aliases inside the same root", internalSymlinkCheck)
    tempRoot.deleteRecursively()
    outside.parentFile.deleteRecursively()

    // JSON embedded in a script raw-text element must not terminate that element.
    val hostileJson = "{\"name\":\"</script><script>alert(1)</script>&\"}\u2028\u2029"
    val escapedJson = escapeJsonForHtmlScript(hostileJson)
    check("HTML JSON escapes script terminators", !escapedJson.contains("</script>") && !escapedJson.contains('<') && !escapedJson.contains('>'))
    check("HTML JSON preserves JSON unicode escapes", escapedJson.contains("\\u003c/script\\u003e") && escapedJson.contains("\\u0026"))

    val boundedBytes = java.io.ByteArrayOutputStream()
    val bounded = BoundedOutputStream(boundedBytes, 4L)
    bounded.write(byteArrayOf(1, 2, 3), 0, 3)
    check("bounded output accepts data within quota", bounded.bytesWritten == 3L && boundedBytes.size() == 3)
    check("bounded output rejects data beyond quota without partial write", runCatching {
        bounded.write(byteArrayOf(4, 5), 0, 2)
    }.isFailure && bounded.bytesWritten == 3L && boundedBytes.size() == 3)

    if (failures > 0) {
        println("$failures failures")
        kotlin.system.exitProcess(1)
    }
    println("all timeline tests passed")
}
