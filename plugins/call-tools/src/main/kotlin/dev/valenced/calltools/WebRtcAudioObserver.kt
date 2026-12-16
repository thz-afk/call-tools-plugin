package dev.valenced.calltools

import app.valenced.xposed.api.DexFinder
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import org.luckypray.dexkit.wrap.DexClass

/**
 * Observes decoded remote WebRTC audio at AudioTrack.addSink()/AudioTrackSink.onData().
 * This is the preferred receive path because it runs after WebRTC decoding and before Android
 * playback mixing. AudioTrack.write remains a fallback for Discord builds that do not expose it.
 */
internal class WebRtcAudioObserver(
    private val classLoader: ClassLoader,
    private val dexFinder: DexFinder,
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
        val namedAudioTrackClass = candidateLoaders.asSequence().flatMap { loader ->
            audioTrackNames.asSequence().mapNotNull { name -> runCatching { loader.loadClass(name) }.getOrNull() }
        }.firstOrNull()
        // Discord may relocate WebRTC classes. DexKit finds the stable addSink method
        // signature even when the package/class name no longer matches upstream.
        val audioTrackClass = namedAudioTrackClass ?: discoverAudioTrackClass()
        val addSinkMethods = audioTrackClass?.methods?.filter(::isAddSinkMethod)
            ?.distinctBy(::signature).orEmpty()

        if (addSinkMethods.isEmpty()) {
            discoveryError = if (audioTrackClass == null) {
                "AudioTrack.addSink não foi encontrado por nome nem pelo DEX; tentando localizar onData diretamente."
            } else {
                "AudioTrack foi localizado, mas addSink(interface) não foi identificado; tentando localizar onData diretamente."
            }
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
            }.onFailure { error ->
                discoveryError = "Falha ao hookar ${signature(method)}: ${error.message ?: error.javaClass.simpleName}"
                log("Falha ao observar ${signature(method)}", error)
            }
        }

        // A plugin can be enabled after Discord has already called addSink(). In
        // that case the addSink hook will never see the existing sink; scan concrete
        // onData implementations in DEX and attach to those methods as a late-enable fallback.
        val directHooksBefore = sinkMethodHookCount
        discoverAndHookExistingSinkImplementations()
        if (sinkMethodHookCount == directHooksBefore && addSinkHookCount == 0 && discoveryError.isBlank()) {
            discoveryError = "Nenhum hook addSink/onData pôde ser instalado."
        }
        controller.setWebRtcHookStatus(addSinkHookCount, sinkMethodHookCount, discoveryError)
        log("WebRTC: addSink=$addSinkHookCount, onData=$sinkMethodHookCount hook(s).", null)
        return unhooks.toList()
    }

    private fun isAddSinkMethod(method: Method): Boolean =
        method.name == "addSink" && method.parameterTypes.size == 1 &&
            (method.parameterTypes[0].isInterface ||
                method.parameterTypes[0].simpleName.contains("AudioSink", ignoreCase = true))

    private fun discoverAudioTrackClass(): Class<*>? = runCatching {
        dexFinder.findClass {
            matcher {
                methods {
                    add {
                        name = "addSink"
                        paramTypes(null as String?)
                    }
                }
            }
        }
    }.getOrNull()?.takeIf { candidate -> candidate.methods.any(::isAddSinkMethod) }

    private fun discoverAndHookExistingSinkImplementations() {
        val candidates = runCatching {
            dexFinder.findValue(
                "call-tools.webrtc.onData.classes.v1",
                { classes -> classes.joinToString("\n") { it.descriptor } },
                { encoded ->
                    encoded.lineSequence().filter { it.isNotBlank() }.mapNotNull { descriptor ->
                        runCatching { DexClass(descriptor).getInstance(classLoader) }.getOrNull()
                    }.toList()
                },
            ) {
                findClass {
                    matcher {
                        methods {
                            add {
                                name = "onData"
                                returnType = "void"
                                paramTypes("java.nio.ByteBuffer", "int", "int", "int", "int")
                            }
                        }
                    }
                }
            }
        }.onFailure { error ->
            discoveryError = "Falha na busca DEX por onData(ByteBuffer, int, int, int, int): ${error.message ?: error.javaClass.simpleName}"
            log("Falha ao buscar implementações WebRTC no DEX", error)
        }.getOrNull().orEmpty()

        candidates.forEach(::hookSinkImplementation)
        if (candidates.isNotEmpty() && sinkMethodHookCount > 0 && addSinkHookCount == 0) {
            discoveryError = "addSink não foi localizado; ${sinkMethodHookCount} implementação(ões) onData foram conectadas diretamente pelo DEX."
        }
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
            .filter { !Modifier.isAbstract(it.modifiers) && !it.declaringClass.isInterface }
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
