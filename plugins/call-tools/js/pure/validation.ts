/**
 * Runtime boundary helpers. TypeScript types are intentionally not used as
 * evidence that data received from Discord, storage or native IPC is valid.
 */
export const MAX_DISCORD_ID_LENGTH = 20
export const MAX_DISCORD_ID_MIN_LENGTH = 17
export const MAX_DISPLAY_SOURCE_LENGTH = 256
const MAX_DISCORD_SNOWFLAKE = '18446744073709551615'
const MAX_SOUND_SNOWFLAKE = '18446744073709551615'

export function isDiscordSnowflake(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length >= MAX_DISCORD_ID_MIN_LENGTH &&
		value.length <= MAX_DISCORD_ID_LENGTH &&
		/^[1-9][0-9]+$/.test(value) &&
		(value.length < MAX_DISCORD_ID_LENGTH || value <= MAX_DISCORD_SNOWFLAKE)
	)
}

/** Soundboard IDs are snowflakes too, but default sounds can be shorter than 17 digits. */
export function isSoundboardSoundId(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^[1-9][0-9]{0,19}$/.test(value) &&
		(value.length < 20 || value <= MAX_SOUND_SNOWFLAKE)
	)
}

const BLOCKED_HOST_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Hermes-safe own-property check without relying on ES2022 Object.hasOwn. */
export function hasOwn(target: object, key: PropertyKey): boolean {
	// biome-ignore lint/suspicious/noPrototypeBuiltins: Hermes compatibility for environments without Object.hasOwn
	return Object.prototype.hasOwnProperty.call(target, key)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	try {
		const prototype = Object.getPrototypeOf(value)
		return prototype === Object.prototype || prototype === null
	} catch {
		return false
	}
}

export function ownValue(value: unknown, key: string): unknown {
	if (typeof value !== 'object' || value === null) return undefined
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, key)
		// Do not invoke attacker-controlled getters while validating a boundary.
		if (!descriptor || !hasOwn(descriptor, 'value')) return undefined
		return descriptor.value
	} catch {
		return undefined
	}
}

/** Finds a known data-method without evaluating an accessor/getter. */
export function readDataMethod(
	value: unknown,
	key: string,
	maxPrototypeDepth = 5,
): ((...args: unknown[]) => unknown) | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	try {
		let current: object | null = value
		for (let depth = 0; current && depth <= maxPrototypeDepth; depth++) {
			const descriptor = Object.getOwnPropertyDescriptor(current, key)
			if (descriptor) {
				return hasOwn(descriptor, 'value') &&
					typeof descriptor.value === 'function'
					? (descriptor.value as (...args: unknown[]) => unknown)
					: undefined
			}
			current = Object.getPrototypeOf(current) as object | null
		}
	} catch {
		return undefined
	}
	return undefined
}

export function callDataMethod(
	value: unknown,
	key: string,
	args: unknown[] = [],
): unknown {
	const method = readDataMethod(value, key)
	if (!method) return undefined
	return Reflect.apply(method, value, args)
}

/**
 * Reads a named property from a trusted Discord/Valenced/React host object or
 * function (supporting Proxies, ES module getters and class prototypes) inside
 * a try/catch boundary. Returned values must still be validated by the caller.
 */
export function hostProp(value: unknown, key: string): unknown {
	if (
		(typeof value !== 'object' && typeof value !== 'function') ||
		value === null ||
		BLOCKED_HOST_KEYS.has(key)
	)
		return undefined
	try {
		return (value as Record<string, unknown>)[key]
	} catch {
		return undefined
	}
}

export function readHostMethod(
	value: unknown,
	key: string,
): ((...args: unknown[]) => unknown) | undefined {
	const fn = hostProp(value, key)
	return typeof fn === 'function'
		? (fn as (...args: unknown[]) => unknown)
		: undefined
}

export function callHostMethod(
	value: unknown,
	key: string,
	args: unknown[] = [],
): unknown {
	const method = readHostMethod(value, key)
	if (!method) return undefined
	return Reflect.apply(method, value, args)
}

/** Copies a bounded ordinary array without invoking accessors or custom iterators. */
export function copyBoundedArray(
	value: unknown,
	maxLength: number,
): unknown[] | null {
	if (!Array.isArray(value) || !Number.isInteger(maxLength) || maxLength < 0)
		return null
	try {
		if (Object.getPrototypeOf(value) !== Array.prototype) return null
		const length = value.length
		if (!Number.isSafeInteger(length) || length < 0 || length > maxLength)
			return null
		const result: unknown[] = []
		for (let index = 0; index < length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(
				value,
				String(index),
			)
			if (!descriptor || !hasOwn(descriptor, 'value')) return null
			result.push(descriptor.value)
		}
		return result
	} catch {
		return null
	}
}

/**
 * Builds the exact manual command. Free-form text is not accepted by this
 * grammar, so a reason cannot alter the command's argument structure.
 */
export function buildWarnCommand(userId: unknown): string | null {
	if (!isDiscordSnowflake(userId)) return null
	return `s!warn ${userId}`
}

const DISPLAY_FORMATTING =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of control/bidi characters
	/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const DISPLAY_FORMATTING_TEST =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of control/bidi characters
	/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/

export interface DisplayTextAnalysis {
	/** Original bounded value; never use it as an identity key. */
	original: string
	/** Display-only projection with dangerous controls removed. */
	display: string
	hasHiddenFormatting: boolean
	wasTruncated: boolean
}

/**
 * Keeps a bounded original value separately from its display projection.
 * This is not UTS #39 confusable detection and does not normalize identity.
 */
export function analyzeDisplayText(
	value: unknown,
	maxLength = 80,
	maxSourceLength = MAX_DISPLAY_SOURCE_LENGTH,
): DisplayTextAnalysis {
	if (typeof value !== 'string') {
		return {
			original: '',
			display: '',
			hasHiddenFormatting: false,
			wasTruncated: false,
		}
	}
	const sourceLimit = Number.isInteger(maxSourceLength)
		? Math.max(0, Math.min(MAX_DISPLAY_SOURCE_LENGTH, maxSourceLength))
		: MAX_DISPLAY_SOURCE_LENGTH
	const outputLimit = Number.isInteger(maxLength)
		? Math.max(0, Math.min(MAX_DISPLAY_SOURCE_LENGTH, maxLength))
		: 80
	const original = value.slice(0, sourceLimit)
	const visible = original.replace(DISPLAY_FORMATTING, '')
	return {
		original,
		display: visible.slice(0, outputLimit),
		hasHiddenFormatting: DISPLAY_FORMATTING_TEST.test(original),
		wasTruncated:
			value.length > original.length || visible.length > outputLimit,
	}
}

/** Display-only sanitization; callers needing evidence should use analyzer. */
export function safeDisplayText(value: unknown, maxLength = 80): string {
	return analyzeDisplayText(value, maxLength).display
}

/** Only the exact Discord avatar CDN path forms used by this plugin are accepted. */
export function isAllowedDiscordImageUrl(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 512) return false
	if (/\s|[%\\]|@|#/.test(value)) return false
	return (
		/^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/avatars\/[1-9][0-9]{16,19}\/[A-Za-z0-9_]{1,128}\.(?:png|webp|gif)(?:\?size=[1-9][0-9]{0,3})?$/.test(
			value,
		) ||
		/^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/embed\/avatars\/[0-9]{1,2}\.png$/.test(
			value,
		)
	)
}

/** Runtime shape check for descriptors received from Discord's host hook. */
export function isBoundedControlButtonList(
	value: unknown,
	maxLength = 64,
): value is Array<Record<string, unknown>> {
	const buttons = copyBoundedArray(value, maxLength)
	if (!buttons) return false
	try {
		for (let index = 0; index < buttons.length; index++) {
			const descriptor = buttons[index]
			if (!isRecord(descriptor) || Object.keys(descriptor).length > 32)
				return false
			for (const property of Object.keys(descriptor)) {
				if (
					property === '__proto__' ||
					property === 'constructor' ||
					property === 'prototype'
				)
					return false
				const propertyDescriptor = Object.getOwnPropertyDescriptor(
					descriptor,
					property,
				)
				if (
					!propertyDescriptor ||
					propertyDescriptor.get !== undefined ||
					propertyDescriptor.set !== undefined
				)
					return false
			}
			const key = ownValue(descriptor, 'key')
			if (typeof key !== 'string' || key.length === 0 || key.length > 80)
				return false
			for (const field of ['width', 'height'] as const) {
				const coordinate = ownValue(descriptor, field)
				if (
					coordinate !== undefined &&
					(typeof coordinate !== 'number' ||
						!Number.isFinite(coordinate) ||
						coordinate < 0 ||
						coordinate > 1000)
				)
					return false
			}
			for (const field of ['x', 'y'] as const) {
				const coordinate = ownValue(descriptor, field)
				if (
					coordinate !== undefined &&
					(typeof coordinate !== 'number' ||
						!Number.isFinite(coordinate) ||
						Math.abs(coordinate) > 10_000)
				)
					return false
			}
			const type = ownValue(descriptor, 'type')
			if (
				type !== undefined &&
				(typeof type !== 'string' || type.length > 48)
			)
				return false
			const render = ownValue(descriptor, 'render')
			if (render !== undefined && typeof render !== 'function')
				return false
		}
		return true
	} catch {
		return false
	}
}

/**
 * Host-compatible bounded snapshot for Discord's control-button array.
 * Tolerates host class prototypes/React render wrappers while enforcing length,
 * finite coordinates and prototype-control key exclusion.
 */
export function snapshotHostControlButtons(
	value: unknown,
	maxLength = 64,
): Array<Record<string, unknown>> | null {
	if (!Array.isArray(value) || !Number.isInteger(maxLength) || maxLength < 0)
		return null
	try {
		const length = value.length
		if (!Number.isSafeInteger(length) || length < 0 || length > maxLength)
			return null
		const result: Array<Record<string, unknown>> = []
		for (let index = 0; index < length; index++) {
			const item = value[index]
			if (!item || typeof item !== 'object' || Array.isArray(item))
				return null
			for (const forbidden of BLOCKED_HOST_KEYS) {
				if (hasOwn(item, forbidden)) return null
			}
			const key = hostProp(item, 'key')
			if (
				key !== undefined &&
				(typeof key !== 'string' || key.length > 80)
			)
				return null
			for (const field of ['width', 'height'] as const) {
				const coordinate = hostProp(item, field)
				if (
					coordinate !== undefined &&
					coordinate !== null &&
					(typeof coordinate !== 'number' ||
						!Number.isFinite(coordinate) ||
						coordinate < 0 ||
						coordinate > 1000)
				)
					return null
			}
			for (const field of ['x', 'y'] as const) {
				const coordinate = hostProp(item, field)
				if (
					coordinate !== undefined &&
					coordinate !== null &&
					(typeof coordinate !== 'number' ||
						!Number.isFinite(coordinate) ||
						Math.abs(coordinate) > 10_000)
				)
					return null
			}
			result.push(item as Record<string, unknown>)
		}
		return result
	} catch {
		return null
	}
}

export function cloneControlButtonWithX<T extends Record<string, unknown>>(
	button: T,
	x: number,
): T {
	const clone: Record<string, unknown> = {}
	for (const key of Object.keys(button).slice(0, 64)) {
		if (!BLOCKED_HOST_KEYS.has(key)) clone[key] = hostProp(button, key)
	}
	clone.x = x
	return clone as T
}
