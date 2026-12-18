import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	matchSoundboardSound,
	normalizeSoundboardSounds,
} from '../plugins/call-tools/js/pure/soundboard.ts'

const guildId = '123456789012345678'

test('normalizes the real Discord Soundboard array shape', () => {
	const sounds = normalizeSoundboardSounds([
		{
			sound_id: '1',
			name: 'quack',
			volume: 1,
			emoji_name: '🦆',
			available: true,
		},
		{
			sound_id: '2',
			name: 'Guild sound',
			guild_id: guildId,
			available: true,
		},
	])
	assert.deepEqual(sounds, [
		{ id: '1', name: 'quack', sourceGuildId: '', available: true },
		{
			id: '2',
			name: 'Guild sound',
			sourceGuildId: guildId,
			available: true,
		},
	])
})

test('normalizes SoundboardStore maps and object maps without trusting map keys', () => {
	const sounds = normalizeSoundboardSounds(
		new Map([
			[
				'attacker-controlled-key',
				{ id: '11', name: 'first', guild_id: guildId },
			],
			['also-not-trusted', { sound_id: '12', name: 'second', guildId }],
		]),
	)
	assert.deepEqual(sounds, [
		{ id: '11', name: 'first', sourceGuildId: guildId, available: true },
		{ id: '12', name: 'second', sourceGuildId: guildId, available: true },
	])

	const objectMap = normalizeSoundboardSounds({
		'11': { sound_id: '11', name: 'first', guild_id: guildId },
		'12': { sound_id: '12', name: 'second' },
	})
	assert.equal(objectMap?.length, 2)
})

test('normalizes default sound guild_id 0 and fills requested guild only when absent', () => {
	assert.equal(
		normalizeSoundboardSounds([
			{ sound_id: '1', name: 'default', guild_id: '0' },
		])?.[0]?.sourceGuildId,
		'',
	)
	assert.equal(
		normalizeSoundboardSounds(
			[{ sound_id: '2', name: 'guild sound' }],
			guildId,
		)?.[0]?.sourceGuildId,
		guildId,
	)
})

test('filters unavailable sounds and rejects malformed IDs, source guilds and names', () => {
	const sounds = normalizeSoundboardSounds([
		{
			sound_id: '3',
			name: 'not boosted',
			guild_id: guildId,
			available: false,
		},
		{ sound_id: '1/../endpoint', name: 'path traversal' },
		{ sound_id: '4', name: 'x'.repeat(129) },
		{ sound_id: '5', name: 'wrong guild', guild_id: 'fake' },
		{ sound_id: '6', name: 'valid' },
	])
	assert.deepEqual(sounds, [
		{ id: '6', name: 'valid', sourceGuildId: '', available: true },
	])
})

test('does not invoke getters and rejects non-plain prototype records', () => {
	let getterCalled = false
	const withGetter = Object.defineProperty({}, 'sound_id', {
		get() {
			getterCalled = true
			return '7'
		},
	})
	assert.deepEqual(normalizeSoundboardSounds([withGetter]), [])
	assert.equal(getterCalled, false)
	assert.equal(
		normalizeSoundboardSounds([
			Object.assign(Object.create({ polluted: true }), {
				sound_id: '8',
				name: 'bad',
			}),
		])?.length,
		0,
	)
})

test('rejects oversized and sparse collections rather than partially loading them', () => {
	const sparse = new Array(1)
	assert.equal(normalizeSoundboardSounds(sparse), null)
	assert.equal(
		normalizeSoundboardSounds(
			new Array(1_501).fill({ sound_id: '1', name: 'x' }),
		),
		null,
	)
})

test('sound selection is bound to the source guild, not merely the sound ID', () => {
	const sounds =
		normalizeSoundboardSounds([
			{
				sound_id: '21',
				name: 'guild sound',
				guild_id: guildId,
				available: true,
			},
			{ sound_id: '22', name: 'default sound', available: true },
		]) ?? []
	assert.equal(
		matchSoundboardSound(sounds, '21', guildId)?.name,
		'guild sound',
	)
	assert.equal(matchSoundboardSound(sounds, '21', ''), null)
	assert.equal(matchSoundboardSound(sounds, '22', guildId), null)
	assert.equal(matchSoundboardSound(sounds, '21/../x', guildId), null)
})
