import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	moveMembersSequentially,
	retryDelayMs,
} from '../plugins/call-tools/js/pure/move-logic.ts'

const wait = async () => {}

test('moves sequentially and skips members who left the source', async () => {
	const order: string[] = []
	const results = await moveMembersSequentially(['1', '2', '3'], {
		patch: async userId => {
			order.push(userId)
		},
		isStillInSource: userId => userId !== '2',
		wait,
	})
	assert.deepEqual(order, ['1', '3'])
	assert.deepEqual(
		results.map(r => r.ok),
		[true, false, true],
	)
})

test('403 stops the batch without asking Discord again', async () => {
	let calls = 0
	const results = await moveMembersSequentially(['1', '2', '3'], {
		patch: async () => {
			calls++
			throw { status: 403, body: { message: 'Missing Permissions' } }
		},
		isStillInSource: () => true,
		wait,
	})
	assert.equal(calls, 1)
	assert.equal(results.length, 3)
	assert.match(results[1].message, /interrompido/)
})

test('429 waits and retries the same member once', async () => {
	let calls = 0
	let waited = 0
	const results = await moveMembersSequentially(['1'], {
		patch: async () => {
			calls++
			if (calls === 1) throw { status: 429, body: { retry_after: 0.5 } }
		},
		isStillInSource: () => true,
		wait: async ms => {
			waited = ms
		},
	})
	assert.equal(calls, 2)
	assert.equal(waited, 500)
	assert.equal(results[0].ok, true)
})

test('retryDelayMs clamps Discord retry_after values', () => {
	assert.equal(retryDelayMs({ body: { retry_after: 120 } }), 30000)
	assert.equal(retryDelayMs({ body: { retry_after: 0 } }), 250)
	assert.equal(retryDelayMs(new Error('x')), 1000)
})

test('cancelling stops the batch without new requests', async () => {
	let calls = 0
	let cancelled = false
	const results = await moveMembersSequentially(
		['1', '2', '3'],
		{
			patch: async () => {
				calls++
				cancelled = true
			},
			isStillInSource: () => true,
			wait,
		},
		{ isCancelled: () => cancelled },
	)
	assert.equal(calls, 1)
	assert.deepEqual(
		results.map(r => r.ok),
		[true, false, false],
	)
	assert.match(results[1].message, /Cancelado/)
})
