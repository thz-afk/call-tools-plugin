package dev.valenced.calltools.tests

import dev.valenced.calltools.TimelineMath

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

    if (failures > 0) {
        println("$failures failures")
        kotlin.system.exitProcess(1)
    }
    println("all timeline tests passed")
}
