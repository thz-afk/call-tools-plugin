import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import {
	callNativeMethod,
	callNativeMethodSync,
} from '@valenced/modules/native'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import {
	copyText,
	findUseIsSpeaking,
	getChannelRecord,
	getVoiceParticipants,
	safeStore,
	toast,
} from './discord'
import { formatDuration } from './pure/format'
import { PresenceTracker, speakingIntervalsArray } from './pure/timeline'
import {
	callHostMethod,
	cloneControlButtonWithX,
	hostProp,
	isDiscordSnowflake,
	isRecord,
	ownValue,
	safeDisplayText,
	snapshotHostControlButtons,
} from './pure/validation'
import {
	addDiagnosticError,
	diagnostics,
	getSettings,
	markHook,
	PLUGIN_ID,
	parseNativeStartResult,
	parseNativeStatus,
	recorderUi,
	recordSpeakingEvent,
	setRecorderUi,
	subscribeRecorderUi,
	updateDiagnostics,
} from './shared'
import type { ParticipantInfo } from './pure/timeline'
import type { NativeStatus, NativeStopResult } from './shared'

const RECORDER_SHEET_KEY = 'call-tools-recorder'
const REC_BUTTON_KEY = 'connected-rec'
const CLOCK = `${PLUGIN_ID}.recording.clock`
const START = `${PLUGIN_ID}.recording.start`
const STOP = `${PLUGIN_ID}.recording.stop`
const STATUS = `${PLUGIN_ID}.recording.status`

const styles = {
	container: { paddingHorizontal: 16, paddingBottom: 16 },
	title: {
		color: '#f2f3f5',
		fontSize: 17,
		fontWeight: '700' as const,
		marginTop: 8,
		marginBottom: 4,
	},
	subtitle: {
		color: '#b5bac1',
		fontSize: 13,
		lineHeight: 18,
		marginBottom: 8,
	},
	hint: {
		color: '#b5bac1',
		fontSize: 13,
		lineHeight: 19,
		paddingVertical: 6,
	},
	errorText: { color: '#f0a5a5', fontSize: 13, lineHeight: 19 },
	successText: { color: '#57f287', fontSize: 13, lineHeight: 19 },
	consentCard: {
		backgroundColor: '#292a20',
		borderWidth: 1,
		borderColor: '#6b5527',
		borderRadius: 12,
		padding: 12,
		marginVertical: 8,
	},
	consentTitle: {
		color: '#f7d88a',
		fontSize: 14,
		fontWeight: '800' as const,
		marginBottom: 5,
	},
	consentBody: { color: '#e4e0d5', fontSize: 12, lineHeight: 18 },
	consentFootnote: {
		color: '#b5bac1',
		fontSize: 11,
		lineHeight: 16,
		marginTop: 8,
	},
	buttons: { flexDirection: 'row' as const, gap: 10, paddingTop: 12 },
	button: {
		flex: 1,
		minHeight: 46,
		borderRadius: 10,
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
		paddingHorizontal: 10,
	},
	cancelButton: { backgroundColor: '#41444b' },
	primaryButton: { backgroundColor: '#248a55' },
	recordButton: { backgroundColor: '#da373c' },
	cancelText: {
		color: '#f2f3f5',
		fontSize: 13,
		fontWeight: '700' as const,
		textAlign: 'center' as const,
	},
	primaryText: {
		color: '#ffffff',
		fontSize: 13,
		fontWeight: '700' as const,
		textAlign: 'center' as const,
	},
	participantRow: {
		flexDirection: 'row' as const,
		alignItems: 'center' as const,
		paddingVertical: 5,
	},
	speakingDot: {
		width: 10,
		height: 10,
		borderRadius: 5,
		backgroundColor: '#23a559',
		marginRight: 10,
	},
	idleDot: {
		width: 10,
		height: 10,
		borderRadius: 5,
		backgroundColor: '#4e5058',
		marginRight: 10,
	},
	avatar: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: '#343943',
		marginRight: 10,
	},
	avatarFallback: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: '#5865f2',
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
		marginRight: 10,
	},
	avatarText: { color: '#ffffff', fontWeight: '700' as const, fontSize: 12 },
	name: { color: '#f2f3f5', fontSize: 14, fontWeight: '600' as const },
}

export function useRecorderUiTick(): number {
	const [tick, setTick] = useState(0)
	useEffect(() => subscribeRecorderUi(() => setTick(value => value + 1)), [])
	return tick
}

export function currentVoiceChannelId(): string | undefined {
	try {
		const id: unknown = callHostMethod(
			safeStore('SelectedChannelStore'),
			'getVoiceChannelId',
		)
		if (isDiscordSnowflake(id)) return id
	} catch (error) {
		addDiagnosticError('SelectedChannelStore', error)
	}
	return undefined
}

function perfNow(): number {
	return typeof globalThis.performance?.now === 'function'
		? globalThis.performance.now()
		: Date.now()
}

/** Milliseconds on the recording timeline (native monotonic clock calibrated to JS perf). */
export function timelineMs(): number {
	const session = recorderUi.session
	if (!session) return 0
	return Math.max(
		0,
		perfNow() +
			session.nativeOffsetMs -
			session.startedElapsedNanos / 1_000_000,
	)
}

function participantsNow(channelId: string): ParticipantInfo[] {
	const channel = getChannelRecord(channelId)
	if (!channel) return []
	return getVoiceParticipants(channel, getSettings().showAvatars).map(p => ({
		userId: p.id,
		// Keep bounded originals in metadata; the player derives a safe display
		// projection and flags invisible formatting. IDs remain the identity.
		username: p.username.slice(0, 256),
		displayName: p.name.slice(0, 256),
	}))
}

// ---------------------------------------------------------------------------
// Presence/speaking tracking (single poll started with the recording)
// ---------------------------------------------------------------------------

let tracker: PresenceTracker | null = null
let presenceTimer: ReturnType<typeof setInterval> | undefined
let captureProbeTimer: ReturnType<typeof setTimeout> | undefined
let recorderRuntimeActive = false
let recorderStartInFlight = false
let recorderStartCompletion: Promise<void> | undefined
let recorderStopInFlight = false
let recorderStopTask: Promise<NativeStopResult | null> | undefined

/** Lifecycle gate for non-React timers and new capture starts. */
export function activateRecorderRuntime() {
	recorderRuntimeActive = true
}

/** Stops module-level timers before the Valenced plugin is unloaded. */
export function shutdownRecorderRuntime() {
	recorderRuntimeActive = false
	stopPresencePoll()
	if (captureProbeTimer) clearTimeout(captureProbeTimer)
	captureProbeTimer = undefined
}

function startPresencePoll(channelId: string) {
	stopPresencePoll()
	if (!recorderRuntimeActive) return
	const timer = setInterval(() => {
		if (!recorderRuntimeActive) {
			stopPresencePoll()
			return
		}
		const session = recorderUi.session
		if (
			!session ||
			(recorderUi.state !== 'recording' &&
				recorderUi.state !== 'waiting_audio') ||
			!tracker
		)
			return
		try {
			const changed = tracker.syncPresent(
				participantsNow(channelId),
				timelineMs(),
			)
			if (changed) {
				setRecorderUi({
					session: { ...session, participants: tracker.list() },
				})
			}
		} catch (error) {
			addDiagnosticError('Presença na call', error)
		}
	}, 2000)
	presenceTimer = timer
}

function stopPresencePoll() {
	if (presenceTimer) clearInterval(presenceTimer)
	presenceTimer = undefined
}

type UseIsSpeakingFn = (options: { userId: string }) => boolean

function SpeakingProbe({
	userId,
	hookFn,
}: {
	userId: string
	hookFn: UseIsSpeakingFn
}) {
	const speaking = hookFn({ userId })
	useEffect(() => {
		if (typeof speaking === 'boolean')
			recordSpeakingEvent(userId, speaking, timelineMs())
	}, [userId, speaking])
	return null
}

function useSpeakingHookAvailable(): boolean {
	const [available, setAvailable] = useState(() =>
		Boolean(findUseIsSpeaking()),
	)
	useEffect(() => {
		if (available) return
		let attempts = 0
		const timer = setInterval(() => {
			attempts++
			if (findUseIsSpeaking()) {
				setAvailable(true)
				clearInterval(timer)
			} else if (attempts > 20) {
				clearInterval(timer)
				updateDiagnostics({
					hooks: { ...diagnostics.hooks, useIsSpeaking: 'not found' },
				})
			}
		}, 1000)
		return () => clearInterval(timer)
	}, [available])
	return available
}

// ---------------------------------------------------------------------------
// Native start/stop
// ---------------------------------------------------------------------------

function summarizeStatus(status: NativeStatus): string {
	const webrtcBytes = status.webRtcCapturedBytes ?? 0
	const trackInventory = status.trackInventory ?? []
	const writeCalls = Number(
		status.audioTrackWriteCalls ??
			trackInventory.reduce(
				(sum, track) => sum + Number(track.writeCalls ?? 0),
				0,
			),
	)
	const rejectedWrites = Number(
		status.audioTrackRejectedWrites ??
			trackInventory.reduce(
				(sum, track) => sum + Number(track.rejectedWrites ?? 0),
				0,
			),
	)
	const micSources = status.microphoneSources ?? []
	const micReads = Number(
		status.microphoneReadCalls ??
			micSources.reduce(
				(sum, source) => sum + Number(source.readCalls ?? 0),
				0,
			),
	)
	return [
		`webrtc onData hooks=${status.webRtcSinkMethodHooks ?? 0} addSink=${status.webRtcAddSinkHooks ?? 0} bytes=${webrtcBytes}`,
		`audiotrack hooks=${status.hookedMethods ?? 0} writes=${writeCalls} rejected=${rejectedWrites} bytes=${status.capturedBytes ?? 0}`,
		`micRead hooks=${status.microphoneReadHooks ?? 0} reads=${micReads} rejected=${status.microphoneRejectedReads ?? 0} bytes=${status.microphoneCapturedBytes ?? 0}`,
		status.fallbackCaptureMode
			? 'fallback=AudioTrack MEDIA/UNKNOWN (até chegar WebRTC)'
			: '',
		status.webRtcDiscoveryError
			? `webrtc: ${status.webRtcDiscoveryError}`
			: '',
	]
		.filter(Boolean)
		.join(' | ')
}

export async function startRecording(channelId: string): Promise<boolean> {
	if (!isDiscordSnowflake(channelId)) {
		toast('ID do canal inválido; a gravação não foi iniciada.', 'critical')
		return false
	}
	if (
		recorderStartInFlight ||
		recorderStopInFlight ||
		recorderUi.state === 'preparing' ||
		recorderUi.state === 'recording' ||
		recorderUi.state === 'waiting_audio' ||
		recorderUi.state === 'stopping'
	) {
		return false
	}
	if (!recorderRuntimeActive) {
		toast(
			'O plugin está sendo desativado; não é possível iniciar uma gravação.',
			'critical',
		)
		return false
	}
	const settings = getSettings()
	if (!settings.captureCallAudio && !settings.captureLocalMic) {
		setRecorderUi({
			state: 'error',
			detail: 'Captura de áudio desativada nas configurações do Call Tools.',
		})
		toast('Ative a captura de áudio nas configurações.', 'critical')
		return false
	}
	recorderStartInFlight = true
	let finishStart: () => void = () => {}
	const startCompletion = new Promise<void>(resolve => {
		finishStart = resolve
	})
	recorderStartCompletion = startCompletion
	setRecorderUi({
		state: 'preparing',
		detail: 'Preparando o capturador...',
		result: null,
	})
	try {
		// Calibrate JS performance.now() against the native monotonic clock.
		const before = perfNow()
		const clockValue: unknown = callNativeMethodSync(CLOCK, [])
		const clockNanos = clockValue
		const after = perfNow()
		if (
			typeof clockNanos !== 'number' ||
			!Number.isFinite(clockNanos) ||
			clockNanos <= 0
		) {
			throw new Error('O relógio monotônico nativo não respondeu.')
		}
		const nativeOffsetMs = clockNanos / 1_000_000 - (before + after) / 2
		const jsPerfAtStartMs = (before + after) / 2

		const startedRaw: unknown = await callNativeMethod(START, [
			settings.includeNonVoiceSounds,
			settings.captureCallAudio,
			settings.captureLocalMic,
		])
		const started = parseNativeStartResult(startedRaw)
		const remoteHooks =
			(started.hookedMethods ?? 0) + (started.webRtcSinkMethodHooks ?? 0)
		const localHooks = settings.captureLocalMic
			? (started.microphoneReadHooks ?? 0)
			: 0
		if (!started.started || remoteHooks + localHooks < 1) {
			throw new Error(
				'Nenhum callback de captura conectado (onData do WebRTC, AudioTrack.write ou AudioRecord.read). Verifique o diagnóstico.',
			)
		}

		tracker = new PresenceTracker()
		const infos = participantsNow(channelId)
		tracker.seed(infos)
		setRecorderUi({
			state: 'waiting_audio',
			detail: 'Captura conectada; aguardando o primeiro áudio e a confirmação de gravação no disco...',
			session: {
				sessionId: '',
				channelId,
				startedAtWallMs: Date.now(),
				startedElapsedNanos:
					started.startedElapsedRealtimeNanos ?? clockNanos,
				jsPerfAtStartMs,
				nativeOffsetMs,
				participants: tracker.list(),
				events: [],
			},
		})
		startPresencePoll(channelId)
		updateDiagnostics({
			kotlinState: 'ok (recording.start)',
			captureHook: summarizeStatus(started),
		})
		// Hooks being installed is not proof of a recording. Wait for PCM to reach
		// the independent journal and for its first checkpoint to be fsynced.
		if (captureProbeTimer) clearTimeout(captureProbeTimer)
		const probe = async () => {
			captureProbeTimer = undefined
			if (!recorderRuntimeActive) return
			if (
				(recorderUi.state !== 'waiting_audio' &&
					recorderUi.state !== 'recording') ||
				!recorderUi.session
			)
				return
			try {
				const statusRaw: unknown = await callNativeMethod(STATUS, [])
				const status = parseNativeStatus(statusRaw)
				if (!recorderRuntimeActive) return
				if (
					recorderUi.state !== 'waiting_audio' &&
					recorderUi.state !== 'recording'
				)
					return
				if (status.recording === false) {
					setRecorderUi({
						detail:
							status.recoveryFailures ||
							status.recoveryError ||
							'O gravador nativo encerrou a captura antes do checkpoint.',
					})
					void stopRecording()
					return
				}
				const total =
					(status.webRtcCapturedBytes ?? 0) +
					(status.capturedBytes ?? 0) +
					(status.microphoneCapturedBytes ?? 0)
				const checkpointed =
					(status.recoveryBytes ?? 0) > 0 &&
					(status.lastRecoveryCheckpointNanos ?? 0) > 0
				updateDiagnostics({
					recorderSamples: String(total),
					captureHook: summarizeStatus(status),
				})
				if (checkpointed) {
					markHook('recorder.firstBytes', 'persisted checkpoint')
					setRecorderUi({
						state: 'recording',
						detail: status.recoveryFailures
							? `Checkpoint salvo; falha de redundância: ${status.recoveryFailures}`
							: '',
					})
					toast(
						'Áudio recebido e primeiro checkpoint salvo.',
						'success',
					)
					return
				}
				markHook(
					'recorder.firstBytes',
					total > 0 ? 'received, not checkpointed' : 'no samples yet',
				)
				setRecorderUi({
					state: 'waiting_audio',
					detail:
						status.recoveryError || status.recoveryFailures
							? `Diário redundante ainda não confirmou o salvamento: ${status.recoveryError || status.recoveryFailures}`
							: total > 0
								? 'Amostras recebidas; aguardando checkpoint sincronizado no armazenamento.'
								: 'Hooks conectados, mas nenhum áudio recebido ainda. Fale na call e confirme se o Discord disponibiliza áudio para captura.',
				})
			} catch (error) {
				addDiagnosticError('Verificação de captura', error)
				setRecorderUi({
					state: 'waiting_audio',
					detail: 'Captura armada, mas o estado de persistência não pôde ser confirmado. Consulte o diagnóstico.',
				})
			}
			if (recorderRuntimeActive && recorderUi.state === 'waiting_audio') {
				captureProbeTimer = setTimeout(() => void probe(), 2500)
			}
		}
		captureProbeTimer = setTimeout(() => void probe(), 2500)
		toast(
			'Captura conectada; aguardando áudio e confirmação de salvamento.',
		)
		return true
	} catch (error) {
		stopPresencePoll()
		if (captureProbeTimer) clearTimeout(captureProbeTimer)
		captureProbeTimer = undefined
		tracker = null
		const entry = addDiagnosticError('Gravador (start)', error)
		updateDiagnostics({ kotlinState: `unavailable: ${entry}` })
		setRecorderUi({
			state: 'error',
			detail: 'Não foi possível iniciar o capturador nativo. Veja o diagnóstico.',
		})
		return false
	} finally {
		recorderStartInFlight = false
		finishStart()
		if (recorderStartCompletion === startCompletion) {
			recorderStartCompletion = undefined
		}
	}
}

function parseNativeStopResult(value: unknown): NativeStopResult {
	if (!isRecord(value)) {
		throw new Error(
			'Resposta nativa de finalização inválida; resultado não confiável.',
		)
	}
	const parsed: NativeStopResult = {}
	const booleanKeys = [
		'saved',
		'hasAudio',
		'hasVideo',
		'hasRemoteCallAudio',
		'hasLocalVoice',
	] as const
	for (const key of booleanKeys) {
		const field = ownValue(value, key)
		if (field !== undefined && typeof field !== 'boolean')
			throw new Error(`Campo nativo inválido: ${key}`)
		if (typeof field === 'boolean') parsed[key] = field
	}
	const numberKeys = [
		'capturedBytes',
		'primaryTrackCapturedBytes',
		'microphoneCapturedBytes',
		'droppedChunks',
		'incompatibleFormatChunks',
		'remoteTrackCount',
		'remoteCapturedBytes',
		'webRtcCapturedBytes',
		'webRtcTrackCount',
		'webRtcAddSinkHooks',
		'webRtcSinkMethodHooks',
		'videoBytes',
	] as const
	for (const key of numberKeys) {
		const field = ownValue(value, key)
		if (
			field !== undefined &&
			(typeof field !== 'number' ||
				!Number.isSafeInteger(field) ||
				field < 0)
		)
			throw new Error(`Campo nativo inválido: ${key}`)
		if (typeof field === 'number') parsed[key] = field
	}
	const stringKeys = [
		'fileName',
		'uri',
		'location',
		'webRtcDiscoveryError',
		'videoFileName',
		'videoUri',
		'videoError',
		'error',
	] as const
	for (const key of stringKeys) {
		const field = ownValue(value, key)
		if (
			field !== undefined &&
			field !== null &&
			(typeof field !== 'string' || field.length > 2048)
		)
			throw new Error(`Campo nativo inválido: ${key}`)
		if (typeof field === 'string') {
			if (
				(key === 'fileName' ||
					(key === 'videoFileName' && field !== '')) &&
				!/^[A-Za-z0-9_-]{1,96}\.(?:zip|mp4)$/.test(field)
			)
				throw new Error(`Nome de arquivo nativo inválido: ${key}`)
			if (
				(key === 'uri' || (key === 'videoUri' && field !== '')) &&
				!/^(?:content|file):\/\//.test(field)
			)
				throw new Error(`URI nativa inválida: ${key}`)
			parsed[key] =
				key === 'webRtcDiscoveryError' ||
				key === 'location' ||
				key === 'error'
					? safeDisplayText(field, 512)
					: field
		} else if (field === null && key === 'error') parsed.error = null
	}
	return parsed
}

async function performStopRecording(): Promise<NativeStopResult | null> {
	const session = recorderUi.session
	setRecorderUi({ state: 'stopping', detail: 'Finalizando WAV/MP4...' })
	stopPresencePoll()
	if (captureProbeTimer) clearTimeout(captureProbeTimer)
	captureProbeTimer = undefined
	try {
		const durationMs = Math.round(timelineMs())
		const participants = tracker?.list() ?? session?.participants ?? []
		const intervals = speakingIntervalsArray(
			session?.events ?? [],
			durationMs,
		)
		const participantEvents = participants.flatMap(p =>
			p.presenceIntervals.flatMap(interval => [
				{ userId: p.userId, event: 'join', atMs: interval.startMs },
				...(interval.endMs !== null
					? [
							{
								userId: p.userId,
								event: 'leave',
								atMs: interval.endMs,
							},
						]
					: []),
			]),
		)
		const metadata = {
			startedAt: session?.startedAtWallMs ?? Date.now(),
			clock: {
				source: 'Android SystemClock.elapsedRealtimeNanos',
				startedElapsedRealtimeMs:
					(session?.startedElapsedNanos ?? 0) / 1_000_000,
				jsToNativeOffsetMs: session?.nativeOffsetMs ?? 0,
			},
			participants,
			participantEvents,
			speakingIntervals: intervals,
			capture: {
				track: 'decoded_webrtc_sink_pre_mixer_preferred; audiotrack_write_fallback',
				captureCallAudio: getSettings().captureCallAudio,
				captureLocalMic: getSettings().captureLocalMic,
				includeNonVoiceAudio: getSettings().includeNonVoiceSounds,
			},
		}
		let metadataJson = JSON.stringify(metadata)
		if (metadataJson.length > 16 * 1024 * 1024) {
			// Never strand the native recorder merely because optional timeline
			// metadata grew too large; finalize audio with an explicit warning.
			metadataJson = JSON.stringify({
				startedAt: metadata.startedAt,
				clock: metadata.clock,
				participants: [],
				participantEvents: [],
				speakingIntervals: [],
				metadataWarning:
					'Metadados JS excederam 16 MiB; timeline omitida para finalizar a gravação.',
				capture: metadata.capture,
			})
		}
		const nativeResult: unknown = await callNativeMethod(STOP, [
			metadataJson,
		])
		const result = parseNativeStopResult(nativeResult)
		updateDiagnostics({
			recorderSamples: String(
				result.remoteCapturedBytes ?? result.capturedBytes ?? 0,
			),
			recorderFormat: `${result.remoteTrackCount ?? 0} faixa(s) remota(s)`,
			captureHook: `hasVideo=${result.hasVideo === true} remote=${result.hasRemoteCallAudio === true} bytes=${result.remoteCapturedBytes ?? 0}`,
			kotlinState: `ok (${result.fileName ?? 'export'})`,
		})
		tracker = null
		if (result.hasRemoteCallAudio) {
			setRecorderUi({ state: 'saved', detail: '', result })
			toast(
				'Gravação exportada para Downloads/Valenced Calls.',
				'success',
			)
		} else if (result.hasLocalVoice) {
			setRecorderUi({
				state: 'partial',
				detail: 'Voz local capturada, mas nenhuma faixa remota audível foi confirmada. Isto não é uma gravação completa da call.',
				result,
			})
			toast('Gravação parcial: voz remota não confirmada.', 'critical')
		} else {
			setRecorderUi({
				state: 'error',
				detail: 'Nenhum áudio audível foi capturado. Bytes sem sinal não contam como gravação de call.',
				result,
			})
			toast('Gravação encerrada sem áudio audível.', 'critical')
		}
		return result
	} catch (error) {
		addDiagnosticError('Gravador (stop)', error)
		setRecorderUi({
			state: 'error',
			detail: 'Falha ao finalizar a gravação.',
		})
		tracker = null
		return null
	}
}

/** Share one native stop/finalize operation between every UI surface and unload. */
export function stopRecording(): Promise<NativeStopResult | null> {
	if (recorderStopTask) return recorderStopTask
	if (
		recorderStartInFlight ||
		(recorderUi.state !== 'recording' &&
			recorderUi.state !== 'waiting_audio')
	) {
		return Promise.resolve(null)
	}
	recorderStopInFlight = true
	const task = Promise.resolve().then(performStopRecording)
	recorderStopTask = task.finally(() => {
		recorderStopInFlight = false
		recorderStopTask = undefined
	})
	return recorderStopTask
}

/** Finalize an active recording before Valenced tears down the native half. */
export async function finalizeRecorderOnPluginStop(): Promise<void> {
	// Close the lifecycle gate and stop timers immediately, even if an in-flight
	// native start or finalization takes time. Keep the tracker until the final
	// metadata snapshot has been passed to native finish().
	shutdownRecorderRuntime()
	// If disable races an in-flight native start, let it settle while the native
	// half is still available, then finalize the resulting session if necessary.
	if (recorderStartCompletion) await recorderStartCompletion
	if (
		recorderUi.state === 'recording' ||
		recorderUi.state === 'waiting_audio' ||
		recorderUi.state === 'stopping'
	) {
		await stopRecording()
	}
	tracker = null
}

export function openRecorderSheet(channelId: string) {
	ActionSheetActionCreators.openLazy(
		Promise.resolve({ default: RecorderSheet }),
		RECORDER_SHEET_KEY,
		{ channelId, sheetKey: RECORDER_SHEET_KEY },
	)
}

// ---------------------------------------------------------------------------
// REC button (inserted into Discord's real voice controls)
// ---------------------------------------------------------------------------

export interface ControlButtonDescriptor {
	type?: string
	key: string
	width?: number
	height?: number
	x?: number
	y?: number
	render?: (key: string, props: unknown) => unknown
	[extra: string]: unknown
}

/**
 * Inserts the REC descriptor right after the mic/PTT button and shifts the
 * following buttons. The array Discord hands out is memoized per render, so
 * shifted descriptors are cloned instead of mutated.
 */
export function insertRecButton(
	buttons: ControlButtonDescriptor[],
): ControlButtonDescriptor[] {
	const list = snapshotHostControlButtons(buttons, 63) as
		| ControlButtonDescriptor[]
		| null
	if (!list) return buttons
	if (list.some(b => hostProp(b, 'key') === REC_BUTTON_KEY)) return buttons
	if (
		!list.some(b => {
			const k = hostProp(b, 'key')
			return typeof k === 'string' && k.startsWith('connected-')
		})
	)
		return buttons

	const micIndex = list.findIndex(b =>
		['connected-mic', 'connected-ptt', 'connected-video'].includes(
			String(hostProp(b, 'key') ?? ''),
		),
	)
	const anchorIndex = Math.max(micIndex, 0)
	const anchor = list[anchorIndex]
	const anchorWidth = hostProp(anchor, 'width')
	const anchorHeight = hostProp(anchor, 'height')
	const anchorX = hostProp(anchor, 'x')
	const anchorY = hostProp(anchor, 'y')
	const width =
		typeof anchorWidth === 'number' && anchorWidth > 0 ? anchorWidth : 48
	const height =
		typeof anchorHeight === 'number' && anchorHeight > 0
			? anchorHeight
			: width

	let gap = 8
	const byX = [...list].sort(
		(a, b) => Number(hostProp(a, 'x') ?? 0) - Number(hostProp(b, 'x') ?? 0),
	)
	for (let i = 0; i + 1 < byX.length; i++) {
		const current = byX[i]
		const next = byX[i + 1]
		const cw = hostProp(current, 'width')
		const cx = hostProp(current, 'x')
		const nx = hostProp(next, 'x')
		if (
			typeof cw === 'number' &&
			cw > 0 &&
			typeof nx === 'number' &&
			typeof cx === 'number'
		) {
			const value = nx - (cx + cw)
			if (value > 0 && value < 64) {
				gap = value
				break
			}
		}
	}

	const baseX = typeof anchorX === 'number' ? anchorX : 0
	const baseY = typeof anchorY === 'number' ? anchorY : 0
	const descriptor: ControlButtonDescriptor = {
		type: 'icon-normal',
		key: REC_BUTTON_KEY,
		width,
		height,
		x: baseX + width + gap,
		y: baseY,
		render: (key: string) => (
			<RecButton key={key} descriptor={descriptor} />
		),
	}
	const shifted = list.map((button, index) => {
		if (index <= anchorIndex) return button
		const bx = hostProp(button, 'x')
		return cloneControlButtonWithX(
			button,
			(typeof bx === 'number' ? bx : 0) + width + gap,
		)
	})
	shifted.splice(anchorIndex + 1, 0, descriptor)
	return shifted
}

export function RecButton({
	descriptor,
}: {
	descriptor: ControlButtonDescriptor
}) {
	useRecorderUiTick()
	const canProbe = useSpeakingHookAvailable()
	const [nowMs, setNowMs] = useState(Date.now())
	const waitingForAudio = recorderUi.state === 'waiting_audio'
	const recording =
		recorderUi.state === 'recording' || recorderUi.state === 'stopping'
	const sessionActive = recording || waitingForAudio
	const busy =
		recorderUi.state === 'preparing' || recorderUi.state === 'stopping'

	useEffect(() => {
		if (!recording) return
		const timer = setInterval(() => setNowMs(Date.now()), 500)
		return () => clearInterval(timer)
	}, [recording])

	const onPress = async () => {
		if (busy) return
		if (sessionActive) {
			await stopRecording()
			return
		}
		const channelId = currentVoiceChannelId()
		if (!channelId) {
			toast('Entre em uma call para gravar.', 'critical')
			return
		}
		if (getSettings().confirmBeforeRecord) {
			openRecorderSheet(channelId)
			return
		}
		await startRecording(channelId)
	}

	const width =
		descriptor.width && descriptor.width > 0 ? descriptor.width : 48
	const height =
		descriptor.height && descriptor.height > 0 ? descriptor.height : 48
	const elapsed = recording ? timelineMs() : 0
	void nowMs

	return (
		<>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={
					waitingForAudio
						? 'Cancelar captura aguardando áudio'
						: recording
							? 'Parar gravação'
							: 'Gravar chamada'
				}
				onPress={onPress}
				style={{
					position: 'absolute',
					left: descriptor.x ?? 0,
					top: descriptor.y ?? 0,
					width,
					height,
					alignItems: 'center',
					justifyContent: 'center',
				}}
			>
				{waitingForAudio ? (
					<>
						<View
							style={{
								width: 14,
								height: 14,
								borderRadius: 7,
								backgroundColor: '#d97706',
							}}
						/>
						<Text
							style={{
								color: '#f2f3f5',
								fontSize: 9,
								fontWeight: '700' as const,
							}}
						>
							WAIT
						</Text>
					</>
				) : recording ? (
					<>
						<View
							style={{
								width: 16,
								height: 16,
								borderRadius: 3,
								backgroundColor: '#da373c',
							}}
						/>
						<Text
							style={{
								color: '#f2f3f5',
								fontSize: 9,
								fontWeight: '700' as const,
							}}
						>
							{formatDuration(elapsed)}
						</Text>
					</>
				) : (
					<>
						<View
							style={{
								width: 14,
								height: 14,
								borderRadius: 7,
								backgroundColor: '#da373c',
							}}
						/>
						<Text
							style={{
								color: '#f2f3f5',
								fontSize: 10,
								fontWeight: '800' as const,
							}}
						>
							REC
						</Text>
					</>
				)}
			</Pressable>
			{canProbe && recording && recorderUi.session
				? recorderUi.session.participants.map(person => {
						const hookFn = findUseIsSpeaking()
						return hookFn ? (
							<SpeakingProbe
								key={person.userId}
								userId={person.userId}
								hookFn={hookFn}
							/>
						) : null
					})
				: null}
		</>
	)
}

// ---------------------------------------------------------------------------
// Recorder section embedded in the classic move BottomSheet
// ---------------------------------------------------------------------------

/**
 * REC/STOP block for the move window. Uses the same native session as the
 * call-bar button, so both surfaces stay in sync. All hooks run
 * unconditionally at the top level of this component.
 */
export function SheetRecorderSection({ channelId }: { channelId: string }) {
	useRecorderUiTick()
	const canProbe = useSpeakingHookAvailable()
	const [nowMs, setNowMs] = useState(Date.now())
	const state = recorderUi.state
	const waitingForAudio = state === 'waiting_audio'
	const recording = state === 'recording' || state === 'stopping'
	const sessionActive = recording || waitingForAudio
	const busy = state === 'preparing' || state === 'stopping'
	const result = recorderUi.result

	useEffect(() => {
		if (!recording) return
		const timer = setInterval(() => setNowMs(Date.now()), 500)
		return () => clearInterval(timer)
	}, [recording])

	const onPress = async () => {
		if (busy) return
		if (sessionActive) {
			await stopRecording()
			return
		}
		const target = channelId || currentVoiceChannelId()
		if (!target) {
			toast('Entre em uma call de servidor para gravar.', 'critical')
			return
		}
		if (getSettings().confirmBeforeRecord) {
			openRecorderSheet(target)
			return
		}
		await startRecording(target)
	}

	const statusText =
		state === 'waiting_audio'
			? 'Aguardando áudio/checkpoint...'
			: state === 'recording'
				? `Gravando ${formatDuration(timelineMs())}`
				: state === 'preparing'
					? 'Preparando...'
					: state === 'stopping'
						? 'Finalizando...'
						: state === 'saved'
							? `Salva: ${result?.fileName ?? ''}`
							: state === 'partial'
								? 'Parcial: voz remota não confirmada (ver destino abaixo)'
								: state === 'error'
									? 'Erro — veja o diagnóstico'
									: 'Gravação parada'

	return (
		<View
			style={{
				marginTop: 8,
				padding: 8,
				borderRadius: 12,
				backgroundColor: '#20242c',
			}}
		>
			<Text
				style={{
					color: '#f2f3f5',
					fontSize: 15,
					fontWeight: '700' as const,
				}}
			>
				Gravar esta call
			</Text>
			<Text
				style={{
					color: '#b5bac1',
					fontSize: 11,
					lineHeight: 14,
					marginTop: 2,
				}}
			>
				REC/STOP sem sair daqui (sincronizado com a barra). Ao parar, o
				plugin exporta o áudio e os metadados da sessão para
				Downloads/Valenced Calls.
			</Text>
			<View
				style={{
					flexDirection: 'row',
					alignItems: 'center',
					marginTop: 8,
				}}
			>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={
						waitingForAudio
							? 'Cancelar captura aguardando áudio'
							: recording
								? 'Parar gravação'
								: 'Iniciar gravação'
					}
					disabled={busy}
					onPress={() => void onPress()}
					style={{
						minWidth: 92,
						minHeight: 40,
						borderRadius: 10,
						alignItems: 'center',
						justifyContent: 'center',
						paddingHorizontal: 12,
						backgroundColor: waitingForAudio
							? '#9a6700'
							: recording
								? '#b4232f'
								: '#da373c',
						opacity: busy ? 0.6 : 1,
					}}
				>
					<Text
						style={{
							color: '#ffffff',
							fontSize: 12,
							fontWeight: '800' as const,
						}}
					>
						{waitingForAudio
							? '◷ AGUARDE'
							: recording
								? '■ STOP'
								: '● REC'}
					</Text>
				</Pressable>
				<Text
					style={{ color: '#b5bac1', fontSize: 12, marginLeft: 10 }}
				>
					{statusText}
					{recording ? ` · ${formatDuration(timelineMs())}` : ''}
				</Text>
			</View>
			{state === 'saved' || state === 'partial' ? (
				<Text style={{ color: '#b5bac1', fontSize: 11, marginTop: 8 }}>
					{result?.hasVideo
						? `MP4: ${result.videoFileName ?? ''}`
						: result?.videoError
							? `MP4 não gerado: ${result.videoError}`
							: ''}
					{result?.location ?? result?.uri ?? ''}
				</Text>
			) : null}
			{canProbe && recording && recorderUi.session
				? recorderUi.session.participants.map(person => {
						const hookFn = findUseIsSpeaking()
						return hookFn ? (
							<SpeakingProbe
								key={person.userId}
								userId={person.userId}
								hookFn={hookFn}
							/>
						) : null
					})
				: null}
			{void nowMs}
		</View>
	)
}

// ---------------------------------------------------------------------------
// Recorder sheet
// ---------------------------------------------------------------------------

export interface RecorderSheetProps {
	channelId: string
	sheetKey: string
}

export function RecorderSheet({ channelId, sheetKey }: RecorderSheetProps) {
	useRecorderUiTick()
	const settings = getSettings()
	const [preview, setPreview] = useState<ParticipantInfo[]>([])
	const [nativeLine, setNativeLine] = useState('')
	const [speakingNow, setSpeakingNow] = useState<Record<string, boolean>>({})

	const state = recorderUi.state
	const session = recorderUi.session
	const result = recorderUi.result

	useEffect(() => {
		if (state !== 'idle') return
		try {
			setPreview(participantsNow(channelId))
		} catch (error) {
			addDiagnosticError('Prévia de participantes', error)
		}
	}, [channelId, state])

	useEffect(() => {
		if ((state !== 'recording' && state !== 'waiting_audio') || !session)
			return
		const tick = () => {
			const next: Record<string, boolean> = {}
			for (const event of [...session.events].reverse()) {
				if (!(event.userId in next)) next[event.userId] = event.speaking
			}
			setSpeakingNow(next)
		}
		tick()
		const timer = setInterval(tick, 400)
		return () => clearInterval(timer)
	}, [state, session])

	// Native counters line while recording (real bytes/hooks, no decoration).
	useEffect(() => {
		if (state !== 'recording' && state !== 'waiting_audio') return
		let cancelled = false
		let pollErrorReported = false
		const poll = async () => {
			try {
				const statusRaw: unknown = await callNativeMethod(STATUS, [])
				const status = parseNativeStatus(statusRaw)
				if (cancelled) return
				const checkpointed =
					(status.recoveryBytes ?? 0) > 0 &&
					(status.lastRecoveryCheckpointNanos ?? 0) > 0
				setNativeLine(
					`remoto ${status.webRtcCapturedBytes ?? 0} B · saída ${status.capturedBytes ?? 0} B · mic ${status.microphoneCapturedBytes ?? 0} B · diário ${status.recoveryBytes ?? 0} B/${status.recoverySegments ?? 0} segmentos · checkpoint ${checkpointed ? 'OK' : 'pendente'} · descartados ${status.droppedChunks ?? 0} · livre ${Math.round((status.availableStorageBytes ?? 0) / (1024 * 1024))} MiB${status.recoveryFailures ? ` · falha diário: ${status.recoveryFailures}` : ''}`,
				)
				if (state === 'waiting_audio' && checkpointed) {
					markHook('recorder.firstBytes', 'persisted checkpoint')
					setRecorderUi({
						state: 'recording',
						detail: status.recoveryFailures
							? `Redundância parcial: ${status.recoveryFailures}`
							: '',
					})
				} else if (
					status.recording === false &&
					(state === 'recording' || state === 'waiting_audio')
				) {
					setRecorderUi({
						detail:
							status.recoveryFailures ||
							status.recoveryError ||
							'O gravador nativo parou de capturar; finalizando os dados já recebidos.',
					})
					void stopRecording()
				}
				updateDiagnostics({ captureHook: summarizeStatus(status) })
				pollErrorReported = false
			} catch (error) {
				if (!pollErrorReported) {
					addDiagnosticError('Status periódico do gravador', error)
					pollErrorReported = true
				}
			}
		}
		void poll()
		const timer = setInterval(() => void poll(), 3000)
		return () => {
			cancelled = true
			clearInterval(timer)
		}
	}, [state])

	const close = () => ActionSheetActionCreators.hideActionSheet(sheetKey)
	const participants = session?.participants ?? preview

	const title =
		state === 'waiting_audio'
			? 'Aguardando primeiro áudio'
			: state === 'recording'
				? `Gravando ${formatDuration(timelineMs())}`
				: state === 'saved'
					? 'Gravação exportada'
					: state === 'partial'
						? 'Gravação parcial'
						: state === 'error'
							? 'Gravação com problema'
							: 'Gravar chamada'

	const copyLocation = async () => {
		const text = result?.location ?? result?.uri ?? ''
		if (!text) return
		try {
			await copyText(text)
			toast('Localização copiada.', 'success')
		} catch (error) {
			addDiagnosticError('Copiar localização', error)
		}
	}

	return (
		<Design.ActionSheet>
			<View style={styles.container}>
				<Text style={styles.title}>{title}</Text>
				{state === 'recording' || state === 'waiting_audio' ? (
					<Text style={styles.subtitle}>
						Áudio remoto (WebRTC decodificado quando disponível;
						saída como fallback) e microfone observado do Discord.
						{nativeLine ? `\n${nativeLine}` : ''}
						{recorderUi.detail ? `\n${recorderUi.detail}` : ''}
					</Text>
				) : null}
				{state === 'preparing' ? (
					<Text style={styles.hint}>Preparando o capturador...</Text>
				) : null}
				{state === 'stopping' ? (
					<Text style={styles.hint}>Finalizando WAV/MP4...</Text>
				) : null}
				{state === 'error' || state === 'partial' ? (
					<Text
						style={
							state === 'partial' ? styles.hint : styles.errorText
						}
					>
						{recorderUi.detail}
					</Text>
				) : null}
				{state === 'idle' ? (
					<View style={styles.consentCard}>
						<Text style={styles.consentTitle}>
							Antes de iniciar a gravação
						</Text>
						<Text style={styles.consentBody}>
							Avise todas as pessoas na call e obtenha o
							consentimento delas antes de continuar. O plugin não
							coleta nem presume esse consentimento.
						</Text>
						<Text style={styles.consentFootnote}>
							A captura usa fontes de áudio que o Discord
							disponibiliza ao processo: áudio remoto WebRTC
							quando disponível, saída de áudio como fallback e
							observação do microfone já aberto pelo Discord. O
							fallback pode incluir mídia e soundboard.
						</Text>
						<Text style={styles.consentFootnote}>
							Ao parar, o ZIP com áudio, participantes e linha do
							tempo será exportado para Downloads/Valenced Calls.
							O MP4 só é criado quando há áudio remoto e
							codificação compatível.
						</Text>
					</View>
				) : null}

				{settings.showSpeakingActivity && participants.length ? (
					<ScrollView style={{ maxHeight: 220 }}>
						{participants.map(person => {
							const speaking = speakingNow[person.userId] === true
							return (
								<View
									key={person.userId}
									style={styles.participantRow}
								>
									<View
										style={
											speaking
												? styles.speakingDot
												: styles.idleDot
										}
									/>
									<View style={styles.avatarFallback}>
										<Text style={styles.avatarText}>
											{person.displayName
												.slice(0, 1)
												.toUpperCase()}
										</Text>
									</View>
									<Text style={styles.name}>
										{person.displayName}
									</Text>
								</View>
							)
						})}
					</ScrollView>
				) : null}

				{result && (state === 'saved' || state === 'partial') ? (
					<Text style={styles.hint}>
						{result.fileName ?? ''}
						{result.hasVideo
							? `\nMP4: ${result.videoFileName ?? ''} (${result.videoBytes ?? 0} bytes)`
							: result.videoError
								? `\nMP4 não gerado: ${result.videoError}`
								: ''}
						{`\nRemoto: ${result.remoteCapturedBytes ?? 0} bytes · local: ${result.microphoneCapturedBytes ?? 0} bytes · descartados: ${result.droppedChunks ?? 0}`}
						{`\n${result.location ?? result.uri ?? ''}`}
					</Text>
				) : null}

				<View style={styles.buttons}>
					{state === 'idle' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Cancelar</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.recordButton]}
								onPress={() => void startRecording(channelId)}
							>
								<Text style={styles.primaryText}>
									● Iniciar gravação
								</Text>
							</Pressable>
						</>
					) : null}
					{state === 'recording' || state === 'waiting_audio' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Ocultar</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.recordButton]}
								onPress={() => void stopRecording()}
							>
								<Text style={styles.primaryText}>■ STOP</Text>
							</Pressable>
						</>
					) : null}
					{state === 'saved' || state === 'partial' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={copyLocation}
							>
								<Text style={styles.cancelText}>
									Copiar localização
								</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.primaryButton]}
								onPress={close}
							>
								<Text style={styles.primaryText}>Fechar</Text>
							</Pressable>
						</>
					) : null}
					{state === 'error' ? (
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={close}
						>
							<Text style={styles.cancelText}>Fechar</Text>
						</Pressable>
					) : null}
					{state === 'preparing' || state === 'stopping' ? (
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={close}
						>
							<Text style={styles.cancelText}>Ocultar</Text>
						</Pressable>
					) : null}
				</View>
			</View>
		</Design.ActionSheet>
	)
}
