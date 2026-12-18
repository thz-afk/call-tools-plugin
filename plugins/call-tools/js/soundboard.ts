import { callNativeMethod } from '@valenced/modules/native'
import {
	channelGuildId,
	getChannelRecord,
	getCurrentVoiceChannelId,
	getHttp,
	safeStore,
	subscribeFluxEvent,
	toast,
} from './discord'
import {
	matchSoundboardSound,
	normalizeSoundboardSounds,
} from './pure/soundboard'
import {
	callHostMethod,
	isDiscordSnowflake,
	isSoundboardSoundId,
	ownValue,
	safeDisplayText,
} from './pure/validation'
import { addDiagnosticError, getSettings, PLUGIN_ID } from './shared'

export interface SoundboardSound {
	id: string
	name: string
	sourceGuildId: string
	available: boolean
}

export interface SoundboardCatalog {
	sounds: SoundboardSound[]
	/** Discord's own Soundboard Flux store, or its HTTP endpoints as fallback. */
	source: 'discord-store' | 'discord-api'
	/** True only when Discord's own store explicitly reports all sounds loaded. */
	complete: boolean
}

const MAX_BROADCAST_TRACKING_KEYS = 512
const BROADCAST_COOLDOWN_MS = 1_500
const CATALOG_CACHE_TTL_MS = 60_000
const MAX_PARALLEL_BROADCASTS = 1
const inFlightBroadcasts = new Set<string>()
const lastBroadcastAt = new Map<string, number>()
let catalogCache: SoundboardCatalog | undefined
let catalogCacheAt = 0
let catalogCacheGuildKey = ''
let discordRateLimitUntil = 0

function responseStatus(response: unknown): number | undefined {
	const nested = ownValue(response, 'response')
	const raw =
		ownValue(response, 'status') ??
		ownValue(response, 'statusCode') ??
		ownValue(nested, 'status') ??
		ownValue(nested, 'statusCode')
	return typeof raw === 'number' && Number.isInteger(raw) ? raw : undefined
}

function responseBody(response: unknown): unknown {
	const nested = ownValue(response, 'response')
	return ownValue(response, 'body') ?? ownValue(nested, 'body') ?? response
}

function parseSoundArray(
	response: unknown,
	requestedGuildId = '',
): SoundboardSound[] {
	const status = responseStatus(response)
	if (status !== undefined && (status < 200 || status >= 300)) {
		throw new Error(`Discord Soundboard respondeu HTTP ${status}.`)
	}
	const parsed = normalizeSoundboardSounds(
		responseBody(response),
		requestedGuildId,
	)
	if (!parsed) {
		throw new Error(
			'O catálogo Soundboard retornado pelo Discord é inválido ou excede o limite.',
		)
	}
	return parsed
}

function mergeSounds(...collections: SoundboardSound[][]): SoundboardSound[] {
	const byId = new Map<string, SoundboardSound>()
	for (const collection of collections) {
		for (const sound of collection) {
			if (!sound.available) continue
			const previous = byId.get(sound.id)
			// A guild-scoped record is more informative than a default/no-guild record.
			if (!previous || (!previous.sourceGuildId && sound.sourceGuildId)) {
				byId.set(sound.id, sound)
			}
		}
	}
	return [...byId.values()].sort((a, b) =>
		a.name.localeCompare(b.name, 'pt-BR'),
	)
}

/** Reads the same populated store the Discord Soundboard picker uses. */
function readDiscordSoundboardStore():
	| {
			sounds: SoundboardSound[]
			complete: boolean
	  }
	| undefined {
	const store = safeStore('SoundboardStore')
	if (!store) return undefined
	try {
		const rawSounds = callHostMethod(store, 'getSounds')
		const sounds = normalizeSoundboardSounds(rawSounds)
		if (!sounds) return undefined
		const currentChannelId = getCurrentVoiceChannelId()
		const currentGuildId = currentChannelId
			? channelGuildId(getChannelRecord(currentChannelId))
			: ''
		let currentGuildSounds: SoundboardSound[] = []
		if (currentGuildId) {
			const rawCurrentGuild = callHostMethod(store, 'getSoundsForGuild', [
				currentGuildId,
			])
			const parsedCurrentGuild = normalizeSoundboardSounds(
				rawCurrentGuild,
				currentGuildId,
			)
			if (parsedCurrentGuild) currentGuildSounds = parsedCurrentGuild
		}
		return {
			sounds: mergeSounds(sounds, currentGuildSounds),
			complete: callHostMethod(store, 'hasFetchedAllSounds') === true,
		}
	} catch (error) {
		addDiagnosticError('Discord SoundboardStore', error)
		return undefined
	}
}

/**
 * Uses Discord's own SoundboardStore first, so sounds from every guild the
 * client has loaded (including Nitro-accessible guild sounds) appear in the
 * picker. If that store is missing/uninitialized, falls back to the official
 * default/current-guild Soundboard endpoints rather than scraping tokens or
 * guessing undocumented user credentials.
 */
export async function getAvailableSoundboardSounds(
	forceRefresh = false,
): Promise<SoundboardCatalog> {
	const currentChannelId = getCurrentVoiceChannelId()
	const currentGuildId = currentChannelId
		? channelGuildId(getChannelRecord(currentChannelId))
		: ''
	const cacheKey = catalogCache?.complete ? '*' : currentGuildId
	if (
		!forceRefresh &&
		catalogCache &&
		(catalogCache.complete || catalogCacheGuildKey === cacheKey) &&
		Date.now() - catalogCacheAt < CATALOG_CACHE_TTL_MS
	) {
		return catalogCache
	}
	const native = readDiscordSoundboardStore()
	if (native?.complete && native.sounds.length > 0) {
		const catalog: SoundboardCatalog = {
			sounds: native.sounds,
			source: 'discord-store',
			complete: true,
		}
		catalogCache = catalog
		catalogCacheAt = Date.now()
		catalogCacheGuildKey = '*'
		return catalog
	}

	const http = getHttp()
	if (!http) {
		if (native && native.sounds.length > 0) {
			const partial: SoundboardCatalog = {
				sounds: native.sounds,
				source: 'discord-store',
				complete: false,
			}
			catalogCache = partial
			catalogCacheAt = Date.now()
			catalogCacheGuildKey = currentGuildId
			return partial
		}
		throw new Error(
			'O catálogo Soundboard do Discord não está disponível neste cliente.',
		)
	}

	const defaultsResponse = await http.HTTP.get({
		url: '/soundboard-default-sounds',
	})
	const defaults = parseSoundArray(defaultsResponse)
	const channelId = currentChannelId
	const guildId = currentGuildId
	let guildSounds: SoundboardSound[] = []
	if (guildId) {
		const guildResponse = await http.HTTP.get({
			url: `/guilds/${guildId}/soundboard-sounds`,
		})
		guildSounds = parseSoundArray(guildResponse, guildId)
	}
	const catalog: SoundboardCatalog = {
		sounds: mergeSounds(native?.sounds ?? [], guildSounds, defaults),
		source: native ? 'discord-store' : 'discord-api',
		complete: false,
	}
	catalogCache = catalog
	catalogCacheAt = Date.now()
	catalogCacheGuildKey = catalog.complete ? '*' : currentGuildId
	return catalog
}

function verifySoundFromCatalog(
	catalog: SoundboardCatalog,
	soundId: string,
	sourceGuildId: string,
): SoundboardSound {
	const selected = matchSoundboardSound(
		catalog.sounds,
		soundId,
		sourceGuildId,
	)
	if (!selected) {
		throw new Error(
			'Esse som não está disponível no catálogo atual do Soundboard ou a origem não corresponde. Atualize a lista e selecione novamente.',
		)
	}
	return selected
}

function retryAfterMs(response: unknown): number | undefined {
	const nested = ownValue(response, 'response')
	const body = responseBody(response)
	const headers = ownValue(response, 'headers') ?? ownValue(nested, 'headers')
	const raw =
		ownValue(headers, 'retry-after') ??
		ownValue(headers, 'Retry-After') ??
		ownValue(body, 'retry_after')
	if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
		return Math.min(86_400_000, Math.max(250, raw * 1000))
	}
	if (typeof raw === 'string' && raw.length <= 64) {
		const seconds = Number(raw)
		if (Number.isFinite(seconds) && seconds >= 0) {
			return Math.min(86_400_000, Math.max(250, seconds * 1000))
		}
		const date = Date.parse(raw)
		if (Number.isFinite(date))
			return Math.min(86_400_000, Math.max(250, date - Date.now()))
	}
	return undefined
}

/** Plays a local preview from Discord's CDN; this does not broadcast into the call. */
export async function previewSoundboardSound(soundId: string): Promise<void> {
	if (!isSoundboardSoundId(soundId)) {
		throw new Error('ID do som inválido; a prévia não foi iniciada.')
	}
	const catalog = await getAvailableSoundboardSounds()
	const listedSound = catalog.sounds.find(sound => sound.id === soundId)
	if (!listedSound)
		throw new Error('Esse som não existe no catálogo atual do Soundboard.')
	verifySoundFromCatalog(catalog, soundId, listedSound.sourceGuildId)
	const result: unknown = await callNativeMethod(
		`${PLUGIN_ID}.soundboard.preview`,
		[soundId],
	)
	if (
		!result ||
		typeof result !== 'object' ||
		ownValue(result, 'started') !== true
	) {
		const message = ownValue(result, 'error')
		throw new Error(
			typeof message === 'string'
				? safeDisplayText(message, 180)
				: 'A prévia local não pôde ser iniciada neste dispositivo.',
		)
	}
}

export async function stopSoundboardPreview(): Promise<void> {
	await callNativeMethod(`${PLUGIN_ID}.soundboard.stopPreview`, [])
}

export async function sendSoundboardSound(
	channelId: string,
	soundId: string,
	sourceGuildId = '',
): Promise<void> {
	if (
		!isDiscordSnowflake(channelId) ||
		!isSoundboardSoundId(soundId) ||
		(sourceGuildId !== '' && !isDiscordSnowflake(sourceGuildId))
	) {
		throw new Error('Canal ou som inválido; a reprodução foi cancelada.')
	}
	if (getCurrentVoiceChannelId() !== channelId) {
		throw new Error(
			'Entre no canal de voz de destino antes de transmitir o som.',
		)
	}
	const channelRecord = getChannelRecord(channelId)
	if (!channelRecord) {
		throw new Error('O estado atual do canal de voz não pôde ser validado.')
	}
	const broadcastKey = `${channelId}:${soundId}:${sourceGuildId}`
	const now = Date.now()
	if (now < discordRateLimitUntil) {
		const seconds = Math.max(
			1,
			Math.ceil((discordRateLimitUntil - now) / 1000),
		)
		throw new Error(
			`O Discord aplicou um limite temporário. Tente novamente em ${seconds}s.`,
		)
	}
	const lastSent = lastBroadcastAt.get(broadcastKey) ?? 0
	if (inFlightBroadcasts.size >= MAX_PARALLEL_BROADCASTS) {
		throw new Error(
			'Já existe uma transmissão em andamento; aguarde sua conclusão.',
		)
	}
	if (
		inFlightBroadcasts.has(broadcastKey) ||
		now - lastSent < BROADCAST_COOLDOWN_MS
	) {
		throw new Error(
			'Esse som acabou de ser enviado; aguarde antes de repetir.',
		)
	}

	inFlightBroadcasts.add(broadcastKey)
	try {
		// Re-resolve against Discord's current catalog. Persisted settings are not
		// authority: stale, forged or source-guild-mismatched IDs are rejected.
		const catalog = await getAvailableSoundboardSounds()
		verifySoundFromCatalog(catalog, soundId, sourceGuildId)
		if (
			getCurrentVoiceChannelId() !== channelId ||
			!getChannelRecord(channelId)
		) {
			throw new Error(
				'Sua conexão de voz mudou; o som não foi transmitido.',
			)
		}
		const http = getHttp()
		if (!http) throw new Error('A API HTTP do Discord não está disponível.')
		const body: { sound_id: string; source_guild_id?: string } = {
			sound_id: soundId,
		}
		if (sourceGuildId) body.source_guild_id = sourceGuildId
		const response: unknown = await http.HTTP.post({
			url: `/channels/${channelId}/send-soundboard-sound`,
			body,
		})
		const status = responseStatus(response)
		const payload = responseBody(response)
		const message = ownValue(payload, 'message')
		const code = ownValue(payload, 'code')
		if (
			(status !== undefined && (status < 200 || status >= 300)) ||
			(typeof message === 'string' && typeof code === 'number')
		) {
			if (status === 429) {
				discordRateLimitUntil =
					Date.now() + (retryAfterMs(response) ?? 5_000)
			}
			const friendly =
				status === 403
					? 'O Discord bloqueou o som: verifique SPEAK/USE_SOUNDBOARD/USE_EXTERNAL_SOUNDS e se você está conectado sem mute, deaf ou suppress.'
					: status === 404
						? 'Esse som não está mais disponível.'
						: status === 429
							? 'O Discord limitou a reprodução temporariamente; respeite o tempo informado antes de tentar de novo.'
							: status
								? `O Discord recusou a reprodução (HTTP ${status}).`
								: safeDisplayText(message, 180)
			throw new Error(friendly)
		}
		lastBroadcastAt.set(broadcastKey, Date.now())
		if (lastBroadcastAt.size > MAX_BROADCAST_TRACKING_KEYS) {
			const oldestKey = lastBroadcastAt.keys().next().value
			if (typeof oldestKey === 'string') lastBroadcastAt.delete(oldestKey)
		}
	} finally {
		inFlightBroadcasts.delete(broadcastKey)
	}
}

/** Broadcasts to the live voice channel; Discord delivers the effect to call participants. */
export async function broadcastSoundboardSoundInCurrentCall(
	soundId: string,
	sourceGuildId = '',
): Promise<void> {
	const channelId = getCurrentVoiceChannelId()
	if (!channelId)
		throw new Error('Entre em uma call antes de transmitir um som.')
	await sendSoundboardSound(channelId, soundId, sourceGuildId)
}

/**
 * Observes the current voice-channel store after Discord's voice-state dispatch.
 * The initial channel is treated as already joined so enabling/reloading the
 * plugin while inside a call never causes an unexpected sound.
 */
export function installSoundboardAutoPlay(): () => void {
	let previousChannelId = getCurrentVoiceChannelId() ?? ''
	let disposed = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const checkVoiceState = () => {
		if (disposed) return
		if (timer) clearTimeout(timer)
		timer = setTimeout(() => {
			timer = undefined
			if (disposed) return
			const channelId = getCurrentVoiceChannelId() ?? ''
			if (channelId === previousChannelId) return
			previousChannelId = channelId
			if (!channelId) return
			const settings = getSettings()
			if (!settings.soundboardAutoPlay || !settings.soundboardSoundId)
				return
			void sendSoundboardSound(
				channelId,
				settings.soundboardSoundId,
				settings.soundboardSourceGuildId,
			).catch(error => {
				addDiagnosticError('Soundboard automático', error)
				toast(
					`Não foi possível tocar “${safeDisplayText(settings.soundboardSoundName || 'som selecionado', 48)}”: ${safeDisplayText(error instanceof Error ? error.message : 'erro de reprodução', 150)}`,
					'critical',
				)
			})
		}, 400)
	}
	const unsubscribers = [
		subscribeFluxEvent('VOICE_STATE_UPDATE', checkVoiceState),
		subscribeFluxEvent('VOICE_STATE_UPDATES', checkVoiceState),
	]
	return () => {
		disposed = true
		if (timer) clearTimeout(timer)
		for (const unsubscribe of unsubscribers) {
			try {
				unsubscribe()
			} catch (error) {
				addDiagnosticError('Soundboard cleanup', error)
			}
		}
	}
}
