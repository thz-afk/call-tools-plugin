import {
	copyBoundedArray,
	hasOwn,
	hostProp,
	isDiscordSnowflake,
	isRecord,
	isSoundboardSoundId,
	ownValue,
	safeDisplayText,
} from './pure/validation.ts'
import type { DiagnosticsSnapshot } from './pure/format'
import type { ParticipantRecord, SpeakingEventInput } from './pure/timeline'

export const PLUGIN_ID = 'dev.valenced.call-tools'

export interface Settings {
	/** Capture remote call audio (WebRTC decoded sinks preferred, AudioTrack fallback). */
	captureCallAudio: boolean
	/** Observe the microphone input Discord already opened (no second AudioRecord). */
	captureLocalMic: boolean
	/** Include non-voice playback sounds in the AudioTrack fallback capture. */
	includeNonVoiceSounds: boolean
	/**
	 * Per-participant tracks. Sinks stay separate by observed identity, but a
	 * sink identity is not a Discord user id, so user-level separation stays
	 * unsupported; the setting records intent only.
	 */
	separateParticipants: boolean
	showAvatars: boolean
	showSpeakingActivity: boolean
	confirmBeforeRecord: boolean
	/** Retained only for separate-track mode; unused with sink/AudioTrack capture. */
	excludedParticipantIds: string[]
	// Ticket notifications
	ticketNotificationsEnabled: boolean
	ticketGuildId: string
	ticketCategoryId: string
	ticketCategoryName: string
	ticketNotificationDurationSec: number
	/** Automatically send this Soundboard sound after entering a voice channel. */
	soundboardAutoPlay: boolean
	soundboardSoundId: string
	soundboardSoundName: string
	soundboardSourceGuildId: string
	/** Dev mode: on-device move-sheet sizing experiments. */
	devSheetEnabled: boolean
	devSheetHeightPercent: number
	devSheetUseContainerProps: boolean
	devSheetFixedContainer: boolean
}

export const DefaultSettings: Settings = {
	captureCallAudio: true,
	captureLocalMic: true,
	includeNonVoiceSounds: false,
	separateParticipants: false,
	showAvatars: true,
	showSpeakingActivity: true,
	confirmBeforeRecord: true,
	excludedParticipantIds: [],
	ticketNotificationsEnabled: false,
	ticketGuildId: '',
	ticketCategoryId: '',
	ticketCategoryName: '',
	ticketNotificationDurationSec: 8,
	soundboardAutoPlay: false,
	soundboardSoundId: '',
	soundboardSoundName: '',
	soundboardSourceGuildId: '',
	devSheetEnabled: false,
	devSheetHeightPercent: 100,
	devSheetUseContainerProps: false,
	devSheetFixedContainer: false,
}

let currentSettings: Settings = { ...DefaultSettings }

const SETTING_BOOLEAN_KEYS = [
	'captureCallAudio',
	'captureLocalMic',
	'includeNonVoiceSounds',
	'separateParticipants',
	'showAvatars',
	'showSpeakingActivity',
	'confirmBeforeRecord',
	'ticketNotificationsEnabled',
	'soundboardAutoPlay',
	'devSheetEnabled',
	'devSheetUseContainerProps',
	'devSheetFixedContainer',
] as const

/**
 * Whitelist parser for JSON storage and UI updates. JSON storage is file-backed
 * and merge-capable; its cache and subscription payloads remain untrusted.
 */
export function parseSettingsPatch(value: unknown): Partial<Settings> {
	try {
		if (!isRecord(value)) return {}
		const parsed: Partial<Settings> = {}
		for (const key of SETTING_BOOLEAN_KEYS) {
			const candidate = ownValue(value, key)
			if (typeof candidate === 'boolean') parsed[key] = candidate
		}
		for (const key of ['ticketGuildId', 'ticketCategoryId'] as const) {
			const candidate = ownValue(value, key)
			if (candidate === '') parsed[key] = ''
			else if (isDiscordSnowflake(candidate)) parsed[key] = candidate
		}
		const categoryName = ownValue(value, 'ticketCategoryName')
		if (typeof categoryName === 'string' && categoryName.length <= 256) {
			parsed.ticketCategoryName = categoryName
		}
		const soundboardSoundId = ownValue(value, 'soundboardSoundId')
		if (
			soundboardSoundId === '' ||
			isSoundboardSoundId(soundboardSoundId)
		) {
			parsed.soundboardSoundId = soundboardSoundId
		}
		const soundboardSoundName = ownValue(value, 'soundboardSoundName')
		if (
			soundboardSoundName === '' ||
			(typeof soundboardSoundName === 'string' &&
				soundboardSoundName.length <= 64)
		) {
			parsed.soundboardSoundName =
				typeof soundboardSoundName === 'string'
					? safeDisplayText(soundboardSoundName, 64)
					: ''
		}
		const soundboardSourceGuildId = ownValue(
			value,
			'soundboardSourceGuildId',
		)
		if (
			soundboardSourceGuildId === '' ||
			isDiscordSnowflake(soundboardSourceGuildId)
		) {
			parsed.soundboardSourceGuildId = soundboardSourceGuildId
		}
		const duration = ownValue(value, 'ticketNotificationDurationSec')
		if (
			duration === 4 ||
			duration === 8 ||
			duration === 12 ||
			duration === 15
		) {
			parsed.ticketNotificationDurationSec = duration
		}
		const devHeight = ownValue(value, 'devSheetHeightPercent')
		if (
			typeof devHeight === 'number' &&
			Number.isFinite(devHeight) &&
			devHeight >= 30 &&
			devHeight <= 100 &&
			devHeight % 5 === 0
		) {
			parsed.devSheetHeightPercent = devHeight
		}
		const excluded = ownValue(value, 'excludedParticipantIds')
		const excludedSnapshot =
			excluded === undefined
				? undefined
				: copyBoundedArray(excluded, 10_000)
		if (excludedSnapshot !== undefined && excludedSnapshot !== null) {
			const ids: string[] = []
			const seen = new Set<string>()
			let valid = true
			for (const id of excludedSnapshot) {
				if (!isDiscordSnowflake(id)) {
					valid = false
					break
				}
				if (!seen.has(id)) {
					seen.add(id)
					ids.push(id)
				}
			}
			if (valid) parsed.excludedParticipantIds = ids
		}
		return parsed
	} catch {
		// Malformed proxies/accessors in an external storage object fail closed.
		return {}
	}
}

export function normalizeSettings(value: unknown): Settings {
	return { ...DefaultSettings, ...parseSettingsPatch(value) }
}

export function getSettings(): Settings {
	return {
		...currentSettings,
		excludedParticipantIds: [...currentSettings.excludedParticipantIds],
	}
}

export function setSettings(partial: unknown) {
	currentSettings = { ...currentSettings, ...parseSettingsPatch(partial) }
}

/** Maps pre-0.2.2 keys without accepting arbitrary object properties. */
export function migrateSettings(stored: unknown): Partial<Settings> {
	if (!isRecord(stored)) return {}
	const migrated: Partial<Settings> = {}
	const currentCallAudio = ownValue(stored, 'captureCallAudio')
	const legacyCallAudio = ownValue(stored, 'recordRemoteAudio')
	if (typeof currentCallAudio === 'boolean')
		migrated.captureCallAudio = currentCallAudio
	else if (typeof legacyCallAudio === 'boolean')
		migrated.captureCallAudio = legacyCallAudio
	const currentMic = ownValue(stored, 'captureLocalMic')
	const legacyMic = ownValue(stored, 'recordMicrophone')
	if (typeof currentMic === 'boolean') migrated.captureLocalMic = currentMic
	else if (typeof legacyMic === 'boolean')
		migrated.captureLocalMic = legacyMic
	return migrated
}

// ---------------------------------------------------------------------------
// Diagnostics (real state only; updated from actual hook/native outcomes)
// ---------------------------------------------------------------------------

export interface Diagnostics {
	version: string
	jsState: string
	kotlinState: string
	captureHook: string
	hooks: Record<string, string>
	components: string[]
	recorderState: string
	recorderSamples: string
	recorderFormat: string
	errors: string[]
	startedAt: string | null
}

export const diagnostics: Diagnostics = {
	version: 'unknown',
	jsState: 'not started',
	kotlinState: 'unknown',
	captureHook: 'unknown',
	hooks: {},
	components: [],
	recorderState: 'idle',
	recorderSamples: '0',
	recorderFormat: 'unknown',
	errors: [],
	startedAt: null,
}

const diagnosticListeners = new Set<(snapshot: DiagnosticsSnapshot) => void>()

function diagnosticsSnapshot(): DiagnosticsSnapshot {
	return {
		version: diagnostics.version,
		jsState: diagnostics.jsState,
		kotlinState: diagnostics.kotlinState,
		captureHook: diagnostics.captureHook,
		recorderState: diagnostics.recorderState,
		hooks: { ...diagnostics.hooks },
		components: [...diagnostics.components],
		recorderSamples: diagnostics.recorderSamples,
		recorderFormat: diagnostics.recorderFormat,
		errors: [...diagnostics.errors],
		startedAt: diagnostics.startedAt,
	}
}

export function subscribeDiagnostics(
	listener: (snapshot: DiagnosticsSnapshot) => void,
): () => void {
	diagnosticListeners.add(listener)
	return () => {
		diagnosticListeners.delete(listener)
	}
}

export function getDiagnosticsSnapshot(): DiagnosticsSnapshot {
	return diagnosticsSnapshot()
}

const DIAGNOSTIC_TEXT_FIELDS = [
	'version',
	'jsState',
	'kotlinState',
	'captureHook',
	'recorderState',
	'recorderSamples',
	'recorderFormat',
] as const

function boundedDiagnosticText(
	value: unknown,
	limit = 300,
): string | undefined {
	if (typeof value !== 'string') return undefined
	return safeDisplayText(value, limit)
}

function appendDiagnosticError(entry: string) {
	diagnostics.errors = [...diagnostics.errors.slice(-19), entry]
}

export function updateDiagnostics(patch: unknown) {
	if (!isRecord(patch)) return
	for (const key of DIAGNOSTIC_TEXT_FIELDS) {
		const value = ownValue(patch, key)
		const text = boundedDiagnosticText(
			value,
			key === 'captureHook' ? 600 : 160,
		)
		if (text !== undefined) diagnostics[key] = text
	}
	const startedAt = ownValue(patch, 'startedAt')
	if (
		startedAt === null ||
		(typeof startedAt === 'string' && startedAt.length <= 40)
	) {
		diagnostics.startedAt = startedAt
	}
	const hooks = ownValue(patch, 'hooks')
	if (isRecord(hooks)) {
		const next: Record<string, string> = Object.create(null) as Record<
			string,
			string
		>
		try {
			for (const name of Object.keys(hooks).slice(0, 64)) {
				if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(name)) continue
				const safeState = boundedDiagnosticText(
					ownValue(hooks, name),
					100,
				)
				if (safeState !== undefined) next[name] = safeState
			}
			diagnostics.hooks = next
		} catch {
			addDiagnosticError(
				'Diagnostics',
				'Mapa de hooks inválido foi rejeitado.',
			)
		}
	}
	const components = ownValue(patch, 'components')
	if (components !== undefined) {
		const snapshot = copyBoundedArray(components, 64)
		if (snapshot?.every(value => typeof value === 'string')) {
			diagnostics.components = snapshot.map(value =>
				safeDisplayText(value, 64),
			)
		}
	}
	const errors = ownValue(patch, 'errors')
	if (errors !== undefined) {
		const snapshot = copyBoundedArray(errors, 20)
		if (snapshot?.every(value => typeof value === 'string')) {
			diagnostics.errors = snapshot.map(value =>
				safeDisplayText(value, 300),
			)
		}
	}
	const snapshot = diagnosticsSnapshot()
	for (const listener of diagnosticListeners) {
		try {
			listener(snapshot)
		} catch (error) {
			const detail =
				error instanceof Error ? error.message : 'listener failed'
			appendDiagnosticError(
				`diagnostics listener: ${safeDisplayText(detail, 160)}`,
			)
		}
	}
}

export function markHook(name: string, state: string) {
	if (typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(name))
		return
	const hooks = Object.create(null) as Record<string, string>
	for (const [key, value] of Object.entries(diagnostics.hooks).slice(-63)) {
		if (/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) hooks[key] = value
	}
	hooks[name] = safeDisplayText(state, 100)
	updateDiagnostics({ hooks })
}

export function markComponent(name: string) {
	if (typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(name))
		return
	if (
		diagnostics.components.includes(name) ||
		diagnostics.components.length >= 64
	)
		return
	updateDiagnostics({ components: [...diagnostics.components, name] })
}

export function addDiagnosticError(area: string, error: unknown): string {
	let message = 'unknown error'
	try {
		if (error instanceof Error) {
			const candidate = hostProp(error, 'message')
			if (typeof candidate === 'string')
				message = candidate.slice(0, 4096)
		} else if (error && typeof error === 'object') {
			const candidate = hostProp(error, 'message')
			if (typeof candidate === 'string')
				message = candidate.slice(0, 4096)
		} else if (typeof error === 'string') message = error.slice(0, 4096)
	} catch {
		message = 'unreadable error'
	}
	const safeArea = safeDisplayText(area, 60) || 'Plugin'
	const containsSensitiveMaterial =
		/(?:\bBearer\s+|[\w-]{20,}\.[\w-]{5,}\.[\w-]{15,}|(?:authorization|cookie|(?:access|refresh)[_-]?token|token)\s*[:=]|(?:\/data\/(?:user|data)\/|\/storage\/|[A-Za-z]:\\))/i.test(
			message,
		)
	const safeMessage = containsSensitiveMaterial
		? 'Detalhes internos omitidos por segurança.'
		: safeDisplayText(message, 300)
	const entry = `${safeArea}: ${safeMessage}`
	appendDiagnosticError(entry)
	const snapshot = diagnosticsSnapshot()
	for (const listener of diagnosticListeners) {
		try {
			listener(snapshot)
		} catch {
			// Do not recursively report a diagnostics listener failing to display an error.
		}
	}
	return entry
}

// ---------------------------------------------------------------------------
// Recorder UI / session state
// ---------------------------------------------------------------------------

export type RecorderUiState =
	| 'idle'
	| 'preparing'
	| 'permission'
	| 'waiting_audio'
	| 'recording'
	| 'stopping'
	| 'saved'
	| 'partial'
	| 'error'

export interface RecorderSessionInfo {
	sessionId: string
	channelId: string
	startedAtWallMs: number
	/** Native elapsedRealtimeNanos at session start; the single sync clock base. */
	startedElapsedNanos: number
	/** JS performance.now() calibrated against the native clock. */
	jsPerfAtStartMs: number
	nativeOffsetMs: number
	participants: ParticipantRecord[]
	events: SpeakingEventInput[]
}

export interface NativeStopResult {
	saved?: boolean
	fileName?: string
	uri?: string
	location?: string
	capturedBytes?: number
	primaryTrackCapturedBytes?: number
	microphoneCapturedBytes?: number
	droppedChunks?: number
	incompatibleFormatChunks?: number
	hasAudio?: boolean
	remoteTrackCount?: number
	remoteCapturedBytes?: number
	webRtcCapturedBytes?: number
	webRtcTrackCount?: number
	webRtcAddSinkHooks?: number
	webRtcSinkMethodHooks?: number
	webRtcDiscoveryError?: string
	webRtcSourceStats?: Array<Record<string, unknown>>
	trackInventory?: Array<Record<string, unknown>>
	hasVideo?: boolean
	hasRemoteCallAudio?: boolean
	hasLocalVoice?: boolean
	remoteAudioSignal?: Array<Record<string, unknown>>
	localAudioSignal?: Record<string, unknown>
	videoFileName?: string
	videoUri?: string
	videoBytes?: number
	videoError?: string
	error?: string | null
	[key: string]: unknown
}

export interface NativeStatus {
	recording?: boolean
	hookedMethods?: number
	hookFailures?: number
	webRtcAddSinkHooks?: number
	webRtcSinkMethodHooks?: number
	webRtcDiscoveryError?: string
	webRtcCapturedBytes?: number
	fallbackCaptureMode?: boolean
	audioTrackWriteCalls?: number
	audioTrackAcceptedWrites?: number
	audioTrackRejectedWrites?: number
	microphoneReadCalls?: number
	microphoneRejectedReads?: number
	microphoneSources?: Array<Record<string, unknown>>
	microphoneReadHooks?: number
	microphoneReadHookFailures?: number
	captureLocalMic?: boolean
	capturedBytes?: number
	primaryTrackCapturedBytes?: number
	additionalTrackCapturedBytes?: Record<string, number>
	microphoneCapturedBytes?: number
	droppedChunks?: number
	microphoneDroppedChunks?: number
	trackInventory?: Array<Record<string, unknown>>
	webRtcTrackInventory?: Array<Record<string, unknown>>
	voiceCommunicationTrackCount?: number
	unknownUsageTrackCount?: number
	hasApplicationContext?: boolean
	recoveryInProgress?: boolean
	recoveredSessions?: number
	recoveryError?: string
	recoveryLastLocation?: string
	recoverySegments?: number
	recoveryBytes?: number
	recoveryFailures?: string
	lastRecoveryCheckpointNanos?: number
	availableStorageBytes?: number
	[key: string]: unknown
}

export interface NativeStartResult extends NativeStatus {
	started: boolean
	startedAt?: number
	startedElapsedRealtimeNanos?: number
	status?: string
}

const NATIVE_BOOLEAN_FIELDS = [
	'recording',
	'fallbackCaptureMode',
	'captureLocalMic',
	'hasApplicationContext',
	'recoveryInProgress',
] as const
const NATIVE_NUMBER_FIELDS = [
	'hookedMethods',
	'hookFailures',
	'webRtcAddSinkHooks',
	'webRtcSinkMethodHooks',
	'webRtcCapturedBytes',
	'audioTrackWriteCalls',
	'audioTrackAcceptedWrites',
	'audioTrackRejectedWrites',
	'microphoneReadCalls',
	'microphoneRejectedReads',
	'microphoneReadHooks',
	'microphoneReadHookFailures',
	'capturedBytes',
	'primaryTrackCapturedBytes',
	'microphoneCapturedBytes',
	'sessionReservedBytes',
	'droppedChunks',
	'microphoneDroppedChunks',
	'voiceCommunicationTrackCount',
	'unknownUsageTrackCount',
	'trackIdentityLimitDrops',
	'recoveredSessions',
	'recoverySegments',
	'recoveryBytes',
	'lastRecoveryCheckpointNanos',
	'availableStorageBytes',
] as const

function parseNativeMetricRows(
	value: unknown,
): Array<Record<string, unknown>> | undefined {
	if (value === undefined) return undefined
	const rows = copyBoundedArray(value, 512)
	if (rows === null)
		throw new Error(
			'Resposta nativa contém uma lista de métricas inválida.',
		)
	const allowedSignedIntegers = new Set([
		'identity',
		'usage',
		'contentType',
		'encoding',
		'audioSessionId',
		'source',
	])
	const allowedNumbers = new Set([
		'sampleRate',
		'channels',
		'writeCalls',
		'acceptedWrites',
		'rejectedWrites',
		'acceptedBytes',
		'requestedElements',
		'firstWriteNanos',
		'lastWriteNanos',
		'frames',
		'bytes',
		'lastFrameNanos',
		'peakSample',
		'rms',
		'readCalls',
		'capturedBytes',
		'rejectedReads',
	])
	const allowedBooleans = new Set(['audible'])
	const parsedRows: Array<Record<string, unknown>> = []
	for (const item of rows) {
		if (!isRecord(item))
			throw new Error('Registro de métrica nativa inválido.')
		const result: Record<string, unknown> = Object.create(null) as Record<
			string,
			unknown
		>
		for (const key of allowedSignedIntegers) {
			const field = ownValue(item, key)
			if (field === undefined) continue
			if (typeof field !== 'number' || !Number.isSafeInteger(field))
				throw new Error(`Métrica nativa inválida: ${key}`)
			result[key] = field
		}
		for (const key of allowedNumbers) {
			const field = ownValue(item, key)
			if (field === undefined) continue
			if (
				typeof field !== 'number' ||
				!Number.isFinite(field) ||
				field < 0
			)
				throw new Error(`Métrica nativa inválida: ${key}`)
			result[key] = field
		}
		for (const key of allowedBooleans) {
			const field = ownValue(item, key)
			if (field === undefined) continue
			if (typeof field !== 'boolean')
				throw new Error(`Métrica nativa inválida: ${key}`)
			result[key] = field
		}
		parsedRows.push(result)
	}
	return parsedRows
}

/** Runtime validation for the native bridge's recording.status response. */
export function parseNativeStatus(value: unknown): NativeStatus {
	if (!isRecord(value)) throw new Error('Resposta recording.status inválida.')
	const parsed: NativeStatus = {}
	for (const key of NATIVE_BOOLEAN_FIELDS) {
		const field = ownValue(value, key)
		if (field === undefined) continue
		if (typeof field !== 'boolean')
			throw new Error(`Campo nativo inválido: ${key}`)
		parsed[key] = field
	}
	for (const key of NATIVE_NUMBER_FIELDS) {
		const field = ownValue(value, key)
		if (field === undefined) continue
		if (
			typeof field !== 'number' ||
			!Number.isSafeInteger(field) ||
			field < 0
		)
			throw new Error(`Campo nativo inválido: ${key}`)
		parsed[key] = field
	}
	for (const key of [
		'webRtcDiscoveryError',
		'recoveryError',
		'recoveryLastLocation',
		'recoveryFailures',
	] as const) {
		const field = ownValue(value, key)
		if (field === undefined) continue
		if (typeof field !== 'string' || field.length > 2048)
			throw new Error(`Campo nativo inválido: ${key}`)
		parsed[key] = safeDisplayText(field, 512)
	}
	for (const key of [
		'trackInventory',
		'webRtcTrackInventory',
		'microphoneSources',
	] as const) {
		const rows = parseNativeMetricRows(ownValue(value, key))
		if (rows !== undefined) parsed[key] = rows
	}
	return parsed
}

/** Start has a required explicit started flag; all other data is parsed as metrics. */
export function parseNativeStartResult(value: unknown): NativeStartResult {
	if (!isRecord(value)) throw new Error('Resposta recording.start inválida.')
	const started = ownValue(value, 'started')
	if (typeof started !== 'boolean')
		throw new Error('Resposta recording.start sem estado explícito.')
	const parsed: NativeStartResult = { ...parseNativeStatus(value), started }
	const startedAt = ownValue(value, 'startedAt')
	if (startedAt !== undefined) {
		if (
			typeof startedAt !== 'number' ||
			!Number.isSafeInteger(startedAt) ||
			startedAt <= 0
		)
			throw new Error('Campo nativo inválido: startedAt')
		parsed.startedAt = startedAt
	}
	const startedElapsed = ownValue(value, 'startedElapsedRealtimeNanos')
	if (startedElapsed !== undefined) {
		if (
			typeof startedElapsed !== 'number' ||
			!Number.isFinite(startedElapsed) ||
			startedElapsed <= 0
		)
			throw new Error(
				'Campo nativo inválido: startedElapsedRealtimeNanos',
			)
		parsed.startedElapsedRealtimeNanos = startedElapsed
	}
	const status = ownValue(value, 'status')
	if (status !== undefined) {
		if (typeof status !== 'string' || status.length > 128)
			throw new Error('Campo nativo status inválido.')
		parsed.status = safeDisplayText(status, 128)
	}
	return parsed
}

export interface RecorderUi {
	state: RecorderUiState
	detail: string
	session: RecorderSessionInfo | null
	result: NativeStopResult | null
}

export const recorderUi: RecorderUi = {
	state: 'idle',
	detail: '',
	session: null,
	result: null,
}

const recorderListeners = new Set<() => void>()

export function subscribeRecorderUi(listener: () => void): () => void {
	recorderListeners.add(listener)
	return () => {
		recorderListeners.delete(listener)
	}
}

const RECORDER_STATES = new Set<RecorderUiState>([
	'idle',
	'preparing',
	'permission',
	'waiting_audio',
	'recording',
	'stopping',
	'saved',
	'partial',
	'error',
])

function finiteNonNegative(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseRecorderSession(value: unknown): RecorderSessionInfo | null {
	if (!isRecord(value)) return null
	const sessionId = ownValue(value, 'sessionId')
	const channelId = ownValue(value, 'channelId')
	const startedAtWallMs = ownValue(value, 'startedAtWallMs')
	const startedElapsedNanos = ownValue(value, 'startedElapsedNanos')
	const jsPerfAtStartMs = ownValue(value, 'jsPerfAtStartMs')
	const nativeOffsetMs = ownValue(value, 'nativeOffsetMs')
	const participantsRaw = copyBoundedArray(
		ownValue(value, 'participants'),
		10_000,
	)
	const eventsRaw = copyBoundedArray(ownValue(value, 'events'), 100_000)
	if (
		typeof sessionId !== 'string' ||
		sessionId.length > 64 ||
		!isDiscordSnowflake(channelId) ||
		!finiteNonNegative(startedAtWallMs) ||
		!finiteNonNegative(startedElapsedNanos) ||
		!finiteNonNegative(jsPerfAtStartMs) ||
		typeof nativeOffsetMs !== 'number' ||
		!Number.isFinite(nativeOffsetMs) ||
		participantsRaw === null ||
		eventsRaw === null
	)
		return null
	const participants: ParticipantRecord[] = []
	const seen = new Set<string>()
	for (const raw of participantsRaw) {
		if (!isRecord(raw)) return null
		const userId = ownValue(raw, 'userId')
		const username = ownValue(raw, 'username')
		const displayName = ownValue(raw, 'displayName')
		const intervalsRaw = copyBoundedArray(
			ownValue(raw, 'presenceIntervals'),
			1_000,
		)
		const joinedAtMs = ownValue(raw, 'joinedAtMs')
		const leftAtMs = ownValue(raw, 'leftAtMs')
		const present = ownValue(raw, 'present')
		if (
			!isDiscordSnowflake(userId) ||
			seen.has(userId) ||
			typeof username !== 'string' ||
			username.length > 256 ||
			typeof displayName !== 'string' ||
			displayName.length > 256 ||
			intervalsRaw === null ||
			(joinedAtMs !== null && !finiteNonNegative(joinedAtMs)) ||
			(leftAtMs !== null && !finiteNonNegative(leftAtMs)) ||
			typeof present !== 'boolean'
		)
			return null
		const presenceIntervals: ParticipantRecord['presenceIntervals'] = []
		for (const interval of intervalsRaw) {
			if (!isRecord(interval)) return null
			const startMs = ownValue(interval, 'startMs')
			const endMs = ownValue(interval, 'endMs')
			if (
				!finiteNonNegative(startMs) ||
				(endMs !== null &&
					(!finiteNonNegative(endMs) || endMs < startMs))
			)
				return null
			presenceIntervals.push({ startMs, endMs: endMs as number | null })
		}
		seen.add(userId)
		participants.push({
			userId,
			username,
			displayName,
			joinedAtMs: joinedAtMs as number | null,
			leftAtMs: leftAtMs as number | null,
			present,
			presenceIntervals,
		})
	}
	const events: SpeakingEventInput[] = []
	for (const raw of eventsRaw) {
		if (!isRecord(raw)) return null
		const userId = ownValue(raw, 'userId')
		const atMs = ownValue(raw, 'atMs')
		const speaking = ownValue(raw, 'speaking')
		if (
			!isDiscordSnowflake(userId) ||
			!finiteNonNegative(atMs) ||
			typeof speaking !== 'boolean'
		)
			return null
		events.push({ userId, atMs, speaking })
	}
	return {
		sessionId,
		channelId,
		startedAtWallMs,
		startedElapsedNanos,
		jsPerfAtStartMs,
		nativeOffsetMs,
		participants,
		events,
	}
}

function parseRecorderUiResult(value: unknown): NativeStopResult | null {
	if (!isRecord(value)) return null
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
		if (field === undefined) continue
		if (typeof field !== 'boolean') return null
		parsed[key] = field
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
		if (field === undefined) continue
		if (
			typeof field !== 'number' ||
			!Number.isSafeInteger(field) ||
			field < 0
		)
			return null
		parsed[key] = field
	}
	for (const key of ['fileName', 'videoFileName'] as const) {
		const field = ownValue(value, key)
		if (field === undefined) continue
		if (key === 'videoFileName' && field === '') {
			parsed.videoFileName = ''
			continue
		}
		if (
			typeof field !== 'string' ||
			!/^[A-Za-z0-9_-]{1,96}\.(?:zip|mp4)$/.test(field)
		)
			return null
		parsed[key] = field
	}
	for (const key of ['uri', 'videoUri'] as const) {
		const field = ownValue(value, key)
		if (field === undefined || field === null) continue
		if (key === 'videoUri' && field === '') {
			parsed.videoUri = ''
			continue
		}
		if (
			typeof field !== 'string' ||
			field.length > 2048 ||
			!/^(?:content|file):\/\//.test(field)
		)
			return null
		parsed[key] = field
	}
	for (const key of [
		'location',
		'webRtcDiscoveryError',
		'videoError',
		'error',
	] as const) {
		const field = ownValue(value, key)
		if (field === undefined || field === null) continue
		if (typeof field !== 'string' || field.length > 2048) return null
		parsed[key] = safeDisplayText(field, 512)
	}
	return parsed
}

export function setRecorderUi(patch: unknown) {
	if (!isRecord(patch)) return
	let includesSession = false
	let hasResult = false
	try {
		includesSession = hasOwn(patch, 'session')
		hasResult = hasOwn(patch, 'result')
	} catch {
		addDiagnosticError(
			'Recorder UI',
			'Patch de estado não inspecionável foi rejeitado.',
		)
		return
	}
	const rawSession = includesSession ? ownValue(patch, 'session') : undefined
	let parsedSession: RecorderSessionInfo | null | undefined
	try {
		parsedSession =
			rawSession === null
				? null
				: includesSession
					? parseRecorderSession(rawSession)
					: undefined
	} catch {
		addDiagnosticError(
			'Recorder UI',
			'Sessão malformada foi rejeitada na fronteira de estado.',
		)
		return
	}
	if (includesSession && rawSession !== null && parsedSession === null) {
		addDiagnosticError(
			'Recorder UI',
			'Sessão inválida rejeitada na fronteira de estado.',
		)
		return
	}
	let parsedResult: NativeStopResult | null | undefined
	if (hasResult) {
		const result = ownValue(patch, 'result')
		if (result === null) parsedResult = null
		else parsedResult = parseRecorderUiResult(result)
		if (parsedResult === null && result !== null) {
			addDiagnosticError(
				'Recorder UI',
				'Resultado nativo inválido foi rejeitado.',
			)
			return
		}
	}
	const state = ownValue(patch, 'state')
	const detail = ownValue(patch, 'detail')
	// Commit the snapshot only after all supplied state objects passed validation.
	if (
		typeof state === 'string' &&
		RECORDER_STATES.has(state as RecorderUiState)
	) {
		recorderUi.state = state as RecorderUiState
	}
	if (typeof detail === 'string')
		recorderUi.detail = safeDisplayText(detail, 300)
	if (includesSession) recorderUi.session = parsedSession ?? null
	if (hasResult) recorderUi.result = parsedResult ?? null
	updateDiagnostics({ recorderState: recorderUi.state })
	for (const listener of recorderListeners) {
		try {
			listener()
		} catch (error) {
			addDiagnosticError('Recorder UI listener', error)
		}
	}
}

const MAX_SPEAKING_EVENTS = 100_000
let speakingStateSessionId: string | undefined
const lastSpeakingState = new Map<string, boolean>()
let speakingEventLimitReported = false

/** Records only well-formed transitions and bounds per-session memory growth. */
export function recordSpeakingEvent(
	userId: unknown,
	speaking: unknown,
	atMs: unknown,
) {
	const session = recorderUi.session
	if (
		!session ||
		(recorderUi.state !== 'recording' &&
			recorderUi.state !== 'waiting_audio')
	)
		return
	if (
		!isDiscordSnowflake(userId) ||
		typeof speaking !== 'boolean' ||
		typeof atMs !== 'number' ||
		!Number.isFinite(atMs) ||
		atMs < 0
	)
		return
	if (speakingStateSessionId !== session.sessionId) {
		speakingStateSessionId = session.sessionId
		lastSpeakingState.clear()
		speakingEventLimitReported = false
	}
	if (lastSpeakingState.get(userId) === speaking) return
	if (!lastSpeakingState.has(userId) && lastSpeakingState.size >= 10_000)
		return
	if (session.events.length >= MAX_SPEAKING_EVENTS) {
		if (!speakingEventLimitReported) {
			addDiagnosticError(
				'Timeline',
				'Limite de 100000 transições atingido; eventos adicionais foram descartados para limitar memória.',
			)
			speakingEventLimitReported = true
		}
		return
	}
	lastSpeakingState.set(userId, speaking)
	session.events.push({ userId, atMs, speaking })
}

// ---------------------------------------------------------------------------
// Native bridge contract (recording.* methods registered by the Kotlin side)
// ---------------------------------------------------------------------------

declare module '@valenced/modules/native' {
	export interface NativeMethods {
		'dev.valenced.call-tools.recording.clock': [[], number]
		'dev.valenced.call-tools.recording.start': [
			[
				includeNonVoiceSounds: boolean,
				captureCallAudio: boolean,
				captureLocalMic: boolean,
			],
			{
				started?: boolean
				startedAt?: number
				startedElapsedRealtimeNanos?: number
				hookedMethods?: number
				hookFailures?: number
				webRtcAddSinkHooks?: number
				webRtcSinkMethodHooks?: number
				webRtcDiscoveryError?: string
				microphoneReadHooks?: number
				captureLocalMic?: boolean
				status?: string
				[key: string]: unknown
			},
		]
		'dev.valenced.call-tools.recording.stop': [
			[metadataJson: string],
			NativeStopResult,
		]
		'dev.valenced.call-tools.recording.status': [[], NativeStatus]
		'dev.valenced.call-tools.soundboard.preview': [
			[soundId: string],
			{ started?: boolean; error?: string },
		]
		'dev.valenced.call-tools.soundboard.stopPreview': [
			[],
			{ stopped?: boolean },
		]
	}
}
