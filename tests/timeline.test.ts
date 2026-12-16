import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	NotificationDedupe,
	PresenceTracker,
	speakingIntervalsArray,
	truncateLabel,
} from '../plugins/call-tools/js/pure/timeline.ts'

const info = (userId: string) => ({
	userId,
	username: `u${userId}`,
	displayName: `User ${userId}`,
})

test('presence: seed, leave, and rejoin keep separate intervals', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info('1'), info('2')])
	tracker.leave('2', 5000)
	tracker.join(info('2'), 9000)
	tracker.join(info('3'), 12000)
	const list = tracker.list()
	const two = list.find(p => p.userId === '2')
	assert.deepEqual(two?.presenceIntervals, [
		{ startMs: 0, endMs: 5000 },
		{ startMs: 9000, endMs: null },
	])
	assert.equal(two?.leftAtMs, null)
	const three = list.find(p => p.userId === '3')
	assert.deepEqual(three?.presenceIntervals, [
		{ startMs: 12000, endMs: null },
	])
})

test('presence syncPresent joins newcomers and leaves departures once', () => {
	const tracker = new PresenceTracker()
	tracker.seed([info('1')])
	assert.equal(tracker.syncPresent([info('1'), info('2')], 1000), true)
	assert.equal(tracker.syncPresent([info('1'), info('2')], 2000), false)
	assert.equal(tracker.syncPresent([info('1')], 3000), true)
	const two = tracker.list().find(p => p.userId === '2')
	assert.deepEqual(two?.presenceIntervals, [{ startMs: 1000, endMs: 3000 }])
})

test('speaking intervals support simultaneous speakers', () => {
	const intervals = speakingIntervalsArray(
		[
			{ userId: '1', atMs: 1000, speaking: true },
			{ userId: '2', atMs: 1500, speaking: true },
			{ userId: '1', atMs: 2000, speaking: false },
			{ userId: '2', atMs: 4000, speaking: false },
		],
		5000,
	)
	assert.deepEqual(intervals, [
		{ userId: '1', startMs: 1000, endMs: 2000 },
		{ userId: '2', startMs: 1500, endMs: 4000 },
	])
})

test('speaking intervals close open speech at duration', () => {
	const intervals = speakingIntervalsArray(
		[{ userId: '1', atMs: 3000, speaking: true }],
		6000,
	)
	assert.deepEqual(intervals, [{ userId: '1', startMs: 3000, endMs: 6000 }])
})

test('ticket dedupe claims once per window', () => {
	const dedupe = new NotificationDedupe(60_000)
	assert.equal(dedupe.claim('chan1', 0), true)
	assert.equal(dedupe.claim('chan1', 30_000), false)
	assert.equal(dedupe.claim('chan2', 30_000), true)
	assert.equal(dedupe.claim('chan1', 61_000), true)
})

test('truncateLabel only shortens display text', () => {
	assert.equal(truncateLabel('curto'), 'curto')
	const long = 'x'.repeat(60)
	const truncated = truncateLabel(long)
	assert.equal(truncated.length, 40)
	assert.ok(truncated.endsWith('…'))
})
