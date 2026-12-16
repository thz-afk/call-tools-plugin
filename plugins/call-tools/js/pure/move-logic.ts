import {
	copyBoundedArray,
	isDiscordSnowflake,
	ownValue,
	readDataMethod,
	safeDisplayText,
} from './validation.ts'

// Architectural guardrail matching the 10,000-item snapshots used by the participant/store boundary.
const MAX_BATCH_MEMBERS = 10_000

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
	/** Re-checks MOVE_MEMBERS and CONNECT immediately before each request. */
	canMove: () => boolean | Promise<boolean>
	/** Wait may end early when cancellation is requested. */
	wait: (ms: number, isCancelled?: () => boolean) => Promise<void>
	onProgress?: (
		result: MoveAttemptResult,
		done: number,
		total: number,
	) => void
}

export interface MoveOptions {
	retryRateLimitedOnce?: boolean
	stopOnForbidden?: boolean
	/** Checked before each member and after every rate-limit wait. */
	isCancelled?: () => boolean
}

function errorStatus(error: unknown): number | undefined {
	try {
		if (!error || typeof error !== 'object') return undefined
		const response = ownValue(error, 'response')
		const body = ownValue(error, 'body')
		const responseStatus = ownValue(response, 'status')
		const responseStatusCode = ownValue(response, 'statusCode')
		const bodyStatus = ownValue(body, 'status')
		const raw =
			ownValue(error, 'status') ??
			ownValue(error, 'statusCode') ??
			responseStatus ??
			responseStatusCode ??
			bodyStatus
		return typeof raw === 'number' &&
			Number.isInteger(raw) &&
			raw >= 100 &&
			raw <= 599
			? raw
			: undefined
	} catch {
		return undefined
	}
}

function errorMessage(error: unknown): string {
	try {
		if (error && typeof error === 'object') {
			const response = ownValue(error, 'response')
			const responseBody = ownValue(response, 'body')
			const body = ownValue(error, 'body')
			const nestedError = ownValue(error, 'error')
			const raw =
				ownValue(body, 'message') ??
				ownValue(responseBody, 'message') ??
				ownValue(nestedError, 'message') ??
				ownValue(error, 'message')
			if (typeof raw === 'string' && raw)
				return safeDisplayText(raw.slice(0, 4096), 240)
		}
		if (typeof error === 'string')
			return safeDisplayText(error.slice(0, 4096), 240)
	} catch {
		return 'Falha não legível; operação interrompida.'
	}
	return 'Falha na operação; consulte o diagnóstico.'
}

function retryAfterValue(value: unknown): number | undefined {
	if (typeof value !== 'number' && typeof value !== 'string') return undefined
	if (
		typeof value === 'string' &&
		(value.length > 128 || !/^(?:[0-9]+)(?:\.[0-9]+)?$/.test(value))
	)
		return undefined
	const seconds = typeof value === 'number' ? value : Number(value)
	if (!Number.isFinite(seconds) || seconds < 0) return undefined
	const milliseconds = Math.ceil(seconds * 1000)
	return Number.isSafeInteger(milliseconds) ? milliseconds : undefined
}

function getHeader(headers: unknown, name: string): string | null | undefined {
	if (!headers || typeof headers !== 'object') return undefined
	try {
		const get = readDataMethod(headers, 'get')
		if (get) {
			const result = get.call(headers, name)
			return result === null || typeof result === 'string'
				? result
				: undefined
		}
		const keys = Object.keys(headers).slice(0, 128)
		const key = keys.find(item => item.toLowerCase() === name.toLowerCase())
		const value = key ? ownValue(headers, key) : undefined
		return typeof value === 'string' ? value : undefined
	} catch {
		return undefined
	}
}

/**
 * Reads Discord's documented `retry_after` (seconds) or `Retry-After`
 * header. It intentionally has no guessed fallback or arbitrary 30s cap:
 * when the server's wait cannot be parsed, the caller must not retry.
 */
export function retryDelayMs(error: unknown): number | undefined {
	const response = ownValue(error, 'response')
	const body = ownValue(error, 'body')
	const responseBody = ownValue(response, 'body')
	const bodyRetryAfter =
		ownValue(body, 'retry_after') ??
		ownValue(responseBody, 'retry_after') ??
		ownValue(error, 'retry_after') ??
		ownValue(error, 'retryAfter')
	const bodyDelay = retryAfterValue(bodyRetryAfter)
	if (bodyDelay !== undefined) return bodyDelay

	const header =
		getHeader(ownValue(error, 'headers'), 'retry-after') ??
		getHeader(ownValue(response, 'headers'), 'retry-after')
	if (!header || header.length > 128) return undefined
	const headerDelay = retryAfterValue(header)
	if (headerDelay !== undefined) return headerDelay

	// HTTP-date form of Retry-After, supported by the HTTP specification.
	if (
		!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
			header,
		)
	)
		return undefined
	const timestamp = Date.parse(header)
	if (!Number.isFinite(timestamp)) return undefined
	const delay = Math.max(0, timestamp - Date.now())
	return Number.isSafeInteger(delay) ? delay : undefined
}

function isCancelled(options: MoveOptions): boolean {
	try {
		return options.isCancelled?.() === true
	} catch {
		return true
	}
}

/**
 * Moves a fixed, preselected set one request at a time. Before every request
 * it re-checks permission and source presence. A 429 is retried at most once,
 * and only when Discord supplied a valid retry delay. Repeated 429 and 403
 * stop the remaining batch rather than generating more invalid requests.
 */
export async function moveMembersSequentially(
	userIds: unknown,
	deps: MoveDeps,
	options: MoveOptions = {},
): Promise<MoveAttemptResult[]> {
	const selectedIds = copyBoundedArray(userIds, MAX_BATCH_MEMBERS)
	if (selectedIds === null) {
		throw new Error(
			'Lista de participantes inválida ou acima do limite documentado; nenhuma movimentação foi iniciada.',
		)
	}
	if (
		!deps ||
		typeof deps.patch !== 'function' ||
		typeof deps.isStillInSource !== 'function' ||
		typeof deps.canMove !== 'function' ||
		typeof deps.wait !== 'function'
	) {
		throw new Error(
			'Dependências da operação incompletas; nenhuma movimentação foi iniciada.',
		)
	}
	// Snapshot once: caller mutation while an await is pending cannot expand or
	// redirect the already reviewed selection.
	const validatedIds: string[] = []
	for (const userId of selectedIds) {
		if (!isDiscordSnowflake(userId)) {
			throw new Error(
				'A lista contém um ID de usuário inválido; nenhuma movimentação foi iniciada.',
			)
		}
		validatedIds.push(userId)
	}
	if (new Set(validatedIds).size !== validatedIds.length) {
		throw new Error(
			'A lista contém participantes duplicados; nenhuma movimentação foi iniciada.',
		)
	}

	const selectedUserIds = validatedIds
	const stopOnForbidden = options.stopOnForbidden !== false
	const retryRateLimitedOnce = options.retryRateLimitedOnce !== false
	const results: MoveAttemptResult[] = []
	const total = selectedUserIds.length

	const report = (result: MoveAttemptResult) => {
		results.push(result)
		deps.onProgress?.(result, results.length, total)
	}
	const stopRemaining = (start: number, message: string) => {
		for (const userId of selectedUserIds.slice(start)) {
			report({ userId, ok: false, message })
		}
	}

	for (let index = 0; index < total; index++) {
		const userId = selectedUserIds[index]
		if (isCancelled(options)) {
			stopRemaining(
				index,
				'Cancelado pelo usuário; nenhuma nova requisição foi enviada.',
			)
			break
		}

		let allowed = true
		try {
			allowed = (await deps.canMove()) === true
		} catch {
			allowed = false
		}
		if (!allowed) {
			stopRemaining(
				index,
				'Lote interrompido: não foi possível confirmar MOVE_MEMBERS e CONNECT.',
			)
			break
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
			if (status === 401 || status === 403) {
				report({
					userId,
					ok: false,
					status,
					message: errorMessage(firstError),
				})
				if (status === 401 || stopOnForbidden) {
					stopRemaining(
						index + 1,
						status === 401
							? 'Lote interrompido: autenticação recusada (401).'
							: 'Lote interrompido: Discord recusou a operação (403).',
					)
					break
				}
				continue
			}

			if (status !== 429 || !retryRateLimitedOnce) {
				report({
					userId,
					ok: false,
					status,
					message: errorMessage(firstError),
				})
				continue
			}

			const delayMs = retryDelayMs(firstError)
			if (delayMs === undefined) {
				report({
					userId,
					ok: false,
					status,
					message:
						'Discord respondeu 429 sem Retry-After válido; não houve repetição automática.',
				})
				stopRemaining(
					index + 1,
					'Lote interrompido para respeitar o rate limit do Discord.',
				)
				break
			}

			try {
				await deps.wait(delayMs, () => isCancelled(options))
			} catch (error) {
				report({
					userId,
					ok: false,
					status,
					message: `A espera do rate limit falhou; não houve repetição: ${errorMessage(error)}`,
				})
				stopRemaining(
					index + 1,
					'Lote interrompido após falha na espera do rate limit.',
				)
				break
			}

			if (isCancelled(options)) {
				report({
					userId,
					ok: false,
					status,
					message:
						'Cancelado durante a espera do rate limit; a repetição não foi enviada.',
				})
				stopRemaining(
					index + 1,
					'Cancelado pelo usuário; nenhuma nova requisição foi enviada.',
				)
				break
			}

			// State and permission may have changed while waiting for the bucket.
			let canRetry = false
			let remainsInSource = false
			try {
				canRetry = (await deps.canMove()) === true
				if (canRetry)
					remainsInSource = await deps.isStillInSource(userId)
			} catch {
				canRetry = false
			}
			if (!canRetry) {
				report({
					userId,
					ok: false,
					message:
						'Permissões não puderam ser confirmadas após a espera; a repetição e o restante do lote foram cancelados.',
				})
				stopRemaining(
					index + 1,
					'Lote interrompido: permissões não puderam ser confirmadas.',
				)
				break
			}
			if (!remainsInSource) {
				report({
					userId,
					ok: false,
					message:
						'O participante saiu da call de origem durante a espera; a repetição foi cancelada.',
				})
				continue
			}

			try {
				await deps.patch(userId)
				report({
					userId,
					ok: true,
					message:
						'Movido após aguardar o rate limit informado pelo Discord.',
				})
			} catch (secondError) {
				const secondStatus = errorStatus(secondError)
				report({
					userId,
					ok: false,
					status: secondStatus,
					message: errorMessage(secondError),
				})
				if (
					secondStatus === 401 ||
					(secondStatus === 403 && stopOnForbidden)
				) {
					stopRemaining(
						index + 1,
						secondStatus === 401
							? 'Lote interrompido: autenticação recusada (401).'
							: 'Lote interrompido: Discord recusou a operação (403).',
					)
					break
				}
				if (secondStatus === 429) {
					stopRemaining(
						index + 1,
						'Lote interrompido após um segundo 429; nenhuma outra requisição foi enviada.',
					)
					break
				}
			}
		}
	}
	return results
}
