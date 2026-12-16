// Static source checks for Call Tools 0.2.15 (adapted from the source-update
// package to this repository's plugins/call-tools layout).
// Usage: node scripts/verify-calltools.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(root, 'plugins/call-tools')
const read = rel => readFileSync(join(pluginDir, rel), 'utf8')

const manifest = JSON.parse(read('manifest.json'))
assert.equal(manifest.version, '0.2.15', 'manifest version must be 0.2.15')
assert.equal(manifest.dist?.script, 'index.js')
assert.equal(manifest.dist?.android?.path, 'plugin.jar')
assert.equal(
	manifest.dist?.android?.class,
	'dev.valenced.calltools.VoiceRecorderPlugin',
)
assert.ok(
	manifest.dependencies?.['valenced.api'],
	'valenced.api dependency missing',
)
assert.ok(manifest.dependencies?.discord, 'discord dependency missing')
console.log('PASS manifest 0.2.15 hybrid dist')

const sources = {
	index: read('js/index.tsx'),
	moveSheets: read('js/move-sheets.tsx'),
	recorder: read('js/recorder.tsx'),
	tickets: read('js/tickets.tsx'),
	kotlin: read(
		'src/main/kotlin/dev/valenced/calltools/VoiceRecorderPlugin.kt',
	),
	observer: read(
		'src/main/kotlin/dev/valenced/calltools/WebRtcAudioObserver.kt',
	),
	renderer: read('src/main/kotlin/dev/valenced/calltools/CallMp4Renderer.kt'),
}

const checks = [
	[
		'Classic move sheet component',
		sources.moveSheets,
		/function MoveSheet\(/,
	],
	[
		'Gorhom scrollviews only on the lists',
		sources.moveSheets,
		/<BottomSheetScrollView[\s\S]*?destinations\.map/,
	],
	[
		'Fixed header/footer outside list scroll',
		sources.moveSheets,
		/header=\{header\}[\s\S]*?footer=\{footer\}/,
	],
	[
		'Tall sheet start height (92% of window)',
		sources.moveSheets,
		/startHeight=\{Math\.round\(windowHeight \* 0\.92\)\}/,
	],
	[
		'Sheet handle drag disabled (close via X/backdrop)',
		sources.moveSheets,
		/handleDisabled/,
	],
	[
		'No nested ScrollView in sheet',
		sources.moveSheets,
		/^(?!.*<ScrollView).*$/s,
	],
	[
		'BottomSheet classic container',
		sources.moveSheets,
		/Design\.BottomSheet/,
	],
	[
		'First-audio-bytes verification',
		sources.recorder,
		/recorder\.firstBytes/,
	],
	[
		'App context fallback (ActivityThread)',
		sources.kotlin,
		/currentApplication/,
	],
	[
		'Move picker opens classic sheet',
		sources.moveSheets,
		/function openMovePicker\(/,
	],
	[
		'Mover button in call controls',
		sources.moveSheets,
		/function MoveModeButton\(/,
	],
	[
		'Start move from current call',
		sources.moveSheets,
		/function openMovePickerFromCurrentCall\(/,
	],
	[
		'Move descriptor insertion',
		sources.moveSheets,
		/function insertMoveButton\(/,
	],
	['Member toggle in sheet', sources.moveSheets, /next\.has\(userId\)/],
	[
		'REC section inside move sheet',
		sources.moveSheets,
		/SheetRecorderSection/,
	],
	['Recorder section title', sources.recorder, /Gravar esta call/],
	[
		'REC descriptor insertion',
		sources.recorder,
		/function insertRecButton\(/,
	],
	['Monotonic clock calibration', sources.recorder, /recording\.clock/],
	[
		'Category ticket row in long-press',
		sources.index,
		/Usar categoria para tickets/,
	],
	[
		'Category selection persists IDs',
		sources.index,
		/ticketCategoryId: category\.id/,
	],
	['Ticket CHANNEL_CREATE listener', sources.tickets, /CHANNEL_CREATE/],
	[
		'Ticket notification is a top toast',
		sources.tickets,
		/ToastActionCreators\.open/,
	],
	['WebRTC addSink observer', sources.observer, /addSink/],
	['DEX onData discovery fallback', sources.observer, /onData\.classes\.v1/],
	[
		'MEDIA/UNKNOWN AudioTrack fallback',
		sources.kotlin,
		/audioTrackFallbackVoice/,
	],
	[
		'Fallback stays active until real WebRTC PCM arrives',
		sources.kotlin,
		/webRtcAudioSeen/,
	],
	['AudioTrack write telemetry', sources.kotlin, /audioTrackWriteCalls/],
	['Canvas-drawn names (no HTML names)', sources.renderer, /drawText/],
]
for (const [label, source, pattern] of checks) {
	assert.match(source, pattern, `${label} missing`)
	console.log(`PASS ${label}`)
}
for (const forbidden of [
	'patchVoiceUserRow',
	'patchVoiceMemberRow',
	'patchChannelItemRow',
	'InlineMoveToolbar',
	'activateInlineMove',
]) {
	assert.ok(
		!sources.index.includes(forbidden) &&
			!sources.moveSheets.includes(forbidden),
		`inline move remnant present: ${forbidden}`,
	)
}
console.log('PASS inline move flow removed')

const zipPath = join(root, 'releases/Call-Tools-Plugin-0.2.15.zip')
if (existsSync(zipPath)) {
	console.log(`PASS release zip present: ${zipPath}`)
} else {
	console.log('INFO release zip not built yet (run node scripts/package.mjs)')
}
console.log(
	'Static source checks passed. Android runtime validation is still required.',
)
