import { ToastActionCreators } from '@valenced/discord/actions'
import { Pressable, Text } from 'react-native'
import {
	canWithPermission,
	getChannelRecord,
	isVoiceChannelType,
	navigateToChannel,
	PERMISSION_VIEW_CHANNEL,
	subscribeFluxEvent,
	toast,
} from './discord'
import { NotificationDedupe, truncateLabel } from './pure/timeline'
import {
	hostProp,
	isDiscordSnowflake,
	safeDisplayText,
} from './pure/validation'
import { addDiagnosticError, getSettings, markHook } from './shared'

const TOAST_KEY_PREFIX = 'call-tools-ticket-'
const MAX_PENDING_TICKET_RESOLUTIONS = 50 // Discord permits at most 50 channels per category.
const dedupe = new NotificationDedupe(60_000, 50)
let installedAtMs = 0

interface TicketChannel {
	id: string
	guildId: string
	parentId: string
	name: string
}

function read(value: unknown, key: string): unknown {
	return hostProp(value, key)
}

function channelIdFromPayload(payload: unknown): string | undefined {
	const channel =
		read(payload, 'channel') ?? read(payload, 'channelRecord') ?? payload
	const id =
		read(channel, 'id') ??
		read(payload, 'channelId') ??
		read(payload, 'channel_id')
	return isDiscordSnowflake(id) ? id : undefined
}

function channelFromPayload(
	channelId: string,
	fallback: unknown,
): TicketChannel | undefined {
	if (!isDiscordSnowflake(channelId)) return undefined
	const stored = getChannelRecord(channelId)
	const channel = stored ?? fallback
	if (!channel || typeof channel !== 'object') return undefined
	const id = read(channel, 'id')
	if (id !== channelId) return undefined
	const guildId = read(channel, 'guild_id') ?? read(channel, 'guildId')
	const parentId = read(channel, 'parent_id') ?? read(channel, 'parentId')
	if (!isDiscordSnowflake(guildId) || !isDiscordSnowflake(parentId))
		return undefined
	const type = read(channel, 'type') ?? read(channel, 'channelType')
	if (type === 4 || isVoiceChannelType(type)) return undefined
	const rawName = read(channel, 'name')
	const safeName =
		typeof rawName === 'string' && rawName.length <= 256
			? safeDisplayText(rawName, 100) || 'ticket'
			: 'ticket'
	return { id, guildId, parentId, name: safeName }
}

function openTicket(channel: TicketChannel) {
	const record = getChannelRecord(channel.id)
	// An unavailable permission result is not an authorization grant.
	const currentGuildId =
		read(record, 'guild_id') ?? read(record, 'guildId')
	const currentParentId =
		read(record, 'parent_id') ?? read(record, 'parentId')
	const currentType = read(record, 'type') ?? read(record, 'channelType')
	if (
		!record ||
		read(record, 'id') !== channel.id ||
		currentGuildId !== channel.guildId ||
		currentParentId !== channel.parentId ||
		currentType === 4 ||
		isVoiceChannelType(currentType) ||
		canWithPermission(PERMISSION_VIEW_CHANNEL, record) !== true
	) {
		toast(
			'Não foi possível confirmar a permissão para ver esse canal.',
			'critical',
		)
		return
	}
	if (!navigateToChannel(channel.id)) {
		toast(
			'Não foi possível navegar até o canal nesta versão do Discord.',
			'critical',
		)
		addDiagnosticError('Ticket', 'ChannelRouter unavailable')
	}
}

function notifyNewTicket(channel: TicketChannel) {
	const settings = getSettings()
	if (!settings.ticketNotificationsEnabled) return
	if (settings.ticketCategoryId !== channel.parentId) return
	if (settings.ticketGuildId !== channel.guildId) return
	if (!dedupe.claim(channel.id, Date.now())) return

	const seconds = settings.ticketNotificationDurationSec
	const label = truncateLabel(channel.name, 40)
	const key = `${TOAST_KEY_PREFIX}${channel.id}`
	try {
		ToastActionCreators.open(key, {
			text: (
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`Abrir novo ticket ${safeDisplayText(channel.name, 80)}`}
					onPress={() => openTicket(channel)}
				>
					<Text numberOfLines={1}>
						🎫 Novo ticket: {label} · toque para abrir
					</Text>
				</Pressable>
			),
			icon: { alt: 'Ticket', src: '🎫', type: 'emoji' },
			variant: 'success',
			duration: seconds * 1000,
		})
	} catch (error) {
		addDiagnosticError('Notificação de ticket', error)
		toast(`Novo ticket aberto: ${label}`, 'success')
	}
}

/**
 * Watches CHANNEL_CREATE. Payloads are snapshotted and bounded; a delayed
 * store update is retried only for a bounded number of channels/timers.
 */
export function installTicketNotifications(): () => void {
	installedAtMs = Date.now()
	let active = true
	const retryTimers = new Set<ReturnType<typeof setTimeout>>()
	const pendingChannels = new Set<string>()
	const scheduleRetry = (
		channelId: string,
		callback: () => void,
		delayMs: number,
	) => {
		if (!active || retryTimers.size >= MAX_PENDING_TICKET_RESOLUTIONS)
			return false
		const timer = setTimeout(() => {
			retryTimers.delete(timer)
			if (active) callback()
			else pendingChannels.delete(channelId)
		}, delayMs)
		retryTimers.add(timer)
		return true
	}

	markHook('CHANNEL_CREATE listener', 'installing')
	const unsubscribe = subscribeFluxEvent('CHANNEL_CREATE', payload => {
		if (!active || Date.now() < installedAtMs) return
		const channelId = channelIdFromPayload(payload)
		if (!channelId || pendingChannels.has(channelId)) return
		const source =
			read(payload, 'channel') ??
			read(payload, 'channelRecord') ??
			payload
		// Copy only expected scalar fields; later mutation of a Flux payload does
		// not change the meaning of a scheduled retry.
		const fallback = {
			id: read(source, 'id'),
			guild_id:
				read(source, 'guild_id') ??
				read(source, 'guildId') ??
				read(payload, 'guildId') ??
				read(payload, 'guild_id'),
			parent_id: read(source, 'parent_id') ?? read(source, 'parentId'),
			type: read(source, 'type') ?? read(source, 'channelType'),
			name: read(source, 'name'),
		}
		pendingChannels.add(channelId)
		let attempt = 0
		const resolve = () => {
			if (!active) return false
			const channel = channelFromPayload(channelId, fallback)
			if (channel) {
				notifyNewTicket(channel)
				pendingChannels.delete(channelId)
				return true
			}
			return false
		}
		const retry = () => {
			if (!active) {
				pendingChannels.delete(channelId)
				return
			}
			if (resolve()) return
			attempt++
			if (attempt >= 5) {
				pendingChannels.delete(channelId)
				return
			}
			if (!scheduleRetry(channelId, retry, 100)) {
				pendingChannels.delete(channelId)
			}
		}
		if (!resolve() && !scheduleRetry(channelId, retry, 50)) {
			pendingChannels.delete(channelId)
		}
	})
	markHook('CHANNEL_CREATE listener', 'installed')
	return () => {
		active = false
		unsubscribe()
		for (const timer of retryTimers) clearTimeout(timer)
		retryTimers.clear()
		pendingChannels.clear()
		markHook('CHANNEL_CREATE listener', 'uninstalled')
	}
}
