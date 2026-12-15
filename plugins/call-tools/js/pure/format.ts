import { formatClock } from './player'

export { formatClock }

/** Short duration label for the REC button and sheets, e.g. "03:25". */
export function formatDuration(ms: number): string {
	return formatClock(ms)
}

export interface DiagnosticsSnapshot {
	version: string
	jsState: string
	kotlinState: string
	captureHook: string
	recorderState: string
	hooks: Record<string, string>
	components: string[]
	recorderSamples: string
	recorderFormat: string
	errors: string[]
	startedAt: string | null
}

/** Plain-text diagnostics report for the clipboard. Contains no secrets. */
export function buildDiagnosticsText(snapshot: DiagnosticsSnapshot): string {
	const lines = [
		'Call Tools diagnostics',
		`version: ${snapshot.version}`,
		`js: ${snapshot.jsState}`,
		`kotlin: ${snapshot.kotlinState}`,
		`capture hook: ${snapshot.captureHook}`,
		`recorder: ${snapshot.recorderState}`,
		`recorder samples: ${snapshot.recorderSamples}`,
		`recorder format: ${snapshot.recorderFormat}`,
		`started at: ${snapshot.startedAt ?? 'unknown'}`,
		'hooks:',
		...Object.entries(snapshot.hooks).map(
			([name, state]) => `  ${name}: ${state}`,
		),
		'components found:',
		...(snapshot.components.length
			? snapshot.components.map(name => `  ${name}`)
			: ['  (none yet)']),
		'errors:',
		...(snapshot.errors.length
			? snapshot.errors.map(e => `  ${e}`)
			: ['  (none)']),
	]
	return lines.join('\n')
}
