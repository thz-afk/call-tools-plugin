package dev.valenced.calltools

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaCodecList
import android.media.Image
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Creates a real H.264/AAC MP4 timeline from locally captured PCM files and speaking metadata.
 * This encoder never interprets participant names as HTML or code: names are drawn as Canvas text.
 */
internal object CallMp4Renderer {
    private const val WIDTH = 1280
    private const val HEIGHT = 720
    // 10 fps keeps speaker-state changes responsive while keeping long call exports feasible on phones.
    private const val FPS = 10
    private const val MIX_RATE = 48_000
    private const val AUDIO_CHANNELS = 2
    private const val AUDIO_BLOCK_FRAMES = 1024
    private const val MIME_VIDEO = "video/avc"
    private const val MIME_AUDIO = "audio/mp4a-latm"
    private const val TIMEOUT_US = 10_000L
    private const val MAX_PARTICIPANTS = 10_000
    private const val MAX_INTERVALS_PER_USER = 1_000
    private const val MAX_TOTAL_PRESENCE_INTERVALS = 100_000
    private const val MAX_SPEAKING_INTERVALS = 100_000
    private const val MAX_MP4_BYTES = 3L * 1024L * 1024L * 1024L
    // Before both codec formats are registered, encoded samples wait in memory.
    private const val MAX_PENDING_SAMPLE_BYTES = 16L * 1024L * 1024L
    private val DISCORD_ID = Regex("[1-9][0-9]{16,19}")

    data class AudioInput(val file: File, val offsetMs: Long, val label: String)

    private data class PresenceInterval(val startMs: Long, val endMs: Long?)
    private data class Person(
        val id: String,
        val name: String,
        val hasHiddenFormatting: Boolean,
        val presence: List<PresenceInterval>,
    )

    private data class SpeakInterval(val userId: String, val startMs: Long, val endMs: Long)
    private data class EncodedSample(val video: Boolean, val bytes: ByteArray, val ptsUs: Long, val flags: Int)

    fun render(output: File, inputs: List<AudioInput>, metadata: JSONObject): Map<String, Any> {
        val readers = inputs.mapNotNull { input ->
            runCatching { PcmWavReader(input) }.getOrNull()
        }.filter { it.frameCount > 0 }
        require(readers.isNotEmpty()) { "Não há faixa PCM válida com amostras para incluir no MP4." }

        val totalFrames = readers.maxOf { it.endFrameAtMixRate() }
        require(totalFrames > 0) { "A duração de áudio calculada é zero." }
        val totalDurationUs = totalFrames * 1_000_000L / MIX_RATE
        output.parentFile?.mkdirs()
        output.delete()

        val people = parsePeople(metadata.optJSONArray("participants"))
        val speaking = parseSpeaking(metadata.optJSONArray("speakingIntervals"))
            .groupBy { it.userId }
            .mapValues { (_, list) -> list.sortedBy { it.startMs } }
        val bitmap = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val videoCodec = createVideoEncoder()
        val audioCodec = createAudioEncoder()
        val muxer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

        var videoTrack = -1
        var audioTrack = -1
        var muxerStarted = false
        var muxerStopped = false
        var videoEos = false
        var audioEos = false
        var videoFormatSeen = false
        var audioFormatSeen = false
        val pending = ArrayList<EncodedSample>(8)
        var pendingSampleBytes = 0L
        var videoFrames = 0L
        var audioFrames = 0L

        fun writeSample(sample: EncodedSample) {
            val track = if (sample.video) videoTrack else audioTrack
            check(track >= 0) { "Track MP4 ainda não foi registrado." }
            val buffer = ByteBuffer.wrap(sample.bytes)
            val info = MediaCodec.BufferInfo().apply { set(0, sample.bytes.size, sample.ptsUs, sample.flags) }
            muxer.writeSampleData(track, buffer, info)
            check(output.length() <= MAX_MP4_BYTES) {
                "O MP4 ultrapassou o limite local de exportação de 3 GB."
            }
        }

        fun tryStartMuxer() {
            if (!muxerStarted && videoFormatSeen && audioFormatSeen) {
                muxer.start()
                muxerStarted = true
                pending.forEach(::writeSample)
                pending.clear()
                pendingSampleBytes = 0L
            }
        }

        fun drain(codec: MediaCodec, isVideo: Boolean, waitUs: Long = 0L) {
            val info = MediaCodec.BufferInfo()
            var wait = waitUs
            while (true) {
                val index = codec.dequeueOutputBuffer(info, wait)
                wait = 0L
                when {
                    index == MediaCodec.INFO_TRY_AGAIN_LATER -> return
                    index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        if (isVideo) {
                            check(!videoFormatSeen) { "Formato de vídeo mudou mais de uma vez." }
                            videoTrack = muxer.addTrack(codec.outputFormat)
                            videoFormatSeen = true
                        } else {
                            check(!audioFormatSeen) { "Formato de áudio mudou mais de uma vez." }
                            audioTrack = muxer.addTrack(codec.outputFormat)
                            audioFormatSeen = true
                        }
                        tryStartMuxer()
                    }
                    index == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED -> Unit
                    index >= 0 -> {
                        val outputBuffer = codec.getOutputBuffer(index)
                        try {
                            if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                                checkNotNull(outputBuffer) { "Encoder retornou buffer de saída nulo." }
                                val slice = outputBuffer.duplicate().apply {
                                    position(info.offset)
                                    limit(info.offset + info.size)
                                }
                                val copy = ByteArray(slice.remaining())
                                slice.get(copy)
                                val sample = EncodedSample(isVideo, copy, info.presentationTimeUs, info.flags)
                                if (muxerStarted) {
                                    writeSample(sample)
                                } else {
                                    check(pendingSampleBytes + copy.size.toLong() <= MAX_PENDING_SAMPLE_BYTES) {
                                        "A fila temporária de amostras MP4 excedeu 16 MiB."
                                    }
                                    pending.add(sample)
                                    pendingSampleBytes += copy.size.toLong()
                                }
                            }
                            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) {
                                if (isVideo) videoEos = true else audioEos = true
                            }
                        } finally {
                            codec.releaseOutputBuffer(index, false)
                        }
                    }
                }
            }
        }

        fun queueVideoFrame(frameIndex: Long) {
            var inputIndex = videoCodec.dequeueInputBuffer(TIMEOUT_US)
            if (inputIndex < 0) {
                drain(videoCodec, true)
                inputIndex = videoCodec.dequeueInputBuffer(TIMEOUT_US)
            }
            check(inputIndex >= 0) { "Encoder de vídeo não liberou buffer de entrada." }
            val ptsUs = frameIndex * 1_000_000L / FPS
            val timelineMs = ptsUs / 1_000L
            drawParticipantFrame(canvas, bitmap, people, speaking, timelineMs, frameIndex)
            val image = videoCodec.getInputImage(inputIndex)
                ?: error("Encoder não ofereceu Image YUV flexível para o frame de vídeo.")
            try {
                bitmapToYuv420(bitmap, image)
                val size = WIDTH * HEIGHT * 3 / 2
                videoCodec.queueInputBuffer(inputIndex, 0, size, ptsUs, 0)
            } catch (error: Throwable) {
                runCatching { videoCodec.queueInputBuffer(inputIndex, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM) }
                throw error
            } finally {
                runCatching { image.close() }
            }
            videoFrames++
        }

        fun queueAudioBlock(startFrame: Long, count: Int) {
            var inputIndex = audioCodec.dequeueInputBuffer(TIMEOUT_US)
            if (inputIndex < 0) {
                drain(audioCodec, false)
                inputIndex = audioCodec.dequeueInputBuffer(TIMEOUT_US)
            }
            check(inputIndex >= 0) { "Encoder AAC não liberou buffer de entrada." }
            val inputBuffer = audioCodec.getInputBuffer(inputIndex)
                ?: error("Encoder AAC não forneceu ByteBuffer de entrada.")
            inputBuffer.clear()
            val pcm = mixPcmBlock(readers, startFrame, count)
            check(pcm.size <= inputBuffer.remaining()) { "Bloco PCM excede o buffer AAC." }
            inputBuffer.put(pcm)
            val ptsUs = startFrame * 1_000_000L / MIX_RATE
            audioCodec.queueInputBuffer(inputIndex, 0, pcm.size, ptsUs, 0)
            audioFrames += count
        }

        try {
            videoCodec.start()
            audioCodec.start()
            val totalVideoFrames = ceil(totalDurationUs.toDouble() * FPS / 1_000_000.0).toLong().coerceAtLeast(1)
            while (videoFrames < totalVideoFrames || audioFrames < totalFrames) {
                val nextVideoUs = if (videoFrames < totalVideoFrames) videoFrames * 1_000_000L / FPS else Long.MAX_VALUE
                val nextAudioUs = if (audioFrames < totalFrames) audioFrames * 1_000_000L / MIX_RATE else Long.MAX_VALUE
                if (nextVideoUs <= nextAudioUs) {
                    queueVideoFrame(videoFrames)
                } else {
                    val count = min(AUDIO_BLOCK_FRAMES.toLong(), totalFrames - audioFrames).toInt()
                    queueAudioBlock(audioFrames, count)
                }
                drain(videoCodec, true)
                drain(audioCodec, false)
            }

            val videoInput = videoCodec.dequeueInputBuffer(TIMEOUT_US)
            check(videoInput >= 0) { "Encoder de vídeo não aceitou EOS." }
            videoCodec.queueInputBuffer(videoInput, 0, 0, totalDurationUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            val audioInput = audioCodec.dequeueInputBuffer(TIMEOUT_US)
            check(audioInput >= 0) { "Encoder AAC não aceitou EOS." }
            audioCodec.queueInputBuffer(audioInput, 0, 0, totalDurationUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)

            val deadline = System.currentTimeMillis() + 30_000
            while ((!videoEos || !audioEos) && System.currentTimeMillis() < deadline) {
                drain(videoCodec, true, TIMEOUT_US)
                drain(audioCodec, false, TIMEOUT_US)
            }
            check(videoEos && audioEos) { "Encoders não finalizaram o MP4 antes do timeout." }
            check(muxerStarted) { "MediaMuxer não recebeu os formatos de vídeo e áudio." }
            check(pending.isEmpty()) { "Há amostras pendentes sem muxar." }
            muxer.stop()
            muxerStopped = true
            check(output.exists() && output.length() in 1_025L..MAX_MP4_BYTES) {
                "O MP4 final ficou vazio, incompleto ou excedeu 3 GB."
            }
            return mapOf(
                "fileName" to output.name,
                "bytes" to output.length(),
                "width" to WIDTH,
                "height" to HEIGHT,
                "fps" to FPS,
                "durationMs" to (totalDurationUs / 1_000L),
                "videoFrames" to videoFrames,
                "audioFrames" to audioFrames,
                "audioTracksMixed" to readers.size,
                "format" to "H.264/AAC MP4",
            )
        } catch (error: Throwable) {
            output.delete()
            throw error
        } finally {
            readers.forEach { runCatching { it.close() } }
            runCatching { bitmap.recycle() }
            runCatching { videoCodec.stop() }
            runCatching { videoCodec.release() }
            runCatching { audioCodec.stop() }
            runCatching { audioCodec.release() }
            runCatching { if (muxerStarted && !muxerStopped) muxer.stop() }
            runCatching { muxer.release() }
        }
    }

    private fun createVideoEncoder(): MediaCodec {
        val format = MediaFormat.createVideoFormat(MIME_VIDEO, WIDTH, HEIGHT).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
            setInteger(MediaFormat.KEY_BIT_RATE, 1_600_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
        }
        val codecName = MediaCodecList(MediaCodecList.REGULAR_CODECS).findEncoderForFormat(format)
            ?: error("Este Android não oferece encoder H.264 compatível com YUV420 flexível.")
        return MediaCodec.createByCodecName(codecName).apply {
            configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        }
    }

    private fun createAudioEncoder(): MediaCodec {
        val format = MediaFormat.createAudioFormat(MIME_AUDIO, MIX_RATE, AUDIO_CHANNELS).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, AUDIO_BLOCK_FRAMES * AUDIO_CHANNELS * 2)
        }
        return MediaCodec.createEncoderByType(MIME_AUDIO).apply {
            configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        }
    }

    private fun parsePeople(array: JSONArray?): List<Person> {
        if (array == null || array.length() > MAX_PARTICIPANTS) return emptyList()
        val result = ArrayList<Person>(array.length())
        val seen = HashSet<String>()
        var totalIntervals = 0
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            val id = item.opt("userId") as? String ?: continue
            if (!DISCORD_ID.matches(id) || !seen.add(id)) continue
            val rawName = (item.opt("displayName") as? String)
                ?: (item.opt("username") as? String) ?: id
            if (rawName.length > 256) continue
            val name = safeDisplayName(rawName)
            val intervalsJson = item.optJSONArray("presenceIntervals")
            if (intervalsJson != null && intervalsJson.length() > MAX_INTERVALS_PER_USER) continue
            val presence = if (intervalsJson != null && intervalsJson.length() > 0) {
                buildList {
                    for (j in 0 until intervalsJson.length()) {
                        if (totalIntervals >= MAX_TOTAL_PRESENCE_INTERVALS) break
                        val interval = intervalsJson.optJSONObject(j) ?: continue
                        val start = exactLong(interval, "startMs") ?: continue
                        if (start < 0L) continue
                        val end = if (!interval.has("endMs") || interval.isNull("endMs")) null
                            else exactLong(interval, "endMs") ?: continue
                        if (end == null || end >= start) {
                            add(PresenceInterval(start, end))
                            totalIntervals++
                        }
                    }
                }
            } else {
                val start = if (item.has("joinedAtMs")) exactLong(item, "joinedAtMs") ?: continue else 0L
                val end = if (!item.has("leftAtMs") || item.isNull("leftAtMs")) null
                    else exactLong(item, "leftAtMs") ?: continue
                if (start < 0L || (end != null && end < start)) continue
                listOf(PresenceInterval(start, end))
            }
            if (presence.isEmpty()) continue
            result.add(Person(id, name, containsHiddenFormatting(rawName), presence))
        }
        return result
    }

    private fun parseSpeaking(array: JSONArray?): List<SpeakInterval> {
        if (array == null || array.length() > MAX_SPEAKING_INTERVALS) return emptyList()
        val result = ArrayList<SpeakInterval>(array.length())
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            val id = item.opt("userId") as? String ?: continue
            if (!DISCORD_ID.matches(id)) continue
            val start = exactLong(item, "startMs") ?: continue
            val end = exactLong(item, "endMs") ?: continue
            if (start >= 0L && end >= start) result.add(SpeakInterval(id, start, end))
        }
        return result
    }

    /** JSON numbers only: optLong()/optString() also coerce attacker-controlled strings. */
    private fun exactLong(objectValue: JSONObject, key: String): Long? {
        val raw = objectValue.opt(key) ?: return null
        if (raw !is Number) return null
        val doubleValue = raw.toDouble()
        if (!doubleValue.isFinite() || doubleValue < 0.0 || doubleValue > 9_007_199_254_740_991.0) return null
        return kotlin.math.round(doubleValue).toLong()
    }

    private fun containsHiddenFormatting(raw: String): Boolean = raw.any { char ->
        char.isISOControl() || char == '\u200b' || char == '\u200e' || char == '\u200f' ||
            char in '\u202a'..'\u202e' || char == '\u2060' || char in '\u2066'..'\u2069' || char == '\ufeff'
    }

    private fun safeDisplayName(raw: String): String {
        val filtered = raw.filterNot { char ->
            char.isISOControl() || char == '\u200b' || char == '\u200e' || char == '\u200f' ||
                char in '\u202a'..'\u202e' || char == '\u2060' || char in '\u2066'..'\u2069' || char == '\ufeff'
        }.trim()
        return filtered.take(64).ifBlank { "Participante" }
    }

    private fun isSpeakingAt(intervals: List<SpeakInterval>?, timeMs: Long): Boolean {
        if (intervals.isNullOrEmpty()) return false
        var low = 0
        var high = intervals.size
        while (low < high) {
            val middle = (low + high) ushr 1
            if (intervals[middle].startMs <= timeMs) low = middle + 1 else high = middle
        }
        return low > 0 && timeMs <= intervals[low - 1].endMs
    }

    private fun drawParticipantFrame(
        canvas: Canvas,
        bitmap: Bitmap,
        people: List<Person>,
        speaking: Map<String, List<SpeakInterval>>,
        timelineMs: Long,
        frameIndex: Long,
    ) {
        canvas.drawColor(Color.rgb(17, 19, 24))
        val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; textSize = 32f; typeface = android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD) }
        val subPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(168, 174, 185); textSize = 18f }
        val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(30, 34, 42) }
        val avatarPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        val outlinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 4f; color = Color.rgb(59, 165, 93) }
        val mutedPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(160, 166, 176); textSize = 13f }
        canvas.drawText("Gravação da chamada", 42f, 58f, titlePaint)
        canvas.drawCircle(1220f, 47f, 8f, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(237, 66, 69) })
        canvas.drawText(formatTime(timelineMs), 42f, 91f, subPaint)

        // All connected participants are included in every frame. The grid adapts to the count
        // instead of silently dropping everyone after the first twelve rows.
        val visible = people.filter { person -> person.presence.any { interval -> timelineMs >= interval.startMs && (interval.endMs == null || timelineMs <= interval.endMs) } }
        if (visible.isEmpty()) {
            canvas.drawText("Aguardando participantes…", 42f, 190f, subPaint)
            canvas.drawText("Call Tools · frame ${frameIndex + 1}", 1040f, 690f, mutedPaint)
            return
        }

        val maxColumns = 8
        val columns = ceil(kotlin.math.sqrt(visible.size * 16.0 / 9.0)).toInt().coerceIn(1, maxColumns)
        val rows = ceil(visible.size.toDouble() / columns).toInt().coerceAtLeast(1)
        val side = 42f
        val gapX = 12f
        val gapY = 10f
        val availableWidth = WIDTH - side * 2f
        val availableHeight = HEIGHT - 150f
        val cardW = min(230f, (availableWidth - gapX * (columns - 1)) / columns)
        val cardH = min(112f, (availableHeight - gapY * (rows - 1)) / rows).coerceAtLeast(20f)
        val gridWidth = columns * cardW + (columns - 1) * gapX
        val gridHeight = rows * cardH + (rows - 1) * gapY
        val startX = (WIDTH - gridWidth) / 2f
        val startY = 112f + (availableHeight - gridHeight) / 2f

        visible.forEachIndexed { index, person ->
            val col = index % columns
            val row = index / columns
            val x = startX + col * (cardW + gapX)
            val y = startY + row * (cardH + gapY)
            val bounds = RectF(x, y, x + cardW, y + cardH)
            canvas.drawRoundRect(bounds, 12f, 12f, cardPaint)
            val active = isSpeakingAt(speaking[person.id], timelineMs)
            val avatarRadius = min(27f, min(cardH * 0.29f, cardW * 0.14f)).coerceAtLeast(6f)
            val avatarX = x + avatarRadius + 10f
            val avatarY = y + cardH / 2f
            avatarPaint.color = stableColor(person.id)
            canvas.drawCircle(avatarX, avatarY, avatarRadius, avatarPaint)
            if (active) canvas.drawCircle(avatarX, avatarY, avatarRadius + 4f, outlinePaint)
            val initialsPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = (avatarRadius * 0.82f).coerceAtLeast(8f)
                typeface = android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD)
                textAlign = Paint.Align.CENTER
            }
            val initials = person.name.split(Regex("\\s+")).take(2).mapNotNull { it.firstOrNull()?.toString() }.joinToString("").uppercase().take(2).ifBlank { "?" }
            canvas.drawText(initials, avatarX, avatarY + initialsPaint.textSize * 0.34f, initialsPaint)

            val textLeft = avatarX + avatarRadius + 9f
            val textWidth = (x + cardW - textLeft - 8f).coerceAtLeast(8f)
            val namePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                textSize = min(18f, max(8f, cardH * 0.23f))
                typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
            }
            val displayName = person.name + if (person.hasHiddenFormatting) " ⚠" else ""
            val count = namePaint.breakText(displayName, true, textWidth, null)
            val label = if (count < displayName.length) displayName.take(max(1, count - 1)) + "…" else displayName
            val nameY = if (cardH >= 62f) avatarY - 2f else avatarY + namePaint.textSize * 0.35f
            canvas.drawText(label, textLeft, nameY, namePaint)
            if (cardH >= 62f) {
                val statePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = if (active) Color.rgb(87, 242, 135) else Color.rgb(160, 166, 176)
                    textSize = min(13f, max(8f, cardH * 0.15f))
                }
                canvas.drawText(if (active) "Falando" else "Conectado", textLeft, min(y + cardH - 12f, avatarY + 22f), statePaint)
            }
        }
        val footer = "${visible.size} participante(s) · Call Tools · frame ${frameIndex + 1}"
        canvas.drawText(footer, 42f, 700f, mutedPaint)
    }

    private fun stableColor(id: String): Int {
        val hue = (id.fold(0) { acc, char -> (acc * 31 + char.code) and 0x7fffffff } % 360).toFloat()
        val hsv = floatArrayOf(hue, 0.50f, 0.58f)
        return Color.HSVToColor(hsv)
    }

    private fun formatTime(ms: Long): String {
        val seconds = (ms / 1000L).coerceAtLeast(0L)
        return "%02d:%02d".format(seconds / 60L, seconds % 60L)
    }

    private fun bitmapToYuv420(bitmap: Bitmap, image: Image) {
        val planes = image.planes
        check(planes.size == 3) { "Encoder YUV deve fornecer três planos." }
        val pixels = IntArray(WIDTH * HEIGHT)
        bitmap.getPixels(pixels, 0, WIDTH, 0, 0, WIDTH, HEIGHT)
        val yPlane = planes[0]
        val uPlane = planes[1]
        val vPlane = planes[2]
        val yBuffer = yPlane.buffer
        val uBuffer = uPlane.buffer
        val vBuffer = vPlane.buffer
        for (row in 0 until HEIGHT) {
            for (col in 0 until WIDTH) {
                val color = pixels[row * WIDTH + col]
                val r = Color.red(color)
                val g = Color.green(color)
                val b = Color.blue(color)
                val y = ((66 * r + 129 * g + 25 * b + 128) shr 8) + 16
                val index = row * yPlane.rowStride + col * yPlane.pixelStride
                yBuffer.put(index, y.coerceIn(0, 255).toByte())
            }
        }
        for (row in 0 until HEIGHT step 2) {
            for (col in 0 until WIDTH step 2) {
                var u = 0
                var v = 0
                for (dy in 0..1) for (dx in 0..1) {
                    val color = pixels[(row + dy) * WIDTH + col + dx]
                    val r = Color.red(color)
                    val g = Color.green(color)
                    val b = Color.blue(color)
                    u += ((-38 * r - 74 * g + 112 * b + 128) shr 8) + 128
                    v += ((112 * r - 94 * g - 18 * b + 128) shr 8) + 128
                }
                val uIndex = (row / 2) * uPlane.rowStride + (col / 2) * uPlane.pixelStride
                val vIndex = (row / 2) * vPlane.rowStride + (col / 2) * vPlane.pixelStride
                uBuffer.put(uIndex, (u / 4).coerceIn(0, 255).toByte())
                vBuffer.put(vIndex, (v / 4).coerceIn(0, 255).toByte())
            }
        }
    }

    private fun mixPcmBlock(tracks: List<PcmWavReader>, startMixFrame: Long, frameCount: Int): ByteArray {
        val left = LongArray(frameCount)
        val right = LongArray(frameCount)
        val active = IntArray(frameCount)
        tracks.forEach { track ->
            val sourceRange = track.readSourceRange(startMixFrame, frameCount) ?: return@forEach
            for (i in 0 until frameCount) {
                val mixFrame = startMixFrame + i
                val sourcePosition = track.sourcePosition(mixFrame)
                if (sourcePosition < 0.0 || sourcePosition >= track.frameCount.toDouble()) continue
                val s0 = floor(sourcePosition).toLong()
                val s1 = min(track.frameCount - 1L, s0 + 1L)
                val fraction = (sourcePosition - s0).toFloat()
                val l0 = sourceRange.sample(s0, 0)
                val l1 = sourceRange.sample(s1, 0)
                val r0 = sourceRange.sample(s0, if (track.channels > 1) 1 else 0)
                val r1 = sourceRange.sample(s1, if (track.channels > 1) 1 else 0)
                left[i] += (l0 + (l1 - l0) * fraction).toLong()
                right[i] += (r0 + (r1 - r0) * fraction).toLong()
                active[i]++
            }
        }
        val output = ByteBuffer.allocate(frameCount * AUDIO_CHANNELS * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until frameCount) {
            val divisor = max(1.0, sqrt(active[i].toDouble()))
            val l = (left[i] / divisor).toLong().toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
            val r = (right[i] / divisor).toLong().toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
            output.putShort(l.toShort())
            output.putShort(r.toShort())
        }
        return output.array()
    }

    private data class SourceRange(val startFrame: Long, val channels: Int, val data: ByteArray) {
        fun sample(frame: Long, channel: Int): Int {
            val localFrame = (frame - startFrame).coerceAtLeast(0L)
            val index = ((localFrame * channels + channel.coerceIn(0, channels - 1)) * 2L).toInt()
            if (index < 0 || index + 1 >= data.size) return 0
            return ((data[index].toInt() and 0xff) or (data[index + 1].toInt() shl 8)).toShort().toInt()
        }
    }

    private class PcmWavReader(input: AudioInput) : AutoCloseable {
        private val file = RandomAccessFile(input.file, "r")
        val sampleRate: Int
        val channels: Int
        val frameCount: Long
        private val offsetMixFrames = input.offsetMs.coerceAtLeast(0L) * MIX_RATE / 1000L

        init {
            require(input.file.length() >= 44L) { "WAV incompleto: ${input.file.name}" }
            val header = ByteArray(44)
            file.readFully(header)
            val view = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
            val riff = String(header, 0, 4, Charsets.US_ASCII)
            val wave = String(header, 8, 4, Charsets.US_ASCII)
            val format = view.getShort(20).toInt() and 0xffff
            channels = view.getShort(22).toInt() and 0xffff
            sampleRate = view.getInt(24)
            val bits = view.getShort(34).toInt() and 0xffff
            val dataSize = view.getInt(40).toLong() and 0xffffffffL
            require(riff == "RIFF" && wave == "WAVE" && format == 1 && bits == 16) { "Formato WAV não suportado: ${input.file.name}" }
            require(channels in 1..8 && sampleRate in 8_000..192_000) { "Formato PCM inválido: ${input.file.name}" }
            frameCount = min(dataSize, input.file.length() - 44L) / (channels * 2L)
        }

        fun endFrameAtMixRate(): Long = offsetMixFrames + ceil(frameCount.toDouble() * MIX_RATE / sampleRate).toLong()
        fun sourcePosition(mixFrame: Long): Double = (mixFrame - offsetMixFrames).toDouble() * sampleRate / MIX_RATE

        fun readSourceRange(startMixFrame: Long, frameCount: Int): SourceRange? {
            val start = sourcePosition(startMixFrame)
            val end = sourcePosition(startMixFrame + frameCount - 1L)
            if (end < 0.0 || start >= this.frameCount.toDouble()) return null
            val minSource = floor(max(0.0, start)).toLong().coerceAtMost(this.frameCount - 1L)
            val maxSource = (ceil(end).toLong() + 1L).coerceAtMost(this.frameCount - 1L)
            val count = (maxSource - minSource + 1L).coerceAtLeast(1L)
            val byteCount = (count * channels * 2L).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            val data = ByteArray(byteCount)
            synchronized(file) {
                file.seek(44L + minSource * channels * 2L)
                file.readFully(data)
            }
            return SourceRange(minSource, channels, data)
        }

        override fun close() { file.close() }
    }
}
