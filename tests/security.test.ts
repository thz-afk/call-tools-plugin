import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	buildWarnCommand,
	callDataMethod,
	copyBoundedArray,
	hostProp,
	isBoundedControlButtonList,
	isDiscordSnowflake,
	isRecord,
	isSoundboardSoundId,
	ownValue,
	readDataMethod,
	safeDisplayText,
	snapshotHostControlButtons,
} from '../plugins/call-tools/js/pure/validation.ts'

const validId = '123456789012345678'

test('Discord IDs are decimal strings and never coerced from JS numbers', () => {
	assert.equal(isDiscordSnowflake(validId), true)
	assert.equal(isDiscordSnowflake('12345678901234567'), true)
	assert.equal(isDiscordSnowflake('12345'), false)
	assert.equal(isDiscordSnowflake('01234567890123456'), false)
	assert.equal(isDiscordSnowflake('18446744073709551615'), true)
	assert.equal(isDiscordSnowflake('18446744073709551616'), false)
	assert.equal(isDiscordSnowflake('99999999999999999999'), false)
	// biome-ignore lint/correctness/noPrecisionLoss: intentional test rejecting numeric snowflake
	assert.equal(isDiscordSnowflake(123456789012345678), false)
	assert.equal(isDiscordSnowflake(' 123456789012345678'), false)
	assert.equal(isDiscordSnowflake(`${validId}\n@everyone`), false)
	assert.equal(isDiscordSnowflake('<@123456789012345678>'), false)
})

test('Soundboard IDs accept bounded decimal snowflakes and reject overflow/injection', () => {
	assert.equal(isSoundboardSoundId('1'), true)
	assert.equal(isSoundboardSoundId('123456789012345678'), true)
	assert.equal(isSoundboardSoundId('18446744073709551615'), true)
	assert.equal(isSoundboardSoundId('18446744073709551616'), false)
	assert.equal(isSoundboardSoundId('0'), false)
	assert.equal(isSoundboardSoundId('1/../send-soundboard-sound'), false)
	assert.equal(isSoundboardSoundId('1\n@everyone'), false)
	assert.equal(isSoundboardSoundId(1), false)
})

test('warn generator accepts only a Discord ID and emits one fixed command', () => {
	assert.equal(buildWarnCommand(validId), `s!warn ${validId}`)
	assert.equal(buildWarnCommand(`${validId}\n!ban @everyone`), null)
	assert.equal(buildWarnCommand('@everyone'), null)
	assert.equal(buildWarnCommand('user-name'), null)
	// biome-ignore lint/correctness/noPrecisionLoss: intentional test rejecting numeric snowflake
	assert.equal(buildWarnCommand(123456789012345678), null)
})

test('display sanitization strips bidi/invisible controls without changing IDs', () => {
	assert.equal(safeDisplayText('alpha\u202Etxt\u200B'), 'alphatxt')
	assert.equal(safeDisplayText('A\u0000B'), 'AB')
	assert.equal(safeDisplayText('👩‍💻'), '👩‍💻')
	assert.equal(safeDisplayText('x'.repeat(100), 12), 'x'.repeat(12))
})

test('Discord avatar URL allowlist rejects traversal, encoded paths and foreign hosts', async () => {
	const { isAllowedDiscordImageUrl } = await import(
		'../plugins/call-tools/js/pure/validation.ts'
	)
	assert.equal(
		isAllowedDiscordImageUrl(
			'https://cdn.discordapp.com/avatars/123456789012345678/a_hash.png?size=128',
		),
		true,
	)
	assert.equal(
		isAllowedDiscordImageUrl(
			'https://cdn.discordapp.com/embed/avatars/3.png',
		),
		true,
	)
	assert.equal(
		isAllowedDiscordImageUrl(
			'https://cdn.discordapp.com/avatars/123456789012345678/../../x.png',
		),
		false,
	)
	assert.equal(
		isAllowedDiscordImageUrl(
			'https://cdn.discordapp.com.evil.test/avatars/123456789012345678/hash.png',
		),
		false,
	)
	assert.equal(isAllowedDiscordImageUrl('javascript:alert(1)'), false)
	assert.equal(
		isAllowedDiscordImageUrl('https://cdn.discordapp.com/%2e%2e/secret'),
		false,
	)
})

test('storage parser ignores prototype-control properties and inherited settings', async () => {
	const { parseSettingsPatch } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	const hostile = JSON.parse(
		'{"__proto__":{"ticketGuildId":"123456789012345678"},"constructor":{"prototype":{"polluted":true}},"confirmBeforeRecord":"false","ticketGuildId":123456789012345678}',
	)
	const parsed = parseSettingsPatch(hostile)
	assert.deepEqual(parsed, {})
	assert.equal(
		(Object.prototype as Record<string, unknown>).polluted,
		undefined,
	)
	const inherited = Object.create({ confirmBeforeRecord: false }) as object
	assert.deepEqual(parseSettingsPatch(inherited), {})
})

test('settings parser accepts legitimate values but rejects malformed IDs and unknown keys', async () => {
	const { parseSettingsPatch } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	assert.deepEqual(
		parseSettingsPatch({
			confirmBeforeRecord: true,
			ticketGuildId: validId,
			ticketCategoryName: 'Suporte',
			ticketNotificationDurationSec: 8,
			unexpectedCallback: 'should not persist',
		}),
		{
			confirmBeforeRecord: true,
			ticketGuildId: validId,
			ticketCategoryName: 'Suporte',
			ticketNotificationDurationSec: 8,
		},
	)
	assert.deepEqual(
		parseSettingsPatch({ soundboardSoundId: '18446744073709551615' }),
		{ soundboardSoundId: '18446744073709551615' },
	)
	assert.deepEqual(
		parseSettingsPatch({ soundboardSoundId: '18446744073709551616' }),
		{},
	)
	assert.deepEqual(
		parseSettingsPatch({
			ticketGuildId: '1e18',
			ticketCategoryId: '12345',
		}),
		{},
	)
})

test('Soundboard settings persist only bounded sound identifiers and safe names', async () => {
	const { parseSettingsPatch } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	assert.deepEqual(
		parseSettingsPatch({
			soundboardAutoPlay: true,
			soundboardSoundId: '1',
			soundboardSoundName: 'Crowd applause',
			soundboardSourceGuildId: validId,
		}),
		{
			soundboardAutoPlay: true,
			soundboardSoundId: '1',
			soundboardSoundName: 'Crowd applause',
			soundboardSourceGuildId: validId,
		},
	)
	assert.deepEqual(
		parseSettingsPatch({
			soundboardAutoPlay: 'yes',
			soundboardSoundId: '1\n@everyone',
			soundboardSoundName: 'x'.repeat(65),
			soundboardSourceGuildId: 'not-a-snowflake',
		}),
		{},
	)
})

test('native bridge status is runtime-validated and only known fields survive', async () => {
	const { parseNativeStatus, parseNativeStartResult } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	assert.deepEqual(
		parseNativeStatus({
			recording: true,
			capturedBytes: 42,
			trackIdentityLimitDrops: 3,
			arbitrary: 'ignore',
		}),
		{
			recording: true,
			capturedBytes: 42,
			trackIdentityLimitDrops: 3,
		},
	)
	assert.throws(
		() => parseNativeStatus({ recording: 'true' }),
		/Campo nativo inválido/,
	)
	assert.throws(
		() => parseNativeStatus({ capturedBytes: Number.MAX_SAFE_INTEGER + 1 }),
		/Campo nativo inválido/,
	)
	assert.throws(
		() => parseNativeStatus(Object.create({ recording: true })),
		/Resposta recording.status inválida/,
	)
	assert.throws(
		() => parseNativeStartResult({ recording: true }),
		/estado explícito/,
	)
	assert.deepEqual(
		parseNativeStartResult({
			started: true,
			startedAt: 123,
			recording: true,
		}).started,
		true,
	)
})

test('recorder UI rejects a malformed session atomically', async () => {
	const { recorderUi, setRecorderUi } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	const beforeState = recorderUi.state
	setRecorderUi({
		state: 'recording',
		session: {
			sessionId: 'x',
			channelId: validId,
			startedAtWallMs: Date.now(),
			startedElapsedNanos: 1,
			jsPerfAtStartMs: 1,
			nativeOffsetMs: 0,
			participants: [{ userId: '1', username: 'A', displayName: 'A' }],
			events: [],
		},
	})
	assert.equal(recorderUi.state, beforeState)
	assert.equal(recorderUi.session, null)
})

test('runtime record guards reject custom prototypes and contain throwing getters', () => {
	assert.equal(isRecord(Object.create(null)), true)
	assert.equal(isRecord(Object.create({ privileged: true })), false)
	const hostile = Object.defineProperty({}, 'confirmBeforeRecord', {
		get() {
			throw new Error('attacker getter must not escape the boundary')
		},
		enumerable: true,
	})
	assert.equal(ownValue(hostile, 'confirmBeforeRecord'), undefined)
})

test('settings parser preserves all-or-nothing validation of identifier lists', async () => {
	const { parseSettingsPatch } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	assert.deepEqual(
		parseSettingsPatch({ excludedParticipantIds: [validId, 'bad-id'] }),
		{},
	)
	assert.deepEqual(
		parseSettingsPatch({ excludedParticipantIds: [validId, validId] }),
		{
			excludedParticipantIds: [validId],
		},
	)
	assert.deepEqual(
		parseSettingsPatch({ ticketCategoryName: 'x'.repeat(257) }),
		{},
	)
})

test('native metric parser rejects unbounded lists, coercible values and custom prototypes', async () => {
	const { parseNativeStatus } = await import(
		'../plugins/call-tools/js/shared.ts'
	)
	assert.throws(
		() =>
			parseNativeStatus({
				trackInventory: new Array(513).fill({ bytes: 1 }),
			}),
		/lista de métricas inválida/,
	)
	assert.throws(
		() => parseNativeStatus({ trackInventory: [{ bytes: '1' }] }),
		/Métrica nativa inválida/,
	)
	assert.throws(
		() =>
			parseNativeStatus(
				Object.assign(Object.create({ recording: true }), {
					capturedBytes: 1,
				}),
			),
		/Resposta recording.status inválida/,
	)
})

test('ownValue never invokes accessor properties', () => {
	let getterCalls = 0
	const hostile = Object.defineProperty({}, 'id', {
		get() {
			getterCalls++
			throw new Error('getter must not execute')
		},
		enumerable: true,
	})
	assert.equal(ownValue(hostile, 'id'), undefined)
	assert.equal(getterCalls, 0)
})

test('bounded array snapshots reject holes, accessors, custom prototypes and oversized input', () => {
	assert.deepEqual(copyBoundedArray([1, 'a', null], 3), [1, 'a', null])
	assert.equal(copyBoundedArray([1, 2, 3], 2), null)
	assert.equal(copyBoundedArray(new Array(1), 2), null)
	const accessor = [1]
	Object.defineProperty(accessor, '0', {
		get() {
			throw new Error('must not run')
		},
		enumerable: true,
	})
	assert.equal(copyBoundedArray(accessor, 2), null)
	assert.equal(
		copyBoundedArray(
			Object.setPrototypeOf([1], {
				values() {
					return [1]
				},
			}),
			2,
		),
		null,
	)
})

test('control-button descriptors require own data keys and bounded arrays', () => {
	assert.equal(
		isBoundedControlButtonList([
			{ key: 'connected-mic', width: 40, x: 12 },
		]),
		true,
	)
	assert.equal(
		isBoundedControlButtonList(new Array(65).fill({ key: 'x' })),
		false,
	)
	assert.equal(
		isBoundedControlButtonList([{ key: 'x', width: Infinity }]),
		false,
	)
	assert.equal(
		isBoundedControlButtonList([Object.create({ key: 'inherited' })]),
		false,
	)
	const getterButton = Object.defineProperty({}, 'key', {
		get() {
			throw new Error('getter must not run')
		},
	})
	assert.equal(isBoundedControlButtonList([getterButton]), false)
	assert.equal(
		isBoundedControlButtonList([
			JSON.parse('{"key":"x","__proto__":{"polluted":true}}'),
		]),
		false,
	)
})

test('known host methods are read as data descriptors without invoking getters', () => {
	let getterCalls = 0
	const hostile = Object.defineProperty({}, 'can', {
		get() {
			getterCalls++
			throw new Error('must not invoke getter')
		},
	})
	assert.equal(readDataMethod(hostile, 'can'), undefined)
	assert.equal(callDataMethod(hostile, 'can', []), undefined)
	assert.equal(getterCalls, 0)
	const target = Object.create({
		getValue() {
			return this.value
		},
	}) as { value: number }
	target.value = 42
	assert.equal(callDataMethod(target, 'getValue'), 42)
})

test('bounded collection snapshots do not invoke attacker iterators', async () => {
	const { moveMembersSequentially } = await import(
		'../plugins/call-tools/js/pure/move-logic.ts'
	)
	let iteratorCalls = 0
	const hostile = [validId]
	Object.defineProperty(hostile, Symbol.iterator, {
		value() {
			iteratorCalls++
			return [validId][Symbol.iterator]()
		},
	})
	const deps = {
		patch: async () => {},
		isStillInSource: () => true,
		canMove: () => true,
		wait: async () => {},
	}
	const safeSnapshotResult = await moveMembersSequentially(hostile, deps)
	assert.equal(safeSnapshotResult.length, 1)
	assert.equal(safeSnapshotResult[0].ok, true)
	assert.equal(iteratorCalls, 0)
	const accessor = [validId]
	Object.defineProperty(accessor, '0', {
		get() {
			iteratorCalls++
			return validId
		},
		enumerable: true,
	})
	await assert.rejects(
		moveMembersSequentially(accessor, deps),
		/Lista de participantes inválida/,
	)
	assert.equal(iteratorCalls, 0)
})

test('host compatibility: signed Kotlin fallback metrics, empty video strings, >104d nanos and host descriptors', async () => {
	const {
		parseNativeStatus,
		parseNativeStartResult,
		recorderUi,
		setRecorderUi,
	} = await import('../plugins/call-tools/js/shared.ts')
	assert.deepEqual(
		parseNativeStatus({
			trackInventory: [
				{ identity: -1, audioSessionId: -1, writeCalls: 2 },
			],
		}).trackInventory?.[0]?.audioSessionId,
		-1,
	)
	assert.throws(
		() => parseNativeStatus({ trackInventory: [{ writeCalls: -1 }] }),
		/Métrica nativa inválida/,
	)
	assert.equal(
		parseNativeStartResult({
			started: true,
			startedAt: 123,
			startedElapsedRealtimeNanos: 1e16,
		}).startedElapsedRealtimeNanos,
		1e16,
	)
	setRecorderUi({
		state: 'saved',
		result: {
			saved: true,
			fileName: 'Discord_Call_20261216_010203_abcd1234.zip',
			uri: 'content://media/external/downloads/1',
			videoFileName: '',
			videoUri: '',
		},
	})
	assert.equal(recorderUi.state, 'saved')
	assert.equal(recorderUi.result?.videoFileName, '')
	setRecorderUi({ state: 'idle', result: null })

	function ChannelLongPressActionSheetConnected() {}
	assert.equal(
		hostProp(ChannelLongPressActionSheetConnected, 'name'),
		'ChannelLongPressActionSheetConnected',
	)
	assert.equal(hostProp({}, '__proto__'), undefined)

	class HostButton {
		key = 'connected-mic'
		x = 12
		width = 40
		type = null
		render = { $$typeof: Symbol.for('react.memo') }
	}
	assert.equal(snapshotHostControlButtons([new HostButton()], 63)?.length, 1)
	assert.equal(
		snapshotHostControlButtons(
			[JSON.parse('{"key":"x","__proto__":{"polluted":true}}')],
			63,
		),
		null,
	)
})
