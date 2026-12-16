import assert from 'node:assert/strict'
import test from 'node:test'
import {
	moveMembersSequentially,
	retryDelayMs,
} from '../plugins/call-tools/js/pure/move-logic.ts'

const wait = async () => {}
const ids = {
	one: '123456789012345678',
	two: '223456789012345678',
	three: '323456789012345678',
}

const canMove = () => true

test('moves sequentially and skips members who left the source', async () => {
	const order: string[] = []
	const results = await moveMembersSequentially(
		[ids.one, ids.two, ids.three],
		{
			patch: async userId => {
				order.push(userId)
			},
			isStillInSource: userId => userId !== ids.two,
			canMove,
			wait,
		},
	)
	assert.deepEqual(order, [ids.one, ids.three])
	assert.deepEqual(
		results.map(r => r.ok),
		[true, false, true],
	)
})

test('permission preflight fails closed before the first request', async () => {
	let calls = 0
	const results = await moveMembersSequentially([ids.one, ids.two], {
		patch: async () => {
			calls++
		},
		isStillInSource: () => true,
		canMove: () => false,
		wait,
	})
	assert.equal(calls, 0)
	assert.equal(
		results.every(result => !result.ok),
		true,
	)
	assert.match(results[0].message, /confirmar MOVE_MEMBERS e CONNECT/i)
})

test('403 stops the batch without asking Discord again', async () => {
	let calls = 0
	const results = await moveMembersSequentially(
		[ids.one, ids.two, ids.three],
		{
			patch: async () => {
				calls++
				throw { status: 403, body: { message: 'Missing Permissions' } }
			},
			isStillInSource: () => true,
			canMove,
			wait,
		},
	)
	assert.equal(calls, 1)
	assert.equal(results.length, 3)
	assert.match(results[1].message, /interrompido/)
})

test('429 waits exactly as specified and retries the same member once', async () => {
	let calls = 0
	let waited = -1
	const results = await moveMembersSequentially([ids.one], {
		patch: async () => {
			calls++
			if (calls === 1) throw { status: 429, body: { retry_after: 65.25 } }
		},
		isStillInSource: () => true,
		canMove,
		wait: async ms => {
			waited = ms
		},
	})
	assert.equal(calls, 2)
	assert.equal(waited, 65250)
	assert.equal(results[0].ok, true)
})

test('retryDelayMs has no arbitrary cap, minimum, or guessed fallback', () => {
	assert.equal(retryDelayMs({ body: { retry_after: 120 } }), 120000)
	assert.equal(retryDelayMs({ body: { retry_after: 0 } }), 0)
	assert.equal(retryDelayMs({ headers: { get: () => '2.75' } }), 2750)
	assert.equal(retryDelayMs(new Error('no retry metadata')), undefined)
})

test('429 without a valid Retry-After stops the batch without retrying', async () => {
	const sent: string[] = []
	const results = await moveMembersSequentially([ids.one, ids.two], {
		patch: async userId => {
			sent.push(userId)
			throw { status: 429, body: { message: 'rate limited' } }
		},
		isStillInSource: () => true,
		canMove,
		wait,
	})
	assert.deepEqual(sent, [ids.one])
	assert.match(results[0].message, /sem Retry-After válido/)
	assert.match(results[1].message, /interrompido/)
})

test('permission and source are rechecked after a rate-limit wait', async () => {
	let calls = 0
	let permissionChecks = 0
	const results = await moveMembersSequentially([ids.one, ids.two], {
		patch: async () => {
			calls++
			throw { status: 429, body: { retry_after: 0 } }
		},
		isStillInSource: () => true,
		canMove: () => ++permissionChecks === 1,
		wait,
	})
	assert.equal(calls, 1)
	assert.equal(permissionChecks, 2)
	assert.match(
		results[0].message,
		/[Pp]ermissões não puderam ser confirmadas/,
	)
	assert.match(results[1].message, /Lote interrompido.*permissões/i)
})

test('cancelling during a rate-limit wait prevents the retry', async () => {
	let calls = 0
	let cancelled = false
	const results = await moveMembersSequentially(
		[ids.one, ids.two],
		{
			patch: async () => {
				calls++
				throw { status: 429, body: { retry_after: 1 } }
			},
			isStillInSource: () => true,
			canMove,
			wait: async (_ms, isCancelled) => {
				cancelled = true
				assert.equal(isCancelled?.(), true)
			},
		},
		{ isCancelled: () => cancelled },
	)
	assert.equal(calls, 1)
	assert.match(results[0].message, /Cancelado durante a espera/)
	assert.match(results[1].message, /Cancelado pelo usuário/)
})

test('cancelling stops the batch without new requests', async () => {
	let calls = 0
	let cancelled = false
	const results = await moveMembersSequentially(
		[ids.one, ids.two, ids.three],
		{
			patch: async () => {
				calls++
				cancelled = true
			},
			isStillInSource: () => true,
			canMove,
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

test('invalid or duplicate IDs are rejected before the first request', async () => {
	let calls = 0
	const deps = {
		patch: async () => {
			calls++
		},
		isStillInSource: () => true,
		canMove,
		wait,
	}
	await assert.rejects(
		moveMembersSequentially(['12345\n@everyone', ids.two], deps),
		/ID de usuário inválido/,
	)
	await assert.rejects(
		moveMembersSequentially([ids.one, ids.one], deps),
		/participantes duplicados/,
	)
	assert.equal(calls, 0)
})

test('a second 429 stops the remaining batch', async () => {
	let calls = 0
	const results = await moveMembersSequentially([ids.one, ids.two], {
		patch: async () => {
			calls++
			throw { status: 429, body: { retry_after: 0 } }
		},
		isStillInSource: () => true,
		canMove,
		wait,
	})
	assert.equal(calls, 2)
	assert.match(results[1].message, /segundo 429/)
})

test('Retry-After parser rejects coercible numbers and invalid HTTP-date forms', () => {
	assert.equal(retryDelayMs({ body: { retry_after: '1e3' } }), undefined)
	assert.equal(retryDelayMs({ body: { retry_after: ' 2' } }), undefined)
	assert.equal(
		retryDelayMs({ headers: { 'retry-after': '0x10' } }),
		undefined,
	)
	assert.equal(
		retryDelayMs({ headers: { 'retry-after': 'tomorrow' } }),
		undefined,
	)
})
