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

/** Builds speaking intervals per user from start/stop transitions. */
export function speakingIntervals(
	events: SpeakingEventInput[],
	durationMs: number,
): Map<string, Array<[number, number]>> {
	const sorted = [...events].sort((a, b) => a.atMs - b.atMs)
	const open = new Map<string, number>()
	const result = new Map<string, Array<[number, number]>>()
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

	private ensure(info: ParticipantInfo): ParticipantRecord {
		let record = this.participants.get(info.userId)
		if (!record) {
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
		}
		return record
	}

	seed(infos: ParticipantInfo[]) {
		for (const info of infos) {
			const record = this.ensure(info)
			record.present = true
			record.joinedAtMs = 0
			record.leftAtMs = null
			record.presenceIntervals = [{ startMs: 0, endMs: null }]
		}
	}

	join(info: ParticipantInfo, atMs: number) {
		const record = this.ensure(info)
		if (record.present) return
		record.present = true
		record.leftAtMs = null
		if (record.joinedAtMs === null) record.joinedAtMs = atMs
		record.presenceIntervals.push({ startMs: atMs, endMs: null })
	}

	leave(userId: string, atMs: number) {
		const record = this.participants.get(userId)
		if (!record?.present) return
		record.present = false
		record.leftAtMs = atMs
		const current =
			record.presenceIntervals[record.presenceIntervals.length - 1]
		if (current && current.endMs === null) current.endMs = atMs
	}

	/** Applies a fresh snapshot of present participants. Returns true when membership changed. */
	syncPresent(infos: ParticipantInfo[], atMs: number): boolean {
		let changed = false
		const nowPresent = new Set(infos.map(i => i.userId))
		for (const info of infos) {
			const record = this.ensure(info)
			if (!record.present) {
				this.join(info, atMs)
				changed = true
			}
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

/** Display-only truncation for notification labels. The id is never altered. */
export function truncateLabel(name: string, maxLength = 40): string {
	const trimmed = name.trim()
	if (trimmed.length <= maxLength) return trimmed
	return `${trimmed.slice(0, Math.max(1, maxLength - 1))}…`
}

/** Deduplicates ticket notifications within a time window. */
export class NotificationDedupe {
	private readonly seen = new Map<string, number>()
	private readonly windowMs: number

	constructor(windowMs = 60_000) {
		this.windowMs = windowMs
	}

	/** Returns true the first time an id is seen inside the window. */
	claim(id: string, nowMs: number): boolean {
		for (const [key, stamp] of this.seen) {
			if (nowMs - stamp > this.windowMs) this.seen.delete(key)
		}
		if (this.seen.has(id)) return false
		this.seen.set(id, nowMs)
		return true
	}
}
