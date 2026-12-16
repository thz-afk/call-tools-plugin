import { ToastActionCreators } from '@valenced/discord/actions'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { lookupModule } from '@valenced/modules/finders'
import { withName, withProps } from '@valenced/modules/finders/filters'
import { Alert } from 'react-native'
import {
	analyzeDisplayText,
	buildWarnCommand,
	callDataMethod,
	copyBoundedArray,
	isAllowedDiscordImageUrl,
	isDiscordSnowflake,
	isRecord,
	ownValue,
	readDataMethod,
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

export function safeStore(name: DiscordStoreName): AnyRecord | undefined {
	try {
		const store = ownValue(Stores, name)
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
		const record = callDataMethod(safeStore('ChannelStore'), 'getChannel', [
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

export function channelGuildId(channel: AnyRecord | undefined): string {
	if (!channel || typeof channel !== 'object') return ''
	try {
		const guildId =
			callDataMethod(channel, 'getGuildId') ??
			ownValue(channel, 'guild_id') ??
			ownValue(channel, 'guildId')
		return isDiscordSnowflake(guildId) ? guildId : ''
	} catch (error) {
		reportBoundaryFailureOnce('channel-guild-id', error)
		return ''
	}
}

export function getCurrentUserId(): string | undefined {
	try {
		const fromAuth = callDataMethod(
			safeStore('AuthenticationStore'),
			'getId',
		)
		if (isDiscordSnowflake(fromAuth)) return fromAuth
	} catch (error) {
		reportBoundaryFailureOnce('current-user-auth', error)
	}
	try {
		const user = callDataMethod(safeStore('UserStore'), 'getCurrentUser')
		const id = ownValue(user, 'id')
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
		user = callDataMethod(safeStore('UserStore'), 'getUser', [id]) as
			| AnyRecord
			| undefined
	} catch (error) {
		reportBoundaryFailureOnce('user-info', error)
	}

	let nick: unknown
	if (guildId) {
		try {
			nick = callDataMethod(safeStore('GuildMemberStore'), 'getNick', [
				guildId,
				id,
			])
			if (nick === undefined) {
				const member = callDataMethod(
					safeStore('GuildMemberStore'),
					'getMember',
					[guildId, id],
				)
				nick = ownValue(member, 'nick')
			}
		} catch (error) {
			reportBoundaryFailureOnce('member-nick', error)
		}
	}

	const globalName = ownValue(user, 'globalName')
	const legacyGlobalName = ownValue(user, 'global_name')
	const username = ownValue(user, 'username')
	const tag = ownValue(user, 'tag')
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
		const getAvatarURL = readDataMethod(user, 'getAvatarURL')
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
		const avatar = ownValue(user, 'avatar')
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
	if (Array.isArray(value))
		return copyBoundedArray(value, MAX_DISCORD_COLLECTION_ITEMS) ?? []
	if (typeof value !== 'object') return []
	try {
		// Do not call toArray(): consume the iterator incrementally with a hard cap.
		const values = readDataMethod(value, 'values')
		if (!values) return []
		const iterator = Reflect.apply(values, value, [])
		if (!iterator || typeof iterator !== 'object') return []
		const nextMethod = readDataMethod(iterator, 'next')
		if (!nextMethod) return []
		const result: unknown[] = []
		for (let index = 0; index <= MAX_DISCORD_COLLECTION_ITEMS; index++) {
			const next = Reflect.apply(nextMethod, iterator, [])
			const done = ownValue(next, 'done')
			if (!next || typeof next !== 'object' || typeof done !== 'boolean')
				return []
			if (done) return result
			if (index === MAX_DISCORD_COLLECTION_ITEMS) return []
			result.push(ownValue(next, 'value'))
		}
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
		const nestedState = ownValue(item, 'voiceState')
		const state = nestedState ?? item
		const nestedUser = ownValue(item, 'user')
		const userId =
			ownValue(state, 'userId') ??
			ownValue(state, 'user_id') ??
			ownValue(nestedUser, 'id')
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
	const channelId = ownValue(channel, 'id')
	if (!isDiscordSnowflake(channelId)) return []
	const guildId = channelGuildId(channel)
	const attempts: Array<() => unknown> = [
		() =>
			callDataMethod(
				safeStore('SortedVoiceStateStore'),
				'getVoiceStatesForChannel',
				[channel],
			),
		() =>
			callDataMethod(
				safeStore('SortedVoiceStateStore'),
				'getVoiceStatesForChannel',
				[channelId],
			),
		() =>
			callDataMethod(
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
		const result = callDataMethod(permissionStore, 'can', [
			permission,
			channel,
		])
		return typeof result === 'boolean' ? result : undefined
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
	}
}

let cachedHttp: HttpModule | undefined

export function getHttp(): HttpModule | undefined {
	if (cachedHttp) return cachedHttp
	try {
		const [module] = lookupModule(withProps('HTTP'))
		const http = ownValue(module, 'HTTP')
		const get = readDataMethod(http, 'get')
		const patch = readDataMethod(http, 'patch')
		if (!get || !patch) return undefined
		// Cache only the two fixed API operations used by this plugin; never
		// expose arbitrary method-name dispatch from a module object.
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
	const responseStatus = ownValue(response, 'status')
	const responseBody = copyBoundedArray(
		ownValue(response, 'body'),
		MAX_DISCORD_COLLECTION_ITEMS,
	)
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
		const id = ownValue(raw, 'id')
		const responseGuildId =
			ownValue(raw, 'guild_id') ?? ownValue(raw, 'guildId') ?? guildId
		const type = ownValue(raw, 'type')
		const positionRaw = ownValue(raw, 'position')
		const userLimitRaw = ownValue(raw, 'user_limit')
		const position = positionRaw === undefined ? 0 : positionRaw
		const userLimit = userLimitRaw === undefined ? 0 : userLimitRaw
		const name = ownValue(raw, 'name')
		if (
			!isDiscordSnowflake(id) ||
			responseGuildId !== guildId ||
			typeof type !== 'number' ||
			!isVoiceChannelType(type)
		)
			continue
		if (typeof name !== 'string' || name.length > 256) continue
		if (
			typeof position !== 'number' ||
			!Number.isInteger(position) ||
			position < 0 ||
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
		channels.push({
			id,
			name: safeDisplayText(name, 100),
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
	const nestedResponse = ownValue(response, 'response')
	const body =
		ownValue(response, 'body') ??
		ownValue(nestedResponse, 'body') ??
		response
	const statusRaw =
		ownValue(response, 'status') ??
		ownValue(response, 'statusCode') ??
		ownValue(nestedResponse, 'status') ??
		ownValue(nestedResponse, 'statusCode')
	const bodyMessage = ownValue(body, 'message')
	const bodyCode = ownValue(body, 'code')
	const retryAfter = ownValue(body, 'retry_after')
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
		error.body = isRecord(body) ? { retry_after: retryAfter } : undefined
		const headers =
			ownValue(response, 'headers') ?? ownValue(nestedResponse, 'headers')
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
		if (readDataMethod(cachedChannelRouter, 'transitionToChannel')) {
			callDataMethod(cachedChannelRouter, 'transitionToChannel', [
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
	const status = ownValue(response, 'status')
	const body = copyBoundedArray(
		ownValue(response, 'body'),
		MAX_DISCORD_COLLECTION_ITEMS,
	)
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
		const type = ownValue(channel, 'type')
		const id = ownValue(channel, 'id')
		const responseGuildId =
			ownValue(channel, 'guild_id') ??
			ownValue(channel, 'guildId') ??
			guildId
		const name = ownValue(channel, 'name')
		if (
			type !== 4 ||
			!isDiscordSnowflake(id) ||
			responseGuildId !== guildId
		)
			continue
		if (typeof name !== 'string' || name.length > 256) continue
		categories.push({ id, name: safeDisplayText(name, 100) })
	}
	return categories.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
}

export function getGuildName(guildId: string): string | undefined {
	if (!isDiscordSnowflake(guildId)) return undefined
	try {
		const guild = callDataMethod(safeStore('GuildStore'), 'getGuild', [
			guildId,
		])
		const name = ownValue(guild, 'name')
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
