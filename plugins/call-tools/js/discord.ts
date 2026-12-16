import { ToastActionCreators } from '@valenced/discord/actions'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { lookupModule } from '@valenced/modules/finders'
import { withName, withProps } from '@valenced/modules/finders/filters'
import { addDiagnosticError } from './shared'
export interface VoiceParticipantInfo {
	id: string
	name: string
	username: string
	avatarUrl?: string
}

type AnyRecord = Record<string, any>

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

export function safeStore(name: string): AnyRecord | undefined {
	try {
		return (Stores as AnyRecord)[name] as AnyRecord | undefined
	} catch {
		return undefined
	}
}

export function getChannelRecord(channelId: string): AnyRecord | undefined {
	try {
		return safeStore('ChannelStore')?.getChannel?.(String(channelId))
	} catch {
		return undefined
	}
}

export function channelGuildId(channel: AnyRecord | undefined): string {
	if (!channel) return ''
	try {
		const guildId =
			channel.getGuildId?.() ?? channel.guild_id ?? channel.guildId
		return guildId ? String(guildId) : ''
	} catch {
		return String(channel.guild_id ?? channel.guildId ?? '')
	}
}

export function getCurrentUserId(): string | undefined {
	try {
		const fromAuth = safeStore('AuthenticationStore')?.getId?.()
		if (fromAuth) return String(fromAuth)
	} catch {}
	try {
		const user = safeStore('UserStore')?.getCurrentUser?.()
		return user?.id ? String(user.id) : undefined
	} catch {
		return undefined
	}
}

export interface UserInfo {
	id: string
	name: string
	username: string
	avatarUrl?: string
}

export function getUserInfo(userId: string, guildId?: string): UserInfo {
	const id = String(userId)
	let user: AnyRecord | undefined
	try {
		user = safeStore('UserStore')?.getUser?.(id)
	} catch {}

	let nick: string | undefined
	if (guildId) {
		try {
			nick =
				safeStore('GuildMemberStore')?.getNick?.(guildId, id) ??
				safeStore('GuildMemberStore')?.getMember?.(guildId, id)?.nick
		} catch {}
	}

	let avatarUrl: string | undefined
	if (user) {
		for (const args of [
			[guildId ?? null, 128, true],
			[null, 128, true],
		] as const) {
			try {
				avatarUrl = user.getAvatarURL?.(...args)
				if (avatarUrl) break
			} catch {}
		}
		if (!avatarUrl && user.avatar) {
			const ext = String(user.avatar).startsWith('a_') ? 'gif' : 'png'
			avatarUrl = `https://cdn.discordapp.com/avatars/${id}/${user.avatar}.${ext}?size=128`
		}
	}

	return {
		id,
		name:
			nick ??
			user?.globalName ??
			user?.global_name ??
			user?.username ??
			`User ${id.slice(-4)}`,
		username: user?.username ?? user?.tag ?? id,
		avatarUrl,
	}
}

function asArray(value: unknown): any[] {
	if (!value) return []
	if (Array.isArray(value)) return value
	if (typeof (value as { values?: unknown }).values === 'function') {
		try {
			return [...(value as { values: () => Iterable<unknown> }).values()]
		} catch {}
	}
	if (typeof (value as { toArray?: unknown }).toArray === 'function') {
		try {
			return (value as { toArray: () => unknown[] }).toArray()
		} catch {}
	}
	if (typeof value === 'object') return Object.values(value as AnyRecord)
	return []
}

function normalizeVoiceState(
	item: any,
): { userId: string; user?: AnyRecord } | null {
	const state = item?.voiceState ?? item
	const userId = String(
		state?.userId ?? state?.user_id ?? item?.user?.id ?? '',
	)
	if (!/^\d{5,25}$/.test(userId)) return null
	return { userId, user: item?.user }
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
	const channelId = String(channel?.id ?? '')
	const guildId = channelGuildId(channel)
	const attempts: Array<() => unknown> = [
		() =>
			safeStore('SortedVoiceStateStore')?.getVoiceStatesForChannel?.(
				channel,
			),
		() =>
			safeStore('SortedVoiceStateStore')?.getVoiceStatesForChannel?.(
				channelId,
			),
		() =>
			safeStore('VoiceStateStore')?.getVoiceStatesForChannel?.(channelId),
	]
	let items: any[] = []
	for (const attempt of attempts) {
		try {
			items = asArray(attempt())
			if (items.length) break
		} catch {}
	}

	const currentUserId = getCurrentUserId()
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
			avatarUrl: showAvatars ? info.avatarUrl : undefined,
		})
		void currentUserId
	}
	return participants
}

export function isUserInVoiceChannel(
	channel: AnyRecord,
	userId: string,
): boolean {
	return getVoiceParticipants(channel, false).some(
		p => p.id === String(userId),
	)
}

/** Returns undefined when the permission store is unavailable. */
export function canWithPermission(
	permission: number,
	channel: AnyRecord | undefined,
): boolean | undefined {
	try {
		const can = safeStore('PermissionStore')?.can
		if (typeof can !== 'function' || !channel) return undefined
		return Boolean(
			can.call(safeStore('PermissionStore'), permission, channel),
		)
	} catch {
		return undefined
	}
}

// ---------------------------------------------------------------------------
// Discord HTTP (adds the account auth inside the client; no token handling)
// ---------------------------------------------------------------------------

interface HttpModule {
	HTTP: {
		get: (options: { url: string }) => Promise<{ body?: unknown }>
		patch: (options: {
			url: string
			body?: unknown
		}) => Promise<{ body?: unknown }>
	}
}

let cachedHttp: HttpModule | undefined

export function getHttp(): HttpModule | undefined {
	if (cachedHttp) return cachedHttp
	try {
		const [module] = lookupModule(withProps('HTTP'))
		cachedHttp = module as HttpModule | undefined
	} catch {}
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
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const { body } = await http.HTTP.get({ url: `/guilds/${guildId}/channels` })
	const channels = asArray(body)
	return channels
		.filter(c => isVoiceChannelType(c?.type))
		.map(c => ({
			id: String(c.id),
			name: String(c.name ?? c.id),
			type: Number(c.type),
			position: Number(c.position ?? 0),
			userLimit: Number(c.user_limit ?? 0),
		}))
		.sort((a, b) => a.position - b.position)
}

/** One member move: PATCH /guilds/{guild}/members/{user} with channel_id. */
export async function patchMemberVoiceChannel(
	guildId: string,
	userId: string,
	destinationChannelId: string,
): Promise<void> {
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const response = await http.HTTP.patch({
		url: `/guilds/${guildId}/members/${userId}`,
		body: { channel_id: destinationChannelId },
	})
	// HTTPUtils can resolve with an error body instead of rejecting. A member
	// object never carries message+code, so treat that shape as a failure.
	const body = (response as { body?: unknown } | undefined)?.body ?? response
	if (
		body &&
		typeof body === 'object' &&
		typeof (body as AnyRecord).message === 'string' &&
		typeof (body as AnyRecord).code === 'number'
	) {
		throw body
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
			text,
			variant,
		})
	} catch (error) {
		addDiagnosticError('Toast', error)
	}
}

export async function copyText(text: string): Promise<void> {
	await Clipboard.setString(text)
}

export async function copyWarn(userId: string): Promise<boolean> {
	const command = `s!warn ${userId}`
	try {
		await copyText(command)
		toast(`Warn copiado: ${command}`, 'success')
		return true
	} catch (error) {
		addDiagnosticError('Copiar warn', error)
		toast('Não foi possível copiar o warn.', 'critical')
		return false
	}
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
	try {
		if (!cachedChannelRouter) {
			const [module] = lookupModule(withProps('transitionToChannel'))
			cachedChannelRouter = module as unknown as ChannelRouter | undefined
		}
		if (cachedChannelRouter?.transitionToChannel) {
			cachedChannelRouter.transitionToChannel(String(channelId))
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
	const http = getHttp()
	if (!http) throw new Error('Discord HTTP module not found')
	const { body } = await http.HTTP.get({ url: `/guilds/${guildId}/channels` })
	return asArray(body)
		.filter(c => c?.type === 4)
		.map(c => ({ id: String(c.id), name: String(c.name ?? c.id) }))
		.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
}

export function getGuildName(guildId: string): string | undefined {
	try {
		const guild = safeStore('GuildStore')?.getGuild?.(String(guildId))
		return guild?.name ? String(guild.name) : undefined
	} catch {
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
	} catch {}
	return undefined
}
