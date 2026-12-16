export interface MoveAttemptResult {
	userId: string
	ok: boolean
	message: string
	status?: number
}

export interface MoveDeps {
	/** Moves one member. Throws an error carrying status/retry info on failure. */
	patch: (userId: string) => Promise<void>
	/** True when the member is still connected to the source voice channel. */
	isStillInSource: (userId: string) => boolean | Promise<boolean>
	wait: (ms: number) => Promise<void>
	onProgress?: (
		result: MoveAttemptResult,
		done: number,
		total: number,
	) => void
}

export interface MoveOptions {
	retryRateLimitedOnce?: boolean
	stopOnForbidden?: boolean
	/** Checked before each member; when true the rest of the batch is cancelled. */
	isCancelled?: () => boolean
}

function errorStatus(error: unknown): number | undefined {
	const e = error as { status?: unknown; body?: { status?: unknown } }
	const raw = e?.status ?? e?.body?.status
	return typeof raw === 'number' ? raw : undefined
}

function errorMessage(error: unknown): string {
	const e = error as {
		message?: unknown
		body?: { message?: unknown }
		error?: { message?: unknown }
	}
	const raw = e?.body?.message ?? e?.error?.message ?? e?.message
	return typeof raw === 'string' && raw ? raw : String(error)
}

/** Delay before one retry of a 429 response. Reads Discord retry fields when present. */
export function retryDelayMs(error: unknown, fallbackMs = 1000): number {
	const e = error as {
		retryAfter?: unknown
		retry_after?: unknown
		body?: { retry_after?: unknown }
		headers?: { get?: (name: string) => string | null }
	}
	const direct = e?.body?.retry_after ?? e?.retry_after ?? e?.retryAfter
	if (typeof direct === 'number' && Number.isFinite(direct)) {
		return Math.min(30_000, Math.max(250, direct * 1000))
	}
	const header = e?.headers?.get?.('retry-after')
	const parsed = header ? Number(header) : NaN
	if (Number.isFinite(parsed))
		return Math.min(30_000, Math.max(250, parsed * 1000))
	return fallbackMs
}

/**
 * Moves members strictly one request at a time. Each member is re-checked
 * against the source channel right before their request. A 403 stops the
 * batch (permission will not come back mid-loop); a 429 waits and retries
 * that member once.
 */
export async function moveMembersSequentially(
	userIds: string[],
	deps: MoveDeps,
	options: MoveOptions = {},
): Promise<MoveAttemptResult[]> {
	const stopOnForbidden = options.stopOnForbidden !== false
	const retryRateLimitedOnce = options.retryRateLimitedOnce !== false
	const results: MoveAttemptResult[] = []

	for (const userId of userIds) {
		const done = results.length
		if (options.isCancelled?.()) {
			for (const restId of userIds.slice(done)) {
				const cancelled: MoveAttemptResult = {
					userId: restId,
					ok: false,
					message: 'Cancelado pelo usuário.',
				}
				results.push(cancelled)
				deps.onProgress?.(cancelled, results.length, userIds.length)
			}
			break
		}
		const report = (result: MoveAttemptResult) => {
			results.push(result)
			deps.onProgress?.(result, results.length, userIds.length)
		}

		let stillThere = false
		try {
			stillThere = await deps.isStillInSource(userId)
		} catch (error) {
			report({
				userId,
				ok: false,
				message: `Não foi possível confirmar a presença na call: ${errorMessage(error)}`,
			})
			continue
		}
		if (!stillThere) {
			report({
				userId,
				ok: false,
				message: 'Não está mais na call de origem.',
			})
			continue
		}

		try {
			await deps.patch(userId)
			report({ userId, ok: true, message: 'Movido.' })
		} catch (firstError) {
			const status = errorStatus(firstError)
			if (status === 429 && retryRateLimitedOnce) {
				await deps.wait(retryDelayMs(firstError))
				try {
					await deps.patch(userId)
					report({
						userId,
						ok: true,
						message: 'Movido após aguardar o rate limit.',
					})
					continue
				} catch (secondError) {
					report({
						userId,
						ok: false,
						status: errorStatus(secondError),
						message: errorMessage(secondError),
					})
					continue
				}
			}
			report({
				userId,
				ok: false,
				status,
				message: errorMessage(firstError),
			})
			if (status === 403 && stopOnForbidden) {
				for (const rest of userIds.slice(done + 1)) {
					results.push({
						userId: rest,
						ok: false,
						message: 'Lote interrompido: sem permissão (403).',
					})
					deps.onProgress?.(
						results[results.length - 1],
						results.length,
						userIds.length,
					)
				}
				break
			}
		}
	}
	return results
}
