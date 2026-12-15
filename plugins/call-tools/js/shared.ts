import type { DiagnosticsSnapshot } from './pure/format'
import type { PlayerParticipant, SpeakingEvent } from './pure/player'

export const PLUGIN_ID = 'dev.valenced.call-tools'

export interface Settings {
	recordRemoteAudio: boolean
	/** Local microphone mixed into the same WAV. Off by default. */
	recordMicrophone: boolean
	/** Capture non-voice AudioTrack output (music, notifications, soundboard). */
	includeNonVoiceSounds: boolean
	/**
	 * Per-participant tracks. The AudioTrack tap is mixed, so this stays
	 * unsupported; the setting is persisted to record the user's intent.
	 */
	separateParticipants: boolean
	showAvatars: boolean
	showSpeakingActivity: boolean
	confirmBeforeRecord: boolean
	/** Retained only for separate-track mode; unused with mixed capture. */
	excludedParticipantIds: string[]
}

export const DefaultSettings: Settings = {
	recordRemoteAudio: true,
	recordMicrophone: false,
	includeNonVoiceSounds: false,
	separateParticipants: false,
	showAvatars: true,
	showSpeakingActivity: true,
	confirmBeforeRecord: true,
	excludedParticipantIds: [],
}

let currentSettings: Settings = { ...DefaultSettings }

export function getSettings(): Settings {
	return currentSettings
}

export function setSettings(partial: Partial<Settings>) {
	currentSettings = { ...currentSettings, ...partial }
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
// Recorder UI state
// ---------------------------------------------------------------------------

export type RecorderUiState =
	| 'idle'
	| 'preparing'
	| 'permission'
	| 'recording'
	| 'stopping'
	| 'saved'
	| 'error'

export interface NativeStopResult {
	sessionId: string
	directory: string
	wavPath: string
	sampleRate: number
	channels: number
	dataBytes: number
	samplesPerChannel: number
	durationMs: number
	acceptedFrames: number
	droppedFrames: number
	droppedFormatFrames: number
	maxAmplitude: number
	silent: boolean
	error: string | null
}

export interface RecorderSessionInfo {
	sessionId: string
	directory: string
	wavPath: string
	channelId: string
	startedAtMs: number
	participants: PlayerParticipant[]
	events: SpeakingEvent[]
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

/** Records a speaking transition; ignored when the value did not change. */
export function recordSpeakingEvent(userId: string, speaking: boolean) {
	const session = recorderUi.session
	if (!session || recorderUi.state !== 'recording') return
	const last = [...session.events].reverse().find(e => e.userId === userId)
	if (last && last.speaking === speaking) return
	session.events.push({
		userId,
		atMs: Date.now() - session.startedAtMs,
		speaking,
	})
}

// ---------------------------------------------------------------------------
// Native bridge contract
// ---------------------------------------------------------------------------

declare module '@valenced/modules/native' {
	export interface NativeMethods {
		'dev.valenced.call-tools.ping': [
			[],
			{
				ok: boolean
				version: string
				captureHook: string
				recorderState: string
				micPermission: boolean
			},
		]
		'dev.valenced.call-tools.recorder.start': [
			[includeNonVoiceSounds: boolean, recordMicrophone: boolean],
			{
				error: string | null
				state: string
				sessionId?: string
				directory?: string
				wavPath?: string
				captureHook?: string
				micPermission?: boolean
			},
		]
		'dev.valenced.call-tools.recorder.stop': [[], NativeStopResult]
		'dev.valenced.call-tools.recorder.status': [
			[],
			{
				state: string
				acceptedFrames: number
				droppedFrames: number
				droppedFormatFrames: number
				samplesPerChannel: number
				sampleRate: number
				channels: number
				maxAmplitude: number
				sessionId: string
				wavPath: string
				directory: string
				captureHook: string
				micPermission: boolean
			},
		]
		'dev.valenced.call-tools.recorder.share': [
			[path: string],
			{ ok: boolean; error: string | null },
		]
		'dev.valenced.call-tools.recorder.openAppSettings': [
			[],
			{ ok: boolean; error: string | null },
		]
	}
}
