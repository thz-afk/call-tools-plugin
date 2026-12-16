import { AlertActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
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
import { addDiagnosticError, getSettings, markHook } from './shared'

const ALERT_KEY_PREFIX = 'call-tools-ticket-'
const dedupe = new NotificationDedupe(60_000)
let installedAtMs = 0
const dismissTimers = new Map<string, ReturnType<typeof setTimeout>>()

interface TicketChannel {
	id: string
	guildId: string
	parentId: string
	name: string
}

function channelFromPayload(
	payload: Record<string, unknown>,
): TicketChannel | undefined {
	const raw = (payload.channel ?? payload.channelRecord ?? payload) as Record<
		string,
		unknown
	>
	const id = String(raw?.id ?? payload.channelId ?? payload.channel_id ?? '')
	if (!/^\d{5,25}$/.test(id)) return undefined
	const stored = getChannelRecord(id) as Record<string, unknown> | undefined
	const channel = (stored ?? raw) as Record<string, unknown>
	const guildId = String(
		channel.guild_id ??
			channel.guildId ??
			payload.guildId ??
			payload.guild_id ??
			'',
	)
	const parentId = String(
		channel.parent_id ??
			channel.parentId ??
			raw.parent_id ??
			raw.parentId ??
			'',
	)
	if (!/^\d{5,25}$/.test(guildId) || !/^\d{5,25}$/.test(parentId))
		return undefined
	const type = channel.type ?? channel.channelType
	if (type === 4 || isVoiceChannelType(type)) return undefined
	return {
		id,
		guildId,
		parentId,
		name: String(channel.name ?? raw.name ?? 'ticket'),
	}
}

function openTicket(channel: TicketChannel) {
	try {
		AlertActionCreators.dismissAlert(`${ALERT_KEY_PREFIX}${channel.id}`)
	} catch {}
	const record = getChannelRecord(channel.id)
	if (canWithPermission(PERMISSION_VIEW_CHANNEL, record) === false) {
		toast('Sem permissão para ver esse canal.', 'critical')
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
	if (String(settings.ticketCategoryId ?? '') !== channel.parentId) return
	if (String(settings.ticketGuildId ?? '') !== channel.guildId) return
	if (!dedupe.claim(channel.id, Date.now())) return

	const seconds = Math.min(
		15,
		Math.max(4, Number(settings.ticketNotificationDurationSec ?? 8)),
	)
	const label = truncateLabel(channel.name, 40)
	const key = `${ALERT_KEY_PREFIX}${channel.id}`
	try {
		AlertActionCreators.openAlert(
			key,
			<Design.AlertModal
				title="Novo ticket aberto"
				content={label}
				actions={
					<Design.AlertActionButton
						variant="primary"
						text="Abrir canal"
						onPress={() => openTicket(channel)}
					/>
				}
			/>,
		)
		const timer = setTimeout(() => {
			dismissTimers.delete(key)
			try {
				AlertActionCreators.dismissAlert(key)
			} catch {}
		}, seconds * 1000)
		dismissTimers.set(key, timer)
	} catch (error) {
		addDiagnosticError('Notificação de ticket', error)
		toast(`Novo ticket aberto: ${label}`, 'success')
	}
}

/**
 * Watches CHANNEL_CREATE for channels created after the plugin starts, in the
 * configured guild/category, and shows a clickable notification.
 */
export function installTicketNotifications(): () => void {
	installedAtMs = Date.now()
	markHook('CHANNEL_CREATE listener', 'installing')
	const unsubscribe = subscribeFluxEvent('CHANNEL_CREATE', payload => {
		if (Date.now() < installedAtMs) return
		const channelId = String(
			(payload.channel as { id?: unknown } | undefined)?.id ??
				payload.channelId ??
				payload.channel_id ??
				'',
		)
		if (!/^\d{5,25}$/.test(channelId)) return
		const resolve = () => {
			const channel = channelFromPayload(payload)
			if (channel) notifyNewTicket(channel)
			return Boolean(channel)
		}
		if (resolve()) return
		// The channel store reducer may lag the dispatch by a beat; retry briefly.
		let attempt = 0
		const retry = () => {
			if (attempt++ >= 5) return
			if (!resolve()) setTimeout(retry, 100)
		}
		setTimeout(retry, 50)
	})
	markHook('CHANNEL_CREATE listener', 'installed')
	return () => {
		unsubscribe()
		for (const timer of dismissTimers.values()) clearTimeout(timer)
		dismissTimers.clear()
	}
}
