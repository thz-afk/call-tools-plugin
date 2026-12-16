package dev.valenced.calltools

import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.reflect.Method
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * Observes decoded remote WebRTC audio at AudioTrack.addSink()/AudioTrackSink.onData().
 * This is the preferred receive path because it runs after WebRTC decoding and before Android
 * playback mixing. AudioTrack.write remains a fallback for Discord builds that do not expose it.
 */
internal class WebRtcAudioObserver(
    private val classLoader: ClassLoader,
    private val controller: VoiceRecorderController,
    private val log: (String, Throwable?) -> Unit,
) {
    private val unhooks = ConcurrentHashMap.newKeySet<XC_MethodHook.Unhook>()
    private val hookedSinkMethods = ConcurrentHashMap.newKeySet<String>()
    @Volatile var addSinkHookCount: Int = 0
        private set
    @Volatile var sinkMethodHookCount: Int = 0
        private set
    @Volatile var discoveryError: String = ""
        private set
    @Volatile private var stopped: Boolean = false

    fun install(): List<XC_MethodHook.Unhook> {
        stopped = false
        val candidateLoaders = listOfNotNull(
            classLoader,
            Thread.currentThread().contextClassLoader,
            javaClass.classLoader,
        ).distinct()
        val audioTrackNames = listOf("org.webrtc.AudioTrack", "com.discord.rtc.AudioTrack")
        val audioTrackClass = candidateLoaders.asSequence().flatMap { loader ->
            audioTrackNames.asSequence().mapNotNull { name -> runCatching { loader.loadClass(name) }.getOrNull() }
        }.firstOrNull()
        if (audioTrackClass == null) {
            discoveryError = "Classe org.webrtc.AudioTrack não encontrada no classLoader do Discord."
            controller.setWebRtcHookStatus(0, 0, discoveryError)
            log(discoveryError, null)
            return emptyList()
        }

        val addSinkMethods = audioTrackClass.methods.filter { method ->
            method.name == "addSink" && method.parameterTypes.size == 1 &&
                (method.parameterTypes[0].isInterface || method.parameterTypes[0].simpleName.contains("AudioSink", ignoreCase = true))
        }.distinctBy(::signature)

        if (addSinkMethods.isEmpty()) {
            discoveryError = "AudioTrack foi encontrado, mas nenhum método addSink(interface) foi identificado."
            controller.setWebRtcHookStatus(0, 0, discoveryError)
            log(discoveryError, null)
            return emptyList()
        }

        for (method in addSinkMethods) {
            runCatching {
                val hook = XposedBridge.hookMethod(method, object : XC_MethodHook() {
                    override fun afterHookedMethod(param: MethodHookParam) {
                        val sink = param.args.firstOrNull() ?: return
                        hookSinkImplementation(sink.javaClass)
                    }
                })
                unhooks += hook
                addSinkHookCount++
            }.onFailure { error -> log("Falha ao observar ${signature(method)}", error) }
        }

        if (addSinkHookCount == 0 && discoveryError.isBlank()) {
            discoveryError = "A classe WebRTC AudioTrack existe, mas não foi possível instalar hook em addSink()."
        }
        controller.setWebRtcHookStatus(addSinkHookCount, sinkMethodHookCount, discoveryError)
        log("WebRTC AudioTrack.addSink: $addSinkHookCount hook(s) instalado(s).", null)
        return unhooks.toList()
    }

    /** Unhooks both the initial addSink interceptors and sink callbacks discovered later. */
    fun unhookAll() {
        stopped = true
        unhooks.toList().asReversed().forEach { hook ->
            runCatching { hook.unhook() }.onFailure { error -> log("Falha ao remover hook WebRTC", error) }
        }
        unhooks.clear()
        hookedSinkMethods.clear()
        addSinkHookCount = 0
        sinkMethodHookCount = 0
        controller.setWebRtcHookStatus(0, 0, "Observer WebRTC desativado.")
    }

    private fun hookSinkImplementation(sinkClass: Class<*>) {
        if (stopped) return
        val hierarchy = LinkedHashSet<Class<*>>()
        fun collectType(type: Class<*>?) {
            if (type == null || type == Any::class.java || !hierarchy.add(type)) return
            type.interfaces.forEach(::collectType)
            collectType(type.superclass)
        }
        collectType(sinkClass)
        val candidates = hierarchy.asSequence()
            .flatMap { it.declaredMethods.asSequence() }
            .filter(::isAudioDataMethod)
            .distinctBy(::signature)
            .toList()

        if (candidates.isEmpty()) {
            discoveryError = "Sink ${sinkClass.name} registrado em addSink, mas nenhum onData(ByteBuffer, int, int, int, int) foi encontrado na classe/interfaces."
            controller.setWebRtcHookStatus(addSinkHookCount, sinkMethodHookCount, discoveryError)
            log(discoveryError, null)
            return
        }

        for (method in candidates) {
            val key = signature(method)
            if (!hookedSinkMethods.add(key)) continue
            runCatching {
                method.isAccessible = true
                val hook = XposedBridge.hookMethod(method, object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        try {
                            val args = param.args
                            val data = args.getOrNull(0) as? ByteBuffer ?: return
                            val bits = (args.getOrNull(1) as? Number)?.toInt() ?: return
                            val sampleRate = (args.getOrNull(2) as? Number)?.toInt() ?: return
                            val channels = (args.getOrNull(3) as? Number)?.toInt() ?: return
                            val frames = (args.getOrNull(4) as? Number)?.toInt() ?: return
                            controller.captureWebRtcAudio(
                                System.identityHashCode(param.thisObject), data, bits, sampleRate, channels, frames,
                            )
                        } catch (error: Throwable) {
                            log("Erro ao copiar frame PCM do WebRTC", error)
                        }
                    }
                })
                unhooks += hook
                sinkMethodHookCount++
                controller.setWebRtcHookStatus(addSinkHookCount, sinkMethodHookCount, discoveryError)
                log("WebRTC PCM sink conectado: ${sinkClass.name}.${method.name}.", null)
            }.onFailure { error ->
                hookedSinkMethods.remove(key)
                discoveryError = "Falha ao hookar ${signature(method)}: ${error.message ?: error.javaClass.simpleName}"
                controller.setWebRtcHookStatus(addSinkHookCount, sinkMethodHookCount, discoveryError)
                log("Falha ao hookar WebRTC sink ${signature(method)}", error)
            }
        }
    }

    private fun isAudioDataMethod(method: Method): Boolean {
        if (method.name != "onData" || method.parameterTypes.size != 5) return false
        val params = method.parameterTypes
        return ByteBuffer::class.java.isAssignableFrom(params[0]) && params.drop(1).all { it == Int::class.javaPrimitiveType }
    }

    private fun signature(method: Method): String =
        "${method.declaringClass.name}.${method.name}(${method.parameterTypes.joinToString { it.name }})"
}
