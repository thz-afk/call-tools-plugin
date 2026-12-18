import {
	isDiscordSnowflake,
	isSoundboardSoundId,
	ownValue,
	safeDisplayText,
} from './validation.ts'

export interface SoundboardSoundRecord {
	id: string
	name: string
	sourceGuildId: string
	available: boolean
}

export const MAX_SOUNDBOARD_SOUNDS = 1_500
const MAX_COLLECTION_DEPTH = 3

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	try {
		const prototype = Object.getPrototypeOf(value)
		return prototype === Object.prototype || prototype === null
	} catch {
		return false
	}
}

/**
 * Converts Discord's array/object/Map store shapes to a strict, bounded list.
 * It never invokes object getters, custom iterators, or user-supplied methods.
 */
function collectSoundObjects(
	input: unknown,
	output: unknown[],
	depth = 0,
): boolean {
	if (depth > MAX_COLLECTION_DEPTH) return false
	if (Array.isArray(input)) {
		try {
			if (
				Object.getPrototypeOf(input) !== Array.prototype ||
				input.length > MAX_SOUNDBOARD_SOUNDS
			)
				return false
			for (let index = 0; index < input.length; index++) {
				const descriptor = Object.getOwnPropertyDescriptor(
					input,
					String(index),
				)
				if (!descriptor || !Object.hasOwn(descriptor, 'value'))
					return false
				if (output.length >= MAX_SOUNDBOARD_SOUNDS) return false
				output.push(descriptor.value)
			}
			return true
		} catch {
			return false
		}
	}
	if (input instanceof Map) {
		try {
			let valid = true
			Map.prototype.forEach.call(input, (value: unknown) => {
				if (!valid) return
				if (
					output.length >= MAX_SOUNDBOARD_SOUNDS ||
					!collectSoundObjects(value, output, depth + 1)
				)
					valid = false
			})
			return valid
		} catch {
			return false
		}
	}
	if (!isPlainRecord(input)) return false
	const id = ownValue(input, 'sound_id') ?? ownValue(input, 'id')
	if (id !== undefined) {
		if (output.length >= MAX_SOUNDBOARD_SOUNDS) return false
		output.push(input)
		return true
	}
	try {
		const keys = Object.keys(input)
		if (keys.length > MAX_SOUNDBOARD_SOUNDS) return false
		for (const key of keys) {
			if (
				key === '__proto__' ||
				key === 'prototype' ||
				key === 'constructor'
			)
				continue
			const descriptor = Object.getOwnPropertyDescriptor(input, key)
			if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false
			if (!collectSoundObjects(descriptor.value, output, depth + 1))
				return false
		}
		return true
	} catch {
		return false
	}
}

/**
 * Normalizes real SoundboardStore / Discord REST payloads. The name is display
 * data only; sound ID and source guild are the identity used for playback.
 */
export function normalizeSoundboardSounds(
	input: unknown,
	requestedGuildId = '',
): SoundboardSoundRecord[] | null {
	if (requestedGuildId !== '' && !isDiscordSnowflake(requestedGuildId))
		return null
	const body = ownValue(input, 'items') ?? input
	const entries: unknown[] = []
	if (!collectSoundObjects(body, entries)) return null
	const sounds: SoundboardSoundRecord[] = []
	const seen = new Set<string>()
	for (const raw of entries) {
		if (!isPlainRecord(raw)) continue
		const id = ownValue(raw, 'sound_id') ?? ownValue(raw, 'id')
		const name = ownValue(raw, 'name')
		const rawSource =
			ownValue(raw, 'guild_id') ??
			ownValue(raw, 'guildId') ??
			ownValue(raw, 'sourceGuildId') ??
			requestedGuildId
		const source =
			rawSource === '0' || rawSource === 0 || rawSource === null
				? ''
				: rawSource
		const available = ownValue(raw, 'available')
		if (
			!isSoundboardSoundId(id) ||
			typeof name !== 'string' ||
			name.length > 128 ||
			(source !== '' && !isDiscordSnowflake(source)) ||
			(available !== undefined && typeof available !== 'boolean') ||
			available === false ||
			seen.has(id)
		)
			continue
		seen.add(id)
		sounds.push({
			id,
			name: safeDisplayText(name, 64) || `Som ${id}`,
			sourceGuildId: typeof source === 'string' ? source : '',
			available: true,
		})
	}
	return sounds
}

/** Matches the stable sound ID and source guild, never the display name. */
export function matchSoundboardSound(
	sounds: SoundboardSoundRecord[],
	soundId: unknown,
	sourceGuildId: unknown,
): SoundboardSoundRecord | null {
	if (
		!isSoundboardSoundId(soundId) ||
		(sourceGuildId !== '' && !isDiscordSnowflake(sourceGuildId))
	)
		return null
	const sound = sounds.find(item => item.id === soundId)
	if (!sound || !sound.available || sound.sourceGuildId !== sourceGuildId)
		return null
	return sound
}
