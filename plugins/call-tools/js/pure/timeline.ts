import {
	copyBoundedArray,
	isDiscordSnowflake,
	isRecord,
	ownValue,
} from './validation.ts'

const MAX_TRACKED_PARTICIPANTS = 10_000
const MAX_SPEAKING_EVENTS = 100_000
const MAX_PRESENCE_INTERVALS_PER_USER = 1_000

export interface SpeakingEventInput {
	userId: string
	atMs: number
	speaking: boolean
}

export interface SpeakingInterval {
	userId: string
	startMs: number
	endMs: number
}

/** Builds bounded speaking intervals from validated Discord transitions. */
export function speakingIntervals(
	events: SpeakingEventInput[],
	durationMs: number,
): Map<string, Array<[number, number]>> {
	const result = new Map<string, Array<[number, number]>>()
	const eventSnapshot = copyBoundedArray(events, MAX_SPEAKING_EVENTS)
	if (
		eventSnapshot === null ||
		!Number.isFinite(durationMs) ||
		durationMs < 0
	)
		return result
	const validated: SpeakingEventInput[] = []
	for (const raw of eventSnapshot) {
		if (!isRecord(raw)) continue
		const userId = ownValue(raw, 'userId')
		const speaking = ownValue(raw, 'speaking')
		const atMs = ownValue(raw, 'atMs')
		if (
			!isDiscordSnowflake(userId) ||
			typeof speaking !== 'boolean' ||
			typeof atMs !== 'number' ||
			!Number.isFinite(atMs) ||
			atMs < 0 ||
			atMs > durationMs
		)
			continue
		validated.push({ userId, speaking, atMs })
	}
	const sorted = validated.sort((a, b) => a.atMs - b.atMs)
	const open = new Map<string, number>()
	const push = (userId: string, start: number, end: number) => {
		if (end <= start) return
		const list = result.get(userId) ?? []
		list.push([start, end])
		result.set(userId, list)
	}
	for (const event of sorted) {
		if (event.speaking) {
			if (!open.has(event.userId)) open.set(event.userId, event.atMs)
		} else {
			const start = open.get(event.userId)
			if (start !== undefined) {
				push(event.userId, start, Math.min(event.atMs, durationMs))
				open.delete(event.userId)
			}
		}
	}
	for (const [userId, start] of open) push(userId, start, durationMs)
	return result
}

export function speakingIntervalsArray(
	events: SpeakingEventInput[],
	durationMs: number,
): SpeakingInterval[] {
	const out: SpeakingInterval[] = []
	for (const [userId, ranges] of speakingIntervals(events, durationMs)) {
		for (const [startMs, endMs] of ranges)
			out.push({ userId, startMs, endMs })
	}
	return out.sort((a, b) => a.startMs - b.startMs)
}

export interface PresenceInterval {
	startMs: number
	endMs: number | null
}

export interface ParticipantInfo {
	userId: string
	username: string
	displayName: string
}

export interface ParticipantRecord extends ParticipantInfo {
	presenceIntervals: PresenceInterval[]
	joinedAtMs: number | null
	leftAtMs: number | null
	present: boolean
}

/**
 * Tracks who is in the call over the recording timeline. Pure state machine fed
 * by snapshots; join/leave transitions become presence intervals. Rejoining
 * appends a new interval instead of erasing history.
 */
export class PresenceTracker {
	private readonly participants = new Map<string, ParticipantRecord>()

	private parseInfo(value: unknown): ParticipantInfo | null {
		if (!isRecord(value)) return null
		const userId = ownValue(value, 'userId')
		const username = ownValue(value, 'username')
		const displayName = ownValue(value, 'displayName')
		if (
			!isDiscordSnowflake(userId) ||
			typeof username !== 'string' ||
			typeof displayName !== 'string' ||
			username.length > 256 ||
			displayName.length > 256
		)
			return null
		return { userId, username, displayName }
	}

	private ensure(info: ParticipantInfo): ParticipantRecord {
		let record = this.participants.get(info.userId)
		if (!record) {
			if (this.participants.size >= MAX_TRACKED_PARTICIPANTS) {
				throw new Error('Limite de participantes da timeline atingido.')
			}
			record = {
				userId: info.userId,
				username: info.username,
				displayName: info.displayName,
				presenceIntervals: [],
				joinedAtMs: null,
				leftAtMs: null,
				present: false,
			}
			this.participants.set(info.userId, record)
		} else {
			// User ID remains immutable; names are mutable display metadata.
			record.username = info.username
			record.displayName = info.displayName
		}
		return record
	}

	seed(infos: ParticipantInfo[]) {
		const snapshot = copyBoundedArray(infos, MAX_TRACKED_PARTICIPANTS)
		if (snapshot === null)
			throw new Error(
				'Snapshot de participantes inválido ou excessivamente grande.',
			)
		const validated: ParticipantInfo[] = []
		const seen = new Set<string>()
		for (const item of snapshot) {
			const info = this.parseInfo(item)
			if (!info || seen.has(info.userId))
				throw new Error(
					'Snapshot contém participante inválido ou duplicado.',
				)
			seen.add(info.userId)
			validated.push(info)
		}
		for (const info of validated) {
			const record = this.ensure(info)
			record.present = true
			record.joinedAtMs = 0
			record.leftAtMs = null
			record.presenceIntervals = [{ startMs: 0, endMs: null }]
		}
	}

	join(infoInput: ParticipantInfo, atMs: number) {
		const info = this.parseInfo(infoInput)
		if (!info || !Number.isFinite(atMs) || atMs < 0) return false
		const record = this.ensure(info)
		if (record.present) return false
		if (record.presenceIntervals.length >= MAX_PRESENCE_INTERVALS_PER_USER)
			return false
		record.present = true
		record.leftAtMs = null
		if (record.joinedAtMs === null) record.joinedAtMs = atMs
		record.presenceIntervals.push({ startMs: atMs, endMs: null })
		return true
	}

	leave(userId: string, atMs: number) {
		if (!isDiscordSnowflake(userId) || !Number.isFinite(atMs) || atMs < 0)
			return false
		const record = this.participants.get(userId)
		if (!record?.present) return false
		record.present = false
		record.leftAtMs = atMs
		const current =
			record.presenceIntervals[record.presenceIntervals.length - 1]
		if (current && current.endMs === null) current.endMs = atMs
		return true
	}

	/** A malformed snapshot is ignored atomically: it cannot mark every user as having left. */
	syncPresent(infos: ParticipantInfo[], atMs: number): boolean {
		const snapshot = copyBoundedArray(infos, MAX_TRACKED_PARTICIPANTS)
		if (snapshot === null || !Number.isFinite(atMs) || atMs < 0)
			return false
		const validated: ParticipantInfo[] = []
		const nowPresent = new Set<string>()
		for (const item of snapshot) {
			const info = this.parseInfo(item)
			if (!info || nowPresent.has(info.userId)) return false
			nowPresent.add(info.userId)
			validated.push(info)
		}
		if (
			this.participants.size +
				validated.filter(i => !this.participants.has(i.userId)).length >
			MAX_TRACKED_PARTICIPANTS
		)
			return false
		let changed = false
		for (const info of validated) {
			const previous = this.participants.get(info.userId)
			const nameChanged =
				!!previous &&
				(previous.username !== info.username ||
					previous.displayName !== info.displayName)
			const record = this.ensure(info)
			if (nameChanged) changed = true
			if (!record.present && this.join(info, atMs)) changed = true
		}
		for (const record of this.participants.values()) {
			if (record.present && !nowPresent.has(record.userId)) {
				this.leave(record.userId, atMs)
				changed = true
			}
		}
		return changed
	}

	list(): ParticipantRecord[] {
		return [...this.participants.values()].map(record => ({
			...record,
			presenceIntervals: record.presenceIntervals.map(i => ({ ...i })),
		}))
	}

	presentIds(): string[] {
		return [...this.participants.values()]
			.filter(p => p.present)
			.map(p => p.userId)
	}
}

/** Display-only truncation for notification labels. */
export function truncateLabel(name: string, maxLength = 40): string {
	const trimmed = name.slice(0, 256).trim()
	const display = trimmed.replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of control/bidi characters
		/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g,
		'',
	)
	if (display.length <= maxLength) return display
	return `${display.slice(0, Math.max(1, maxLength - 1))}…`
}

/**
 * Deduplicates ticket notifications. A category has a documented Discord
 * cap of 50 child channels, so the cache is bounded to that cardinality.
 */
export class NotificationDedupe {
	private readonly seen = new Map<string, number>()
	private readonly windowMs: number
	private readonly maxEntries: number

	constructor(windowMs = 60_000, maxEntries = 50) {
		this.windowMs =
			Number.isFinite(windowMs) && windowMs > 0
				? Math.min(windowMs, 600_000)
				: 60_000
		this.maxEntries =
			Number.isInteger(maxEntries) && maxEntries > 0
				? Math.min(maxEntries, 50)
				: 50
	}

	claim(id: string, nowMs: number): boolean {
		if (!isDiscordSnowflake(id) || !Number.isFinite(nowMs) || nowMs < 0)
			return false
		for (const [key, stamp] of this.seen) {
			if (nowMs < stamp || nowMs - stamp > this.windowMs)
				this.seen.delete(key)
		}
		if (this.seen.has(id) || this.seen.size >= this.maxEntries) return false
		this.seen.set(id, nowMs)
		return true
	}

	size(): number {
		return this.seen.size
	}
}
