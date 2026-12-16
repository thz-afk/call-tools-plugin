import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	NotificationDedupe,
	PresenceTracker,
	speakingIntervalsArray,
	truncateLabel,
} from '../plugins/call-tools/js/pure/timeline.ts'

const ids = {
	one: '123456789012345678',
	two: '223456789012345678',
	three: '323456789012345678',
}

const info = (userId: string) => ({
	userId,
	username: `u${userId}`,
	displayName: `User ${userId}`,
})

test('presence: seed, leave, and rejoin keep separate intervals', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info(ids.one), info(ids.two)])
	tracker.leave(ids.two, 5000)
	tracker.join(info(ids.two), 9000)
	tracker.join(info(ids.three), 12000)
	const list = tracker.list()
	const two = list.find(p => p.userId === ids.two)
	assert.deepEqual(two?.presenceIntervals, [
		{ startMs: 0, endMs: 5000 },
		{ startMs: 9000, endMs: null },
	])
	assert.equal(two?.leftAtMs, null)
	const three = list.find(p => p.userId === ids.three)
	assert.deepEqual(three?.presenceIntervals, [
		{ startMs: 12000, endMs: null },
	])
})

test('presence syncPresent joins newcomers and leaves departures once', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info(ids.one)])
	assert.equal(
		tracker.syncPresent([info(ids.one), info(ids.two)], 1000),
		true,
	)
	assert.equal(
		tracker.syncPresent([info(ids.one), info(ids.two)], 2000),
		false,
	)
	assert.equal(tracker.syncPresent([info(ids.one)], 3000), true)
	const two = tracker.list().find(p => p.userId === ids.two)
	assert.deepEqual(two?.presenceIntervals, [{ startMs: 1000, endMs: 3000 }])
})

test('presence refreshes display names without changing the participant ID or interval', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info(ids.one)])
	assert.equal(
		tracker.syncPresent(
			[
				{
					userId: ids.one,
					username: 'renamed',
					displayName: 'Novo apelido',
				},
			],
			2000,
		),
		true,
	)
	const participant = tracker.list()[0]
	assert.equal(participant.userId, ids.one)
	assert.equal(participant.username, 'renamed')
	assert.equal(participant.displayName, 'Novo apelido')
	assert.deepEqual(participant.presenceIntervals, [
		{ startMs: 0, endMs: null },
	])
})

test('speaking intervals support simultaneous speakers', () => {
	const intervals = speakingIntervalsArray(
		[
			{ userId: ids.one, atMs: 1000, speaking: true },
			{ userId: ids.two, atMs: 1500, speaking: true },
			{ userId: ids.one, atMs: 2000, speaking: false },
			{ userId: ids.two, atMs: 4000, speaking: false },
		],
		5000,
	)
	assert.deepEqual(intervals, [
		{ userId: ids.one, startMs: 1000, endMs: 2000 },
		{ userId: ids.two, startMs: 1500, endMs: 4000 },
	])
})

test('speaking intervals close open speech at duration', () => {
	const intervals = speakingIntervalsArray(
		[{ userId: ids.one, atMs: 3000, speaking: true }],
		6000,
	)
	assert.deepEqual(intervals, [
		{ userId: ids.one, startMs: 3000, endMs: 6000 },
	])
})

test('ticket dedupe claims once per window', () => {
	const dedupe = new NotificationDedupe(60_000)
	assert.equal(dedupe.claim(ids.one, 0), true)
	assert.equal(dedupe.claim(ids.one, 30_000), false)
	assert.equal(dedupe.claim(ids.two, 30_000), true)
	assert.equal(dedupe.claim(ids.one, 61_000), true)
})

test('truncateLabel only shortens display text', () => {
	assert.equal(truncateLabel('curto'), 'curto')
	const long = 'x'.repeat(60)
	const truncated = truncateLabel(long)
	assert.equal(truncated.length, 40)
	assert.ok(truncated.endsWith('…'))
})

test('malformed or duplicate participant snapshots are rejected atomically', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info(ids.one), info(ids.two)])
	const before = tracker.list()
	assert.equal(
		tracker.syncPresent(
			[info(ids.one), { ...info(ids.one), displayName: 'duplicate ID' }],
			5000,
		),
		false,
	)
	assert.equal(
		tracker.syncPresent(
			[info(ids.one), { ...info(ids.two), userId: 'not-a-snowflake' }],
			5000,
		),
		false,
	)
	assert.deepEqual(tracker.list(), before)
})

test('invalid speaking events and duplicate IDs never create intervals', () => {
	const intervals = speakingIntervalsArray(
		[
			{ userId: ids.one, atMs: 100, speaking: true },
			{ userId: '1e18', atMs: 150, speaking: false } as never,
			{ userId: ids.two, atMs: Number.POSITIVE_INFINITY, speaking: true },
			{ userId: ids.two, atMs: 200, speaking: 'true' as never },
		],
		1000,
	)
	assert.deepEqual(intervals, [
		{ userId: ids.one, startMs: 100, endMs: 1000 },
	])
})

test('ticket dedupe cache stays within its channel-cardinality bound', () => {
	const dedupe = new NotificationDedupe(60_000, 500)
	for (let index = 1; index <= 50; index++) {
		const id = `1${String(index).padStart(17, '0')}`
		assert.equal(dedupe.claim(id, index), true)
	}
	assert.equal(dedupe.size(), 50)
	assert.equal(dedupe.claim('199999999999999999', 100), false)
})
