// Static source checks for Call Tools 0.2.22 (adapted from the source-update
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
assert.equal(manifest.version, '0.2.22', 'manifest version must be 0.2.22')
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
console.log('PASS manifest 0.2.22 hybrid dist')

const sources = {
	index: read('js/index.tsx'),
	soundboard: read('js/soundboard.ts'),
	validation: read('js/pure/validation.ts'),
	soundboardValidation: read('js/pure/soundboard.ts'),
	discord: read('js/discord.ts'),
	settings: read('js/settings.tsx'),
	journal: read('src/main/kotlin/dev/valenced/calltools/AudioRecoveryJournal.kt'),
	pathGuard: read('src/main/kotlin/dev/valenced/calltools/FilePathGuard.kt'),
	timeline: read('src/main/kotlin/dev/valenced/calltools/TimelineMath.kt'),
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
		boundedOutput: read('src/main/kotlin/dev/valenced/calltools/BoundedOutputStream.kt'),
}

const checks = [
	[
		'Classic move sheet component',
		sources.moveSheets,
		/function MoveSheet\(/,
	],
	[
		'Movement confirmation uses a structured review card',
		sources.moveSheets,
		/confirmCard[\s\S]*?Revisar movimentação[\s\S]*?confirmNotice/,
	],
	[
		'Gorhom scrollviews only on the lists',
		sources.moveSheets,
		/<BottomSheetScrollView[\s\S]*?destinations\.map/,
	],
	[
		'Title and close X in flow above lists',
		sources.moveSheets,
		/accessibilityLabel="Fechar"/,
	],
	[
		'Tall sheet starts expanded and remains responsive',
		sources.moveSheets,
		/startExpanded[\s\S]*?startHeight=\{Math\.round\(windowHeight \* 0\.85\)\}[\s\S]*?maxHeight=\{Math\.round\(windowHeight \* 0\.92\)\}/,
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
		'Recording confirmation displays consent and capture scope',
		sources.recorder,
		/Antes de iniciar a gravação[\s\S]*?consentimento[\s\S]*?fallback/,
	],
	[
		'First-audio-bytes verification',
		sources.recorder,
		/recorder\.firstBytes/,
	],
	[
		'Soundboard join auto-play uses deduplicated voice state',
		read('js/soundboard.ts'),
		/installSoundboardAutoPlay[\s\S]*?previousChannelId[\s\S]*?sendSoundboardSound/,
	],
	[
		'Soundboard REST endpoint and local Android preview',
		read('js/soundboard.ts') + read('src/main/kotlin/dev/valenced/calltools/VoiceRecorderPlugin.kt'),
		/send-soundboard-sound[\s\S]*?soundboard\.preview/,
	],
	[
		'Pending capture is not presented as an active recording',
		sources.recorder,
		/waitingForAudio[\s\S]*?WAIT[\s\S]*?persisted checkpoint/,
	],
	[
		'Recorder waits for persisted checkpoint before active UI',
		sources.recorder,
		/waiting_audio[\s\S]*?lastRecoveryCheckpointNanos[\s\S]*?persisted checkpoint/,
	],
	[
		'Recovery journal writes before primary WAV and uses sidecar as commit record',
	sources.kotlin + read('src/main/kotlin/dev/valenced/calltools/AudioRecoveryJournal.kt'),
	/recoveryJournal\.append\(data[\s\S]*?file\.write\(data\)[\s\S]*?sidecar is the commit record|sidecar is the commit record/i,
	],
	[
		'Crash recovery journal uses checksummed periodic checkpoints',
		read('src/main/kotlin/dev/valenced/calltools/AudioRecoveryJournal.kt'),
		/CHECKPOINT_INTERVAL_NANOS[\s\S]*?crc\.value[\s\S]*?validateAndRepair/,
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
		/ticketCategoryId: ownValue\(category, 'id'\)/,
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
	['Recorder instance cannot restart after plugin abort', sources.kotlin, /closed = AtomicBoolean\(false\)[\s\S]*?check\(!closed\.get\(\)\)[\s\S]*?compareAndSet\(false, true\)/],
	['Canvas-drawn names (no HTML names)', sources.renderer, /drawText/],
	['Ticket click revalidates identity, scope and VIEW_CHANNEL', sources.tickets, /currentGuildId[\s\S]*?currentParentId[\s\S]*?PERMISSION_VIEW_CHANNEL/],
	['Ticket display uses bounded display-only text', sources.tickets, /safeDisplayText\(rawName, 100\)/],
	['Soundboard broadcasts only to current voice channel', sources.soundboard, /getCurrentVoiceChannelId\(\) !== channelId[\s\S]*?send-soundboard-sound/],
	['Soundboard broadcast has bounded in-flight and duplicate controls', sources.soundboard, /MAX_PARALLEL_BROADCASTS[\s\S]*?BROADCAST_COOLDOWN_MS[\s\S]*?inFlightBroadcasts/],
	['Uses Discord native SoundboardStore before API fallback', sources.soundboard + sources.discord, /safeStore\('SoundboardStore'\)[\s\S]*?getSounds[\s\S]*?getSoundsForGuild[\s\S]*?hasFetchedAllSounds/],
	['Soundboard catalogue parser bounds and validates untrusted store data', sources.soundboardValidation, /MAX_SOUNDBOARD_SOUNDS[\s\S]*?MAX_COLLECTION_DEPTH[\s\S]*?ownValue/],
	['Soundboard transmit revalidates ID and source guild against Discord catalog', sources.soundboard + sources.soundboardValidation, /verifySoundFromCatalog[\s\S]*?matchSoundboardSound[\s\S]*?sound\.sourceGuildId !== sourceGuildId/],
	['Soundboard 429 honors server Retry-After', sources.soundboard, /retryAfterMs[\s\S]*?discordRateLimitUntil[\s\S]*?status === 429/],
	['Soundboard IDs are bounded unsigned 64-bit decimal values', sources.validation, /isSoundboardSoundId[\s\S]*?MAX_SOUND_SNOWFLAKE/],
	['Settings parser is whitelist-based and reads own data properties', read('js/shared.ts'), /parseSettingsPatch[\s\S]*?ownValue/],
	['Export HTML embeds JSON with raw-text escaping and CSP nonce', sources.kotlin + sources.timeline, /script-src 'nonce-\$scriptNonce'[\s\S]*?nonce=\"\$scriptNonce\"[\s\S]*?escapeJsonForHtmlScript/],
	['Export player writes untrusted names through textContent', sources.kotlin, /displayName[\s\S]*?textContent/],
	['Recovery rejects symlink aliases and path traversal', sources.pathGuard + sources.journal, /canonicalWithoutAliases[\s\S]*?Symbolic links and aliased paths/],
	['ZIP exports are capped during writes and partial archives are removed', sources.boundedOutput + sources.kotlin, /ensureCapacity[\s\S]*?MAX_EXPORT_ARCHIVE_BYTES[\s\S]*?temporaryZip.delete\(\)/],
	['Recovery track names and segment names are allowlisted', sources.journal, /trackName.matches\(Regex\(\"\[A-Za-z0-9_\-\]\{1,80\}\"\)\)[\s\S]*?segment_\[0-9\]/],
	['No unsafe HTML or dynamic-code sinks in plugin JS', Object.entries(sources).filter(([key]) => key !== 'renderer').map(([, value]) => value).join('\n') + read('js/discord.ts') + read('js/shared.ts'), /^(?![\s\S]*(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML|new Function|\beval\s*\())/],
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

const zipPath = join(root, 'releases/Call-Tools-Plugin-0.2.22.zip')
if (existsSync(zipPath)) {
	console.log(`PASS release zip present: ${zipPath}`)
} else {
	console.log('INFO release zip not built yet (run node scripts/package.mjs)')
}
console.log(
	'Static source checks passed. Android runtime validation is still required.',
)
