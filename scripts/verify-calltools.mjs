// Static source checks for Call Tools 0.2.3 (adapted from the source-update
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
assert.equal(manifest.version, '0.2.3', 'manifest version must be 0.2.3')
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
console.log('PASS manifest 0.2.3 hybrid dist')

const sources = {
	index: read('js/index.tsx'),
	inlineMove: read('js/inline-move.tsx'),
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
		'Mover button in call controls',
		sources.inlineMove,
		/function MoveModeButton\(/,
	],
	[
		'Start move from current call',
		sources.inlineMove,
		/function startMoveFromCurrentCall\(/,
	],
	[
		'Move descriptor insertion',
		sources.inlineMove,
		/function insertMoveButton\(/,
	],
	['Tap-to-toggle selection', sources.inlineMove, /next\.has\(userId\)/],
	['VoiceMemberUser row patch', sources.index, /patchVoiceMemberRow/],
	['VoiceUser row patch', sources.index, /patchVoiceUserRow/],
	['Channel row destination patch', sources.index, /patchChannelItemRow/],
	[
		'REC descriptor insertion',
		sources.recorder,
		/function insertRecButton\(/,
	],
	['Monotonic clock calibration', sources.recorder, /recording\.clock/],
	['Ticket CHANNEL_CREATE listener', sources.tickets, /CHANNEL_CREATE/],
	['WebRTC addSink observer', sources.observer, /addSink/],
	['Canvas-drawn names (no HTML names)', sources.renderer, /drawText/],
]
for (const [label, source, pattern] of checks) {
	assert.match(source, pattern, `${label} missing`)
	console.log(`PASS ${label}`)
}

const zipPath = join(root, 'releases/Call-Tools-Plugin-0.2.3.zip')
if (existsSync(zipPath)) {
	console.log(`PASS release zip present: ${zipPath}`)
} else {
	console.log('INFO release zip not built yet (run node scripts/package.mjs)')
}
console.log(
	'Static source checks passed. Android runtime validation is still required.',
)
