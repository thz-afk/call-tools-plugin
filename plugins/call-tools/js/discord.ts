import { ToastActionCreators } from '@valenced/discord/actions'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { lookupModule } from '@valenced/modules/finders'
import { withName, withProps } from '@valenced/modules/finders/filters'
import { Alert } from 'react-native'
import {
	analyzeDisplayText,
	buildWarnCommand,
	callHostMethod,
	copyBoundedArray,
	hostProp,
	isAllowedDiscordImageUrl,
	isDiscordSnowflake,
	readHostMethod,
	safeDisplayText,
} from './pure/validation'
import { addDiagnosticError } from './shared'
export interface VoiceParticipantInfo {
	id: string
	name: string
	username: string
	nameHasHiddenFormatting: boolean
	usernameHasHiddenFormatting: boolean
	avatarUrl?: string
}

type AnyRecord = Record<string, any>

const reportedBoundaryFailures = new Set<string>()
function reportBoundaryFailureOnce(key: string, error: unknown) {
	if (reportedBoundaryFailures.has(key)) return
	if (reportedBoundaryFailures.size >= 32) reportedBoundaryFailures.clear()
	reportedBoundaryFailures.add(key)
	// Do not log attacker-controlled message text or object contents.
	const kind = error instanceof Error ? error.name : 'UnknownError'
	addDiagnosticError(
		'Discord boundary',
		`${key}: ${safeDisplayText(kind, 48)}`,
	)
}

// Discord permission bit flags (public API values).
export const PERMISSION_VIEW_CHANNEL = 1 << 10
export const PERMISSION_CONNECT = 1 << 20
export const PERMISSION_MOVE_MEMBERS = 1 << 24

// Discord channel types (public API values).
export const CHANNEL_TYPE_GUILD_VOICE = 2
export const CHANNEL_TYPE_GUILD_STAGE_VOICE = 13

export function isVoiceChannelType(type: unknown): boolean {
	return (
		type === CHANNEL_TYPE_GUILD_VOICE ||
		type === CHANNEL_TYPE_GUILD_STAGE_VOICE
	)
}

export function isVoiceChannelRecord(channel: unknown): boolean {
	if (!channel || typeof channel !== 'object') return false
	const type = hostProp(channel, 'type') ?? hostProp(channel, 'channelType')
	if (isVoiceChannelType(type)) return true
	try {
		return callHostMethod(channel, 'isGuildVocal') === true
	} catch {
		return false
	}
}

export function isCategoryChannelRecord(channel: unknown): boolean {
	if (!channel || typeof channel !== 'object') return false
	const type = hostProp(channel, 'type') ?? hostProp(channel, 'channelType')
	if (type === 4) return true
	try {
		return callHostMethod(channel, 'isCategory') === true
	} catch {
		return false
	}
}

type DiscordStoreName =
	| 'AuthenticationStore'
	| 'UserStore'
	| 'ChannelStore'
	| 'GuildMemberStore'
	| 'SortedVoiceStateStore'
	| 'VoiceStateStore'
	| 'PermissionStore'
	| 'GuildStore'
	| 'SelectedChannelStore'
	| 'SoundboardStore'

const ALLOWED_DISCORD_STORES = new Set<DiscordStoreName>([
	'AuthenticationStore',
	'UserStore',
	'ChannelStore',
	'GuildMemberStore',
	'SortedVoiceStateStore',
	'VoiceStateStore',
	'PermissionStore',
	'GuildStore',
	'SelectedChannelStore',
	'SoundboardStore',
])

export function safeStore(name: DiscordStoreName): AnyRecord | undefined {
	if (!ALLOWED_DISCORD_STORES.has(name)) return undefined
	try {
		// Stores is a Valenced Proxy that resolves lazy/uninitialized Flux stores via get().
		const store = (Stores as AnyRecord)[name] as unknown
		return store && typeof store === 'object'
			? (store as AnyRecord)
			: undefined
	} catch (error) {
		reportBoundaryFailureOnce(`store:${name}`, error)
		return undefined
	}
}

export function getChannelRecord(channelId: string): AnyRecord | undefined {
	if (!isDiscordSnowflake(channelId)) return undefined
	try {
		const record = callHostMethod(safeStore('ChannelStore'), 'getChannel', [
			channelId,
		])
		return record && typeof record === 'object'
			? (record as AnyRecord)
			: undefined
	} catch (error) {
		reportBoundaryFailureOnce('channel-record', error)
		return undefined
	}
}

export function getCurrentVoiceChannelId(): string | undefined {
	try {
		const id = callHostMethod(
			safeStore('SelectedChannelStore'),
			'getVoiceChannelId',
		)
		return isDiscordSnowflake(id) ? id : undefined
	} catch (error) {
		reportBoundaryFailureOnce('selected-voice-channel', error)
		return undefined
	}
}

export function channelGuildId(channel: AnyRecord | undefined): string {
	if (!channel || typeof channel !== 'object') return ''
	try {
		const guildId =
			callHostMethod(channel, 'getGuildId') ??
			hostProp(channel, 'guild_id') ??
			hostProp(channel, 'guildId')
		return isDiscordSnowflake(guildId) ? guildId : ''
	} catch (error) {
		reportBoundaryFailureOnce('channel-guild-id', error)
		return ''
	}
}

export function getCurrentUserId(): string | undefined {
	try {
		const fromAuth = callHostMethod(
			safeStore('AuthenticationStore'),
			'getId',
		)
		if (isDiscordSnowflake(fromAuth)) return fromAuth
	} catch (error) {
		reportBoundaryFailureOnce('current-user-auth', error)
	}
	try {
		const user = callHostMethod(safeStore('UserStore'), 'getCurrentUser')
		const id = hostProp(user, 'id')
		return isDiscordSnowflake(id) ? id : undefined
	} catch (error) {
		reportBoundaryFailureOnce('current-user-store', error)
		return undefined
	}
}

export interface UserInfo {
	id: string
	name: string
	username: string
	nameHasHiddenFormatting: boolean
	usernameHasHiddenFormatting: boolean
	avatarUrl?: string
}

export function getUserInfo(userId: string, guildId?: string): UserInfo {
	if (
		!isDiscordSnowflake(userId) ||
		(guildId !== undefined && !isDiscordSnowflake(guildId))
	) {
		return {
			id: '',
			name: 'Participante desconhecido',
			username: 'desconhecido',
			nameHasHiddenFormatting: false,
			usernameHasHiddenFormatting: false,
		}
	}
	const id = userId
	let user: AnyRecord | undefined
	try {
		user = callHostMethod(safeStore('UserStore'), 'getUser', [id]) as
			| AnyRecord
			| undefined
	} catch (error) {
		reportBoundaryFailureOnce('user-info', error)
	}

	let nick: unknown
	if (guildId) {
		try {
			nick = callHostMethod(safeStore('GuildMemberStore'), 'getNick', [
				guildId,
				id,
			])
			if (nick === undefined) {
				const member = callHostMethod(
					safeStore('GuildMemberStore'),
					'getMember',
					[guildId, id],
				)
				nick = hostProp(member, 'nick')
			}
		} catch (error) {
			reportBoundaryFailureOnce('member-nick', error)
		}
	}

	const globalName = hostProp(user, 'globalName')
	const legacyGlobalName = hostProp(user, 'global_name')
	const username = hostProp(user, 'username')
	const tag = hostProp(user, 'tag')
	const rawName =
		typeof nick === 'string'
			? nick
			: typeof globalName === 'string'
				? globalName
				: typeof legacyGlobalName === 'string'
					? legacyGlobalName
					: typeof username === 'string'
						? username
						: `User ${id.slice(-4)}`
	const rawUsername =
		typeof username === 'string'
			? username
			: typeof tag === 'string'
				? tag
				: id
	const nameAnalysis = analyzeDisplayText(rawName, 100, 256)
	const usernameAnalysis = analyzeDisplayText(rawUsername, 100, 256)

	let avatarUrl: string | undefined
	if (user) {
		const getAvatarURL = readHostMethod(user, 'getAvatarURL')
		if (getAvatarURL) {
			for (const args of [
				[guildId ?? null, 128, true],
				[null, 128, true],
			] as const) {
				try {
					const candidate = Reflect.apply(getAvatarURL, user, args)
					if (isAllowedDiscordImageUrl(candidate)) {
						avatarUrl = candidate
						break
					}
				} catch (error) {
					reportBoundaryFailureOnce('avatar-url', error)
				}
			}
		}
		const avatar = hostProp(user, 'avatar')
		if (
			!avatarUrl &&
			typeof avatar === 'string' &&
			/^[A-Za-z0-9_]{1,128}$/.test(avatar)
		) {
			const ext = avatar.startsWith('a_') ? 'gif' : 'png'
			const candidate = `https://cdn.discordapp.com/avatars/${id}/${avatar}.${ext}?size=128`
			if (isAllowedDiscordImageUrl(candidate)) avatarUrl = candidate
		}
	}

	return {
		id,
		name: nameAnalysis.original,
		username: usernameAnalysis.original,
		nameHasHiddenFormatting: nameAnalysis.hasHiddenFormatting,
		usernameHasHiddenFormatting: usernameAnalysis.hasHiddenFormatting,
		avatarUrl,
	}
}

const MAX_DISCORD_COLLECTION_ITEMS = 10_000

function asBoundedArray(value: unknown): unknown[] {
	if (!value) return []
	if (Array.isArray(value)) {
		const strict = copyBoundedArray(value, MAX_DISCORD_COLLECTION_ITEMS)
		if (strict) return strict
		const len = Math.min(value.length, MAX_DISCORD_COLLECTION_ITEMS)
		const out: unknown[] = []
		for (let i = 0; i < len; i++) out.push(value[i])
		return out
	}
	if (typeof value !== 'object') return []
	try {
		// Prefer consuming .values() incrementally with a hard cap.
		const values = readHostMethod(value, 'values')
		if (values) {
			const iterator = Reflect.apply(values, value, [])
			if (iterator && typeof iterator === 'object') {
				const nextMethod = readHostMethod(iterator, 'next')
				if (nextMethod) {
					const result: unknown[] = []
					for (
						let index = 0;
						index <= MAX_DISCORD_COLLECTION_ITEMS;
						index++
					) {
						const next = Reflect.apply(nextMethod, iterator, [])
						const done = hostProp(next, 'done')
						if (
							!next ||
							typeof next !== 'object' ||
							typeof done !== 'boolean'
						)
							break
						if (done) return result
						if (index === MAX_DISCORD_COLLECTION_ITEMS) return []
						result.push(hostProp(next, 'value'))
					}
				}
			}
		}
		const toArray = readHostMethod(value, 'toArray')
		if (toArray) {
			const converted = Reflect.apply(toArray, value, [])
			if (Array.isArray(converted)) {
				return (
					copyBoundedArray(converted, MAX_DISCORD_COLLECTION_ITEMS) ??
					converted.slice(0, MAX_DISCORD_COLLECTION_ITEMS)
				)
			}
		}
		// Plain map objects like VoiceStateStore.getVoiceStatesForChannel(id) -> { [userId]: state }.
		const keys = Object.keys(value).slice(0, MAX_DISCORD_COLLECTION_ITEMS)
		const result: unknown[] = []
		for (const key of keys) {
			const entry = hostProp(value, key)
			if (entry !== undefined) result.push(entry)
		}
		return result
	} catch (error) {
		reportBoundaryFailureOnce('collection-conversion', error)
	}
	return []
}

function normalizeVoiceState(
	item: unknown,
): { userId: string; user?: AnyRecord } | null {
	if (!item || typeof item !== 'object') return null
	try {
		const nestedState = hostProp(item, 'voiceState')
		const state = nestedState ?? item
		const nestedUser = hostProp(item, 'user')
		const userId =
			hostProp(state, 'userId') ??
			hostProp(state, 'user_id') ??
			hostProp(nestedUser, 'id')
		if (!isDiscordSnowflake(userId)) return null
		return { userId, user: nestedUser as AnyRecord | undefined }
	} catch (error) {
		reportBoundaryFailureOnce('voice-state-shape', error)
		return null
	}
}

/**
 * Connected voice participants from the sorted voice-state store. Discord's
 * VoiceMemberList reads `SortedVoiceStateStore.getVoiceStatesForChannel(channel)`
 * with the channel record; the plain VoiceStateStore is the fallback.
 */
export function getVoiceParticipants(
	channel: AnyRecord,
	showAvatars = true,
): VoiceParticipantInfo[] {
	const channelId = hostProp(channel, 'id')
	if (!isDiscordSnowflake(channelId)) return []
	const guildId = channelGuildId(channel)
	const attempts: Array<() => unknown> = [
		() =>
			callHostMethod(
				safeStore('SortedVoiceStateStore'),
				'getVoiceStatesForChannel',
				[channel],
			),
		() =>
			callHostMethod(
				safeStore('SortedVoiceStateStore'),
				'getVoiceStatesForChannel',
				[channelId],
			),
		() =>
			callHostMethod(
				safeStore('VoiceStateStore'),
				'getVoiceStatesForChannel',
				[channelId],
			),
	]
	let items: any[] = []
	for (const attempt of attempts) {
		try {
			items = asBoundedArray(attempt())
			if (items.length) break
		} catch (error) {
			reportBoundaryFailureOnce('voice-state-store', error)
		}
	}

	const seen = new Set<string>()
	const participants: VoiceParticipantInfo[] = []
	for (const item of items) {
		const normalized = normalizeVoiceState(item)
		if (!normalized || seen.has(normalized.userId)) continue
		seen.add(normalized.userId)
		const info = getUserInfo(normalized.userId, guildId)
		participants.push({
			id: normalized.userId,
			name: info.name,
			username: info.username,
			nameHasHiddenFormatting: info.nameHasHiddenFormatting,
			usernameHasHiddenFormatting: info.usernameHasHiddenFormatting,
			avatarUrl: showAvatars ? info.avatarUrl : undefined,
		})
	}
	return participants
}

export function isUserInVoiceChannel(
	channel: AnyRecord,
	userId: string,
): boolean {
	if (!isDiscordSnowflake(userId)) return false
	return getVoiceParticipants(channel, false).some(p => p.id === userId)
}

/** Returns undefined when the permission store is unavailable. */
export function canWithPermission(
	permission: number,
	channel: AnyRecord | undefined,
): boolean | undefined {
	try {
		if (
			![
				PERMISSION_VIEW_CHANNEL,
				PERMISSION_CONNECT,
				PERMISSION_MOVE_MEMBERS,
			].includes(permission)
		)
			return false
		const permissionStore = safeStore('PermissionStore')
		if (!permissionStore || !channel) return undefined
		const canFn = readHostMethod(permissionStore, 'can')
		if (!canFn) return undefined
		// Newer Discord clients store permission flags as 64-bit BigInt and throw on number & bigint.
		try {
			const result = Reflect.apply(canFn, permissionStore, [
				permission,
				channel,
			])
			if (typeof result === 'boolean') return result
		} catch {
			// Fall through to BigInt flag attempt.
		}
		if (typeof BigInt === 'function') {
			const bigResult = Reflect.apply(canFn, permissionStore, [
				BigInt(permission),
				channel,
			])
			if (typeof bigResult === 'boolean') return bigResult
		}
		return undefined
	} catch (error) {
		reportBoundaryFailureOnce('permission-store', error)
		return undefined
	}
}

// ---------------------------------------------------------------------------
// Discord HTTP (adds the account auth inside the client; no token handling)
// ---------------------------------------------------------------------------

interface HttpResponse {
	body?: unknown
	status?: number
	statusCode?: number
	headers?: unknown
	response?: {
		body?: unknown
		status?: number
		statusCode?: number
		headers?: unknown
	}
}

interface HttpModule {
	HTTP: {
		get: (options: { url: string }) => Promise<HttpResponse>
		patch: (options: {
			url: string
			body?: unknown
		}) => Promise<HttpResponse>
		post: (options: {
			url: string
			body?: unknown
		}) => Promise<HttpResponse>
	}
}

let cachedHttp: HttpModule | undefined

export function getHttp(): HttpModule | undefined {
	if (cachedHttp) return cachedHttp
	try {
		const [module] = lookupModule(withProps('HTTP'))
		const http = hostProp(module, 'HTTP')
		const get = readHostMethod(http, 'get')
		const patch = readHostMethod(http, 'patch')
		const post = readHostMethod(http, 'post')
		if (!get || !patch) return undefined
		// Cache only the fixed GET/PATCH/POST operations used by this plugin;
		// never expose arbitrary method-name dispatch from a module object.
		cachedHttp = {
			HTTP: {
				get: options =>
					Reflect.apply(get, http, [
						options,
					]) as Promise<HttpResponse>,
				patch: options =>
					Reflect.apply(patch, http, [
						options,
					]) as Promise<HttpResponse>,
				post: options => {
					if (!post)
						throw new Error('Discord HTTP POST is unavailable')
					return Reflect.apply(post, http, [
						options,
					]) as Promise<HttpResponse>
				},
			},
		}
	} catch (error) {
		reportBoundaryFailureOnce('http-module', error)
	}
	return cachedHttp
}

export interface VoiceDestination {
	id: string
	name: string
	type: number
	position: number
	userLimit: number
}

/** Guild voice/stage channels through the client's own HTTP layer. */
export async function getGuildVoiceChannels(
	guildId: string,
): Promise<VoiceDestination[]> {
	if (!isDiscordSnowflake(guildId))
		throw new Error('ID do servidor inválido; a consulta foi cancelada.')
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const response: unknown = await http.HTTP.get({
		url: `/guilds/${guildId}/channels`,
	})
	const responseStatus =
		hostProp(response, 'status') ?? hostProp(response, 'statusCode')
	const rawBody = Array.isArray(response)
		? response
		: hostProp(response, 'body')
	const responseBody = copyBoundedArray(rawBody, MAX_DISCORD_COLLECTION_ITEMS)
	if (
		responseStatus !== undefined &&
		(typeof responseStatus !== 'number' ||
			!Number.isInteger(responseStatus) ||
			responseStatus < 200 ||
			responseStatus >= 300)
	)
		throw new Error('Status HTTP inválido ou erro; consulta cancelada.')
	if (responseBody === null)
		throw new Error(
			'Resposta de canais inválida ou excessivamente grande; consulta cancelada.',
		)
	const channels: VoiceDestination[] = []
	for (const raw of responseBody) {
		if (!raw || typeof raw !== 'object') continue
		const id = hostProp(raw, 'id')
		const responseGuildId =
			hostProp(raw, 'guild_id') ?? hostProp(raw, 'guildId') ?? guildId
		const type = hostProp(raw, 'type')
		const positionRaw = hostProp(raw, 'position')
		const userLimitRaw = hostProp(raw, 'user_limit')
		const position =
			positionRaw === undefined || positionRaw === null ? 0 : positionRaw
		const userLimit =
			userLimitRaw === undefined || userLimitRaw === null
				? 0
				: userLimitRaw
		const name = hostProp(raw, 'name')
		if (
			!isDiscordSnowflake(id) ||
			responseGuildId !== guildId ||
			typeof type !== 'number' ||
			!isVoiceChannelType(type)
		)
			continue
		if (
			typeof position !== 'number' ||
			!Number.isInteger(position) ||
			position < -10_000 ||
			position > 1_000_000
		)
			continue
		if (
			typeof userLimit !== 'number' ||
			!Number.isInteger(userLimit) ||
			userLimit < 0 ||
			userLimit > 10_000
		)
			continue
		const displayName =
			typeof name === 'string' && name.length <= 256
				? safeDisplayText(name, 100) || id
				: id
		channels.push({
			id,
			name: displayName,
			type,
			position,
			userLimit,
		})
	}
	return channels.sort((a, b) => a.position - b.position)
}

/** One member move: PATCH /guilds/{guild}/members/{user} with channel_id. */
export async function patchMemberVoiceChannel(
	guildId: string,
	userId: string,
	destinationChannelId: string,
): Promise<void> {
	if (
		!isDiscordSnowflake(guildId) ||
		!isDiscordSnowflake(userId) ||
		!isDiscordSnowflake(destinationChannelId)
	) {
		throw new Error(
			'Um dos IDs da movimentação é inválido; nenhuma requisição foi enviada.',
		)
	}
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const response = await http.HTTP.patch({
		url: `/guilds/${guildId}/members/${userId}`,
		body: { channel_id: destinationChannelId },
	})

	// Some client HTTP wrappers resolve with an API error body. Parse it as
	// untrusted data; never stringify arbitrary objects into an administrative error.
	const nestedResponse = hostProp(response, 'response')
	const body =
		hostProp(response, 'body') ??
		hostProp(nestedResponse, 'body') ??
		response
	const statusRaw =
		hostProp(response, 'status') ??
		hostProp(response, 'statusCode') ??
		hostProp(nestedResponse, 'status') ??
		hostProp(nestedResponse, 'statusCode')
	const bodyMessage = hostProp(body, 'message')
	const bodyCode = hostProp(body, 'code')
	const retryAfter = hostProp(body, 'retry_after')
	const hasApiError =
		typeof bodyMessage === 'string' &&
		bodyMessage.length <= 1024 &&
		typeof bodyCode === 'number' &&
		Number.isSafeInteger(bodyCode)
	const malformedStatus =
		statusRaw !== undefined &&
		(typeof statusRaw !== 'number' ||
			!Number.isInteger(statusRaw) ||
			statusRaw < 100 ||
			statusRaw > 599)
	if (malformedStatus)
		throw new Error(
			'Resposta HTTP sem status válido; movimentação interrompida.',
		)
	const nonSuccessStatus =
		typeof statusRaw === 'number' && (statusRaw < 200 || statusRaw >= 300)
	if (hasApiError || nonSuccessStatus) {
		const error = new Error(
			hasApiError
				? safeDisplayText(bodyMessage, 300)
				: `HTTP ${statusRaw}`,
		) as Error & AnyRecord
		error.status =
			typeof statusRaw === 'number' && Number.isInteger(statusRaw)
				? statusRaw
				: typeof retryAfter === 'number' &&
						Number.isFinite(retryAfter) &&
						retryAfter >= 0
					? 429
					: undefined
		error.body =
			body && typeof body === 'object' && retryAfter !== undefined
				? { retry_after: retryAfter }
				: undefined
		const headers =
			hostProp(response, 'headers') ?? hostProp(nestedResponse, 'headers')
		error.headers =
			headers && typeof headers === 'object' ? headers : undefined
		throw error
	}
}

// ---------------------------------------------------------------------------
// Clipboard, toasts, speaking hook
// ---------------------------------------------------------------------------

export function toast(
	text: string,
	variant: 'success' | 'critical' | 'default' = 'default',
) {
	try {
		ToastActionCreators.open(`call-tools-${Date.now()}-${Math.random()}`, {
			text: safeDisplayText(text, 300),
			variant,
		})
	} catch (error) {
		addDiagnosticError('Toast', error)
	}
}

export async function copyText(text: string): Promise<void> {
	await Clipboard.setString(text)
}

async function copyReviewedWarn(
	command: string,
	isActive: () => boolean,
): Promise<void> {
	try {
		if (!isActive()) return
		// The clipboard is written only from the explicit Alert button action.
		await copyText(command)
		if (!isActive()) return
		toast('Comando de warn copiado para colagem manual.', 'success')
	} catch (error) {
		if (!isActive()) return
		addDiagnosticError('Copiar warn', error)
		toast('Não foi possível copiar o warn.', 'critical')
	}
}

/**
 * Shows the exact manual command for review. No command is sent to Discord;
 * clipboard access occurs only after the user chooses "Copiar comando".
 */
export function copyWarn(
	userId: unknown,
	isActive: () => boolean = () => true,
): void {
	if (!isActive()) return
	const command = buildWarnCommand(userId)
	if (!command) {
		toast('ID de usuário inválido; o comando não foi gerado.', 'critical')
		return
	}
	Alert.alert(
		'Revisar comando de warn',
		`Destinatário (ID do Discord): ${userId}\n\nComando que será copiado:\n${command}\n\nO comando não será enviado automaticamente. Revise-o e cole manualmente no Discord.`,
		[
			{ text: 'Cancelar', style: 'cancel' },
			{
				text: 'Copiar comando',
				onPress: () => void copyReviewedWarn(command, isActive),
			},
		],
	)
}

/**
 * Subscribes to one Discord Flux event type (e.g. CHANNEL_CREATE). The patch
 * callback observes the payload; returning it keeps dispatch untouched.
 */
export function subscribeFluxEvent(
	type: string,
	handler: (payload: AnyRecord) => void,
): () => void {
	return onFluxEventDispatched(
		type as never,
		((payload: AnyRecord) => {
			try {
				handler(payload)
			} catch (error) {
				addDiagnosticError(`Flux ${type}`, error)
			}
			return payload
		}) as never,
	)
}

type ChannelRouter = { transitionToChannel: (channelId: string) => void }

let cachedChannelRouter: ChannelRouter | undefined

/** In-client navigation to a channel via Discord's ChannelRouter module. */
export function navigateToChannel(channelId: string): boolean {
	if (!isDiscordSnowflake(channelId)) return false
	try {
		if (!cachedChannelRouter) {
			const [module] = lookupModule(withProps('transitionToChannel'))
			cachedChannelRouter = module as unknown as ChannelRouter | undefined
		}
		if (readHostMethod(cachedChannelRouter, 'transitionToChannel')) {
			callHostMethod(cachedChannelRouter, 'transitionToChannel', [
				channelId,
			])
			return true
		}
	} catch (error) {
		addDiagnosticError('Navegação para canal', error)
	}
	return false
}

export interface GuildCategory {
	id: string
	name: string
}

/** Category channels (type 4) of a guild through the client's HTTP layer. */
export async function getGuildCategories(
	guildId: string,
): Promise<GuildCategory[]> {
	if (!isDiscordSnowflake(guildId))
		throw new Error('ID do servidor inválido; a consulta foi cancelada.')
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const response: unknown = await http.HTTP.get({
		url: `/guilds/${guildId}/channels`,
	})
	const status =
		hostProp(response, 'status') ?? hostProp(response, 'statusCode')
	const rawBody = Array.isArray(response)
		? response
		: hostProp(response, 'body')
	const body = copyBoundedArray(rawBody, MAX_DISCORD_COLLECTION_ITEMS)
	if (
		status !== undefined &&
		(typeof status !== 'number' ||
			!Number.isInteger(status) ||
			status < 200 ||
			status >= 300)
	)
		throw new Error('Status HTTP inválido ou erro; consulta cancelada.')
	if (body === null)
		throw new Error(
			'Resposta de categorias inválida ou excessivamente grande; consulta cancelada.',
		)
	const categories: GuildCategory[] = []
	for (const channel of body) {
		if (!channel || typeof channel !== 'object') continue
		const type = hostProp(channel, 'type')
		const id = hostProp(channel, 'id')
		const responseGuildId =
			hostProp(channel, 'guild_id') ??
			hostProp(channel, 'guildId') ??
			guildId
		const name = hostProp(channel, 'name')
		if (
			type !== 4 ||
			!isDiscordSnowflake(id) ||
			responseGuildId !== guildId
		)
			continue
		const displayName =
			typeof name === 'string' && name.length <= 256
				? safeDisplayText(name, 100) || id
				: id
		categories.push({ id, name: displayName })
	}
	return categories.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
}

export function getGuildName(guildId: string): string | undefined {
	if (!isDiscordSnowflake(guildId)) return undefined
	try {
		const guild = callHostMethod(safeStore('GuildStore'), 'getGuild', [
			guildId,
		])
		const name = hostProp(guild, 'name')
		return typeof name === 'string' && name.length <= 256
			? safeDisplayText(name, 100)
			: undefined
	} catch (error) {
		reportBoundaryFailureOnce('guild-name', error)
		return undefined
	}
}

type UseIsSpeaking = (options: { userId: string }) => boolean

let cachedUseIsSpeaking: UseIsSpeaking | undefined

/**
 * Discord's per-user speaking hook, found by its function name
 * (`useIsSpeaking({ userId })`, as used by VoiceMemberUser). A found hook is
 * cached; misses are retried because the module may initialize later.
 */
export function findUseIsSpeaking(): UseIsSpeaking | undefined {
	if (cachedUseIsSpeaking) return cachedUseIsSpeaking
	try {
		const [module] = lookupModule(withName<UseIsSpeaking>('useIsSpeaking'))
		const candidate =
			typeof module === 'function'
				? (module as UseIsSpeaking)
				: (module as unknown as { default?: UseIsSpeaking } | undefined)
						?.default
		if (typeof candidate === 'function') {
			cachedUseIsSpeaking = candidate
			return candidate
		}
	} catch (error) {
		reportBoundaryFailureOnce('speaking-hook-discovery', error)
	}
	return undefined
}
