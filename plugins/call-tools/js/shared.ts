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
}

let currentSettings: Settings = { ...DefaultSettings }

export function getSettings(): Settings {
	return currentSettings
}

export function setSettings(partial: Partial<Settings>) {
	currentSettings = { ...currentSettings, ...partial }
}

/** Maps pre-0.2.2 stored keys onto the current settings shape. */
export function migrateSettings(
	stored: Record<string, unknown>,
): Partial<Settings> {
	const migrated: Partial<Settings> = {}
	if (typeof stored.captureCallAudio === 'boolean') {
		migrated.captureCallAudio = stored.captureCallAudio
	} else if (typeof stored.recordRemoteAudio === 'boolean') {
		migrated.captureCallAudio = stored.recordRemoteAudio
	}
	if (typeof stored.captureLocalMic === 'boolean') {
		migrated.captureLocalMic = stored.captureLocalMic
	} else if (typeof stored.recordMicrophone === 'boolean') {
		migrated.captureLocalMic = stored.recordMicrophone
	}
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

export function updateDiagnostics(patch: Partial<Diagnostics>) {
	Object.assign(diagnostics, patch)
	const snapshot = diagnosticsSnapshot()
	for (const listener of diagnosticListeners) {
		try {
			listener(snapshot)
		} catch {}
	}
}

export function markHook(name: string, state: string) {
	updateDiagnostics({ hooks: { ...diagnostics.hooks, [name]: state } })
}

export function markComponent(name: string) {
	if (!diagnostics.components.includes(name)) {
		updateDiagnostics({ components: [...diagnostics.components, name] })
	}
}

export function addDiagnosticError(area: string, error: unknown): string {
	const message =
		error instanceof Error
			? error.message
			: String((error as { message?: unknown })?.message ?? error)
	const entry = `${area}: ${message}`
	updateDiagnostics({ errors: [...diagnostics.errors.slice(-19), entry] })
	return entry
}

// ---------------------------------------------------------------------------
// Recorder UI / session state
// ---------------------------------------------------------------------------

export type RecorderUiState =
	| 'idle'
	| 'preparing'
	| 'permission'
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
	[key: string]: unknown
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

export function setRecorderUi(patch: Partial<RecorderUi>) {
	Object.assign(recorderUi, patch)
	updateDiagnostics({
		recorderState: patch.state ?? recorderUi.state,
	})
	for (const listener of recorderListeners) {
		try {
			listener()
		} catch {}
	}
}

/** Records a speaking transition on the session timeline; ignores repeats. */
export function recordSpeakingEvent(
	userId: string,
	speaking: boolean,
	atMs: number,
) {
	const session = recorderUi.session
	if (!session || recorderUi.state !== 'recording') return
	const last = [...session.events].reverse().find(e => e.userId === userId)
	if (last && last.speaking === speaking) return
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
	}
}
