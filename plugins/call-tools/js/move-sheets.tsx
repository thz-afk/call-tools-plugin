import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { BottomSheet as GorhomBottomSheet } from '@valenced/externals/gorhom'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Image, Pressable, Text, useWindowDimensions, View } from 'react-native'
import {
	canWithPermission,
	channelGuildId,
	copyText,
	getChannelRecord,
	getCurrentUserId,
	getGuildVoiceChannels,
	getVoiceParticipants,
	isVoiceChannelRecord,
	isVoiceChannelType,
	PERMISSION_CONNECT,
	PERMISSION_MOVE_MEMBERS,
	patchMemberVoiceChannel,
	toast,
} from './discord'
import { moveMembersSequentially } from './pure/move-logic'
import {
	cloneControlButtonWithX,
	hostProp,
	isDiscordSnowflake,
	safeDisplayText,
	snapshotHostControlButtons,
} from './pure/validation'
import { currentVoiceChannelId, SheetRecorderSection } from './recorder'
import { getSettings, markHook, setSettings } from './shared'
import type { VoiceDestination, VoiceParticipantInfo } from './discord'
import type { MoveAttemptResult } from './pure/move-logic'
import type { ControlButtonDescriptor } from './recorder'

const MOVE_SHEET_KEY = 'call-tools-move'
const { BottomSheetScrollView } = GorhomBottomSheet

export interface MoveSheetProps {
	sourceChannelId: string
	guildId: string
	sheetKey: string
}

const styles = {
	container: { flex: 1, paddingHorizontal: 16, paddingBottom: 16 },
	devPanel: {
		borderWidth: 1,
		borderColor: '#f0b232',
		borderRadius: 10,
		padding: 10,
		marginBottom: 10,
		backgroundColor: '#1e1f22',
	},
	devTitle: { color: '#f0b232', fontSize: 12, fontWeight: '700' as const },
	devText: { color: '#dbdee1', fontSize: 12, marginTop: 4 },
	devButtons: {
		flexDirection: 'row' as const,
		flexWrap: 'wrap' as const,
		gap: 8,
		marginTop: 8,
	},
	devButton: {
		backgroundColor: '#2b2d31',
		borderRadius: 8,
		paddingVertical: 8,
		paddingHorizontal: 10,
	},
	devButtonText: {
		color: '#f2f3f5',
		fontSize: 12,
		fontWeight: '700' as const,
	},
	title: {
		color: '#f2f3f5',
		fontSize: 17,
		fontWeight: '700' as const,
		marginTop: 8,
		marginBottom: 4,
	},
	subtitle: {
		color: '#b5bac1',
		fontSize: 13,
		lineHeight: 18,
		marginBottom: 12,
	},
	row: {
		minHeight: 56,
		flexDirection: 'row' as const,
		alignItems: 'center' as const,
		paddingHorizontal: 10,
		paddingVertical: 7,
		borderRadius: 10,
		marginBottom: 4,
	},
	rowSelected: { backgroundColor: '#243c31' },
	avatar: {
		width: 38,
		height: 38,
		borderRadius: 19,
		backgroundColor: '#343943',
	},
	avatarFallback: {
		width: 38,
		height: 38,
		borderRadius: 19,
		backgroundColor: '#5865f2',
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
	},
	avatarText: { color: '#ffffff', fontWeight: '700' as const },
	name: { color: '#f2f3f5', fontSize: 14, fontWeight: '600' as const },
	username: { color: '#b5bac1', fontSize: 11, marginTop: 2 },
	checkbox: {
		width: 23,
		height: 23,
		borderRadius: 7,
		borderWidth: 1,
		borderColor: '#727986',
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
	},
	checkboxActive: { backgroundColor: '#248a55', borderColor: '#248a55' },
	checkmark: { color: '#ffffff', fontSize: 15, fontWeight: '800' as const },
	buttons: { flexDirection: 'row' as const, gap: 10, paddingTop: 12 },
	button: {
		flex: 1,
		minHeight: 46,
		borderRadius: 10,
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
		paddingHorizontal: 10,
	},
	cancelButton: { backgroundColor: '#41444b' },
	primaryButton: { backgroundColor: '#248a55' },
	dangerButton: { backgroundColor: '#da373c' },
	disabledButton: { opacity: 0.45 },
	cancelText: {
		color: '#f2f3f5',
		fontSize: 13,
		fontWeight: '700' as const,
		textAlign: 'center' as const,
	},
	primaryText: {
		color: '#ffffff',
		fontSize: 13,
		fontWeight: '700' as const,
		textAlign: 'center' as const,
	},
	hint: {
		color: '#b5bac1',
		fontSize: 13,
		lineHeight: 19,
		paddingVertical: 8,
	},
	errorText: { color: '#f0a5a5', fontSize: 13, lineHeight: 19 },
	successText: { color: '#57f287', fontSize: 13, lineHeight: 19 },
	destMeta: { color: '#949ba4', fontSize: 11, marginTop: 2 },
	confirmCard: {
		backgroundColor: '#20242c',
		borderColor: '#3b414b',
		borderWidth: 1,
		borderRadius: 12,
		padding: 12,
		marginTop: 4,
	},
	confirmEyebrow: {
		color: '#aeb6c2',
		fontSize: 10,
		fontWeight: '800' as const,
		letterSpacing: 0.7,
		textTransform: 'uppercase' as const,
	},
	confirmTitle: {
		color: '#f2f3f5',
		fontSize: 15,
		fontWeight: '800' as const,
		marginTop: 4,
		marginBottom: 10,
	},
	confirmRoute: {
		backgroundColor: '#2b3039',
		borderRadius: 9,
		padding: 9,
		marginBottom: 10,
	},
	confirmRouteLabel: { color: '#9da6b2', fontSize: 10, marginBottom: 2 },
	confirmRouteValue: {
		color: '#f2f3f5',
		fontSize: 12,
		fontWeight: '700' as const,
	},
	confirmPerson: {
		flexDirection: 'row' as const,
		alignItems: 'center' as const,
		paddingVertical: 5,
		borderTopWidth: 1,
		borderTopColor: '#343a44',
	},
	confirmPersonName: {
		color: '#e5e7eb',
		fontSize: 12,
		fontWeight: '600' as const,
		flex: 1,
	},
	confirmPersonId: { color: '#8993a1', fontSize: 10, marginLeft: 8 },
	confirmNotice: {
		color: '#c8d0da',
		backgroundColor: '#292f3a',
		borderRadius: 8,
		padding: 9,
		fontSize: 11,
		lineHeight: 16,
		marginTop: 8,
	},
}

function wait(ms: number, isCancelled?: () => boolean): Promise<void> {
	return new Promise(resolve => {
		const deadline = Date.now() + ms
		const poll = () => {
			if (isCancelled?.() || Date.now() >= deadline) {
				resolve()
				return
			}
			setTimeout(poll, Math.min(250, Math.max(1, deadline - Date.now())))
		}
		poll()
	})
}

export function openMoveSheet(sourceChannelId: string, guildId: string) {
	ActionSheetActionCreators.openLazy(
		Promise.resolve({ default: MoveSheet }),
		MOVE_SHEET_KEY,
		{ sourceChannelId, guildId, sheetKey: MOVE_SHEET_KEY },
	)
}

function MemberRow({
	participant,
	selected,
	onToggle,
}: {
	participant: VoiceParticipantInfo
	selected: boolean
	onToggle: () => void
}) {
	const showAvatars = getSettings().showAvatars
	return (
		<Pressable
			accessibilityRole="checkbox"
			accessibilityState={{ checked: selected }}
			onPress={onToggle}
			style={[styles.row, selected ? styles.rowSelected : null]}
		>
			{showAvatars && participant.avatarUrl ? (
				<Image
					source={{ uri: participant.avatarUrl }}
					style={styles.avatar}
				/>
			) : (
				<View style={styles.avatarFallback}>
					<Text style={styles.avatarText}>
						{participant.name.slice(0, 1).toUpperCase()}
					</Text>
				</View>
			)}
			<View style={{ flex: 1, marginLeft: 10, marginRight: 10 }}>
				<Text style={styles.name} numberOfLines={1}>
					{safeDisplayText(participant.name)}
					{participant.nameHasHiddenFormatting ? ' ⚠' : ''}
				</Text>
				<Text style={styles.username} numberOfLines={1}>
					@{safeDisplayText(participant.username)}
					{participant.usernameHasHiddenFormatting ? ' ⚠' : ''} · ID{' '}
					{participant.id}
				</Text>
			</View>
			<View
				style={[
					styles.checkbox,
					selected ? styles.checkboxActive : null,
				]}
			>
				{selected ? <Text style={styles.checkmark}>✓</Text> : null}
			</View>
		</Pressable>
	)
}

function DestinationRow({
	destination,
	confirming,
	effectiveGuildId,
	chosenPeople,
	sourceName,
	canMove,
	onSelect,
	onBack,
	onConfirm,
}: {
	destination: VoiceDestination
	confirming: boolean
	effectiveGuildId: string
	chosenPeople: VoiceParticipantInfo[]
	sourceName: string
	canMove: boolean
	onSelect: () => void
	onBack: () => void
	onConfirm: () => void
}) {
	const destinationRecord = getChannelRecord(destination.id)
	const connectOk =
		canWithPermission(PERMISSION_CONNECT, destinationRecord) === true &&
		channelGuildId(destinationRecord) === effectiveGuildId
	return (
		<View>
			<Pressable
				accessibilityRole="button"
				accessibilityState={{ selected: confirming }}
				style={[styles.row, confirming ? styles.rowSelected : null]}
				onPress={() => onSelect()}
			>
				<View style={{ flex: 1 }}>
					<Text style={styles.name} numberOfLines={1}>
						{safeDisplayText(destination.name)}
					</Text>
					<Text style={styles.destMeta}>
						{destination.type === 13
							? 'Canal de palco'
							: 'Canal de voz'}
						{destination.userLimit > 0
							? ` · limite de ${destination.userLimit}`
							: ''}
					</Text>
					{!connectOk ? (
						<Text style={styles.errorText}>
							permissão CONNECT não confirmada
						</Text>
					) : null}
				</View>
				<Text
					style={{
						color: '#949ba4',
						fontSize: 18,
					}}
				>
					›
				</Text>
			</Pressable>
			{confirming ? (
				<View
					style={{
						paddingHorizontal: 4,
						paddingBottom: 10,
					}}
				>
					<View style={styles.confirmCard}>
						<Text style={styles.confirmEyebrow}>
							Revisar movimentação
						</Text>
						<Text style={styles.confirmTitle}>
							Mover {chosenPeople.length} participante(s)?
						</Text>
						<View style={styles.confirmRoute}>
							<Text style={styles.confirmRouteLabel}>DE</Text>
							<Text
								style={styles.confirmRouteValue}
								numberOfLines={1}
							>
								{safeDisplayText(sourceName)}
							</Text>
							<Text
								style={[
									styles.confirmRouteLabel,
									{
										marginTop: 8,
									},
								]}
							>
								PARA
							</Text>
							<Text
								style={styles.confirmRouteValue}
								numberOfLines={1}
							>
								{safeDisplayText(destination.name)}
							</Text>
						</View>
						{chosenPeople.map(person => (
							<View key={person.id} style={styles.confirmPerson}>
								<Text
									style={styles.confirmPersonName}
									numberOfLines={1}
								>
									{safeDisplayText(person.name)}
									{person.nameHasHiddenFormatting ? ' ⚠' : ''}
									{' · @'}
									{safeDisplayText(person.username)}
								</Text>
								<Text style={styles.confirmPersonId}>
									ID {person.id}
								</Text>
							</View>
						))}
						<Text style={styles.confirmNotice}>
							Os IDs identificam os destinatários; nomes podem
							mudar. O Discord ainda valida as permissões no
							servidor. A operação será feita um por um.
						</Text>
					</View>
					<View style={styles.buttons}>
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={() => onBack()}
						>
							<Text style={styles.cancelText}>Voltar</Text>
						</Pressable>
						<Pressable
							style={[
								styles.button,
								styles.primaryButton,
								!connectOk || !canMove
									? styles.disabledButton
									: null,
							]}
							disabled={!connectOk || !canMove}
							onPress={() => onConfirm()}
						>
							<Text style={styles.primaryText}>
								Confirmar movimentação
							</Text>
						</Pressable>
					</View>
				</View>
			) : null}
		</View>
	)
}

function MembersScreen({
	participants,
	selected,
	chosenCount,
	canMove,
	loadError,
	sourceChannelId,
	onToggle,
	onClearSelection,
	onChooseDestination,
}: {
	participants: VoiceParticipantInfo[]
	selected: Set<string>
	chosenCount: number
	canMove: boolean
	loadError: string | null
	sourceChannelId: string
	onToggle: (userId: string) => void
	onClearSelection: () => void
	onChooseDestination: () => void
}) {
	return (
		<>
			<Text style={styles.subtitle}>
				{chosenCount} selecionado(s). A movimentação acontece um por um,
				com verificação da call de origem antes de cada requisição.
			</Text>
			{!canMove ? (
				<Text style={styles.errorText}>
					A permissão MOVE_MEMBERS não pôde ser confirmada neste
					canal; a movimentação ficará bloqueada.
				</Text>
			) : null}
			{loadError ? (
				<Text style={styles.errorText}>{loadError}</Text>
			) : null}
			<BottomSheetScrollView
				style={{
					flex: 1,
				}}
				contentContainerStyle={{ paddingBottom: 8 }}
				keyboardShouldPersistTaps="handled"
				showsVerticalScrollIndicator={true}
			>
				{participants.map(participant => (
					<MemberRow
						key={participant.id}
						participant={participant}
						selected={selected.has(participant.id)}
						onToggle={() => onToggle(participant.id)}
					/>
				))}
			</BottomSheetScrollView>
			<SheetRecorderSection channelId={sourceChannelId} />
			<View style={styles.buttons}>
				<Pressable
					style={[styles.button, styles.cancelButton]}
					onPress={onClearSelection}
				>
					<Text style={styles.cancelText}>Cancelar seleção</Text>
				</Pressable>
				<Pressable
					style={[
						styles.button,
						styles.primaryButton,
						chosenCount === 0 || !canMove
							? styles.disabledButton
							: null,
					]}
					disabled={chosenCount === 0 || !canMove}
					onPress={onChooseDestination}
				>
					<Text style={styles.primaryText}>Escolher destino</Text>
				</Pressable>
			</View>
		</>
	)
}

function DestinationsScreen({
	destinations,
	effectiveGuildId,
	confirmDestination,
	chosenPeople,
	sourceName,
	canMove,
	loadingDestinations,
	destinationsError,
	onSelectDestination,
	onClearConfirm,
	onBackToMembers,
	onClose,
	onConfirmDestination,
}: {
	destinations: VoiceDestination[]
	effectiveGuildId: string
	confirmDestination: VoiceDestination | null
	chosenPeople: VoiceParticipantInfo[]
	sourceName: string
	canMove: boolean
	loadingDestinations: boolean
	destinationsError: string | null
	onSelectDestination: (destination: VoiceDestination) => void
	onClearConfirm: () => void
	onBackToMembers: () => void
	onClose: () => void
	onConfirmDestination: (destination: VoiceDestination) => void
}) {
	return (
		<>
			<Text style={styles.subtitle}>
				Selecionados: {chosenPeople.length}. Escolha um destino para
				revisar a operação.
			</Text>
			{!canMove ? (
				<Text style={styles.errorText}>
					A permissão MOVE_MEMBERS não pôde ser confirmada neste
					canal; a movimentação ficará bloqueada.
				</Text>
			) : null}
			{loadingDestinations ? (
				<Text style={styles.hint}>Carregando canais de voz...</Text>
			) : null}
			{destinationsError ? (
				<Text style={styles.errorText}>{destinationsError}</Text>
			) : null}
			<BottomSheetScrollView
				style={{ flex: 1 }}
				contentContainerStyle={{ paddingBottom: 8 }}
				keyboardShouldPersistTaps="handled"
				showsVerticalScrollIndicator={true}
			>
				{destinations.map(destination => (
					<DestinationRow
						key={destination.id}
						destination={destination}
						confirming={confirmDestination?.id === destination.id}
						effectiveGuildId={effectiveGuildId}
						chosenPeople={chosenPeople}
						sourceName={sourceName}
						canMove={canMove}
						onSelect={() => onSelectDestination(destination)}
						onBack={onClearConfirm}
						onConfirm={() => onConfirmDestination(destination)}
					/>
				))}
			</BottomSheetScrollView>
			<View style={styles.buttons}>
				<Pressable
					style={[styles.button, styles.cancelButton]}
					onPress={onBackToMembers}
				>
					<Text style={styles.cancelText}>Voltar à seleção</Text>
				</Pressable>
				<Pressable
					style={[styles.button, styles.cancelButton]}
					onPress={onClose}
				>
					<Text style={styles.cancelText}>Fechar</Text>
				</Pressable>
			</View>
		</>
	)
}

export function MoveSheet({
	sourceChannelId,
	guildId,
	sheetKey,
}: MoveSheetProps) {
	const [screen, setScreen] = useState<'members' | 'destinations' | 'result'>(
		'members',
	)
	const [participants, setParticipants] = useState<VoiceParticipantInfo[]>([])
	const [selected, setSelected] = useState<Set<string>>(new Set())
	const [destinations, setDestinations] = useState<VoiceDestination[]>([])
	const [destinationsError, setDestinationsError] = useState<string | null>(
		null,
	)
	const [loadingDestinations, setLoadingDestinations] = useState(false)
	const [confirmDestination, setConfirmDestination] =
		useState<VoiceDestination | null>(null)
	const [results, setResults] = useState<MoveAttemptResult[]>([])
	const [moving, setMoving] = useState(false)
	const cancelRef = useRef(false)
	const movingRef = useRef(false)
	const sheetRef = useRef<{
		expandActionSheet: () => void
		closeActionSheet: (force?: boolean) => void
		collapseActionSheet: () => void
		snapToIndex: (index: number) => void
	} | null>(null)
	const [loadError, setLoadError] = useState<string | null>(null)
	const { height: windowHeight } = useWindowDimensions()
	const [devSheet, setDevSheet] = useState(() => {
		const current = getSettings()
		return {
			enabled: current.devSheetEnabled,
			heightPercent: current.devSheetHeightPercent,
			useContainerProps: current.devSheetUseContainerProps,
			fixedContainer: current.devSheetFixedContainer,
		}
	})
	const sheetHeightPercent = devSheet.enabled ? devSheet.heightPercent : 100
	const sheetHeight = Math.round((windowHeight * sheetHeightPercent) / 100)
	const updateDevSheet = (patch: Partial<typeof devSheet>) => {
		const next = { ...devSheet, ...patch }
		setDevSheet(next)
		setSettings({
			devSheetEnabled: next.enabled,
			devSheetHeightPercent: next.heightPercent,
			devSheetUseContainerProps: next.useContainerProps,
			devSheetFixedContainer: next.fixedContainer,
		})
	}
	const copyDevConfig = async () => {
		const text = [
			`Call Tools dev sheet windowHeight=${Math.round(windowHeight)}dp percent=${sheetHeightPercent} height=${sheetHeight}dp`,
			`containerProps=${devSheet.useContainerProps ? 'on' : 'off'} fixedContainer=${devSheet.fixedContainer ? 'on' : 'off'} startExpanded=true handleDisabled=true`,
		].join(' | ')
		try {
			await copyText(text)
			toast('Configuração dev copiada.', 'success')
		} catch {
			toast('Não foi possível copiar a configuração dev.', 'critical')
		}
	}

	const sourceChannel = useMemo(
		() => getChannelRecord(sourceChannelId),
		[sourceChannelId],
	)
	const effectiveGuildId = guildId || channelGuildId(sourceChannel)
	const movePermission = canWithPermission(
		PERMISSION_MOVE_MEMBERS,
		sourceChannel,
	)
	const currentUserId = getCurrentUserId()

	useEffect(() => {
		try {
			const channel =
				sourceChannel ??
				({ id: sourceChannelId, guild_id: effectiveGuildId } as never)
			const all = getVoiceParticipants(channel, getSettings().showAvatars)
			// Moving yourself through the member endpoint is not a moderation
			// action; keep the picker to everyone else.
			setParticipants(all.filter(p => p.id !== currentUserId))
			if (!all.length)
				setLoadError(
					'Nenhum participante encontrado na call de origem.',
				)
		} catch {
			setLoadError(
				'Não foi possível validar a lista de participantes nesta versão do Discord.',
			)
		}
	}, [sourceChannel, sourceChannelId, effectiveGuildId, currentUserId])

	// The sheet can open at its initial (lower) snap when the participant
	// list is not loaded yet, the window height has not settled, or the
	// screen changes; force the expanded snap in all of those cases so
	// the picker always opens at the top and never shrinks between steps.
	useEffect(() => {
		if (participants.length > 0 || screen === 'members') {
			sheetRef.current?.expandActionSheet?.()
		}
	}, [
		participants.length,
		screen,
		windowHeight,
		devSheet.enabled,
		devSheet.heightPercent,
		devSheet.useContainerProps,
		devSheet.fixedContainer,
	])

	const chosen = participants.filter(p => selected.has(p.id))

	const toggle = (userId: string) => {
		setSelected(current => {
			const next = new Set(current)
			if (next.has(userId)) next.delete(userId)
			else next.add(userId)
			return next
		})
	}

	const loadDestinations = async () => {
		setScreen('destinations')
		setLoadingDestinations(true)
		setDestinationsError(null)
		try {
			const channels = await getGuildVoiceChannels(effectiveGuildId)
			setDestinations(channels.filter(c => c.id !== sourceChannelId))
			if (!channels.length)
				setDestinationsError(
					'Nenhum canal de voz encontrado no servidor.',
				)
		} catch (error) {
			setDestinationsError(
				`Não foi possível carregar os canais de voz: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		} finally {
			setLoadingDestinations(false)
		}
	}

	const confirmMove = async (destination: VoiceDestination) => {
		if (movingRef.current) return
		if (
			!isDiscordSnowflake(effectiveGuildId) ||
			!isDiscordSnowflake(sourceChannelId) ||
			!isDiscordSnowflake(destination.id) ||
			chosen.length === 0 ||
			chosen.some(person => !isDiscordSnowflake(person.id))
		) {
			toast('A seleção ou os IDs dos canais não são válidos.', 'critical')
			return
		}
		if (
			destination.id === sourceChannelId ||
			!isVoiceChannelType(destination.type)
		) {
			toast(
				'O destino precisa ser outro canal de voz do mesmo servidor.',
				'critical',
			)
			return
		}

		const destinationRecord = getChannelRecord(destination.id)
		const sourceRecord = getChannelRecord(sourceChannelId)
		if (
			!destinationRecord ||
			!sourceRecord ||
			channelGuildId(destinationRecord) !== effectiveGuildId ||
			channelGuildId(sourceRecord) !== effectiveGuildId ||
			!isVoiceChannelRecord(destinationRecord)
		) {
			toast(
				'Não foi possível validar a origem e o destino no mesmo servidor.',
				'critical',
			)
			return
		}
		if (
			canWithPermission(PERMISSION_MOVE_MEMBERS, sourceRecord) !== true ||
			canWithPermission(PERMISSION_CONNECT, destinationRecord) !== true
		) {
			toast(
				'Permissões MOVE_MEMBERS e CONNECT precisam ser confirmadas antes da movimentação.',
				'critical',
			)
			return
		}

		movingRef.current = true
		setScreen('result')
		setMoving(true)
		setResults([])
		cancelRef.current = false
		try {
			const outcomes = await moveMembersSequentially(
				chosen.map(person => person.id),
				{
					patch: userId =>
						patchMemberVoiceChannel(
							effectiveGuildId,
							userId,
							destination.id,
						),
					isStillInSource: userId => {
						const currentSource =
							getChannelRecord(sourceChannelId) ?? sourceRecord
						return getVoiceParticipants(currentSource, false).some(
							person => person.id === userId,
						)
					},
					canMove: () => {
						const currentSource = getChannelRecord(sourceChannelId)
						const currentDestination = getChannelRecord(
							destination.id,
						)
						return (
							!!currentSource &&
							!!currentDestination &&
							channelGuildId(currentSource) ===
								effectiveGuildId &&
							channelGuildId(currentDestination) ===
								effectiveGuildId &&
							isVoiceChannelRecord(currentDestination) &&
							canWithPermission(
								PERMISSION_MOVE_MEMBERS,
								currentSource,
							) === true &&
							canWithPermission(
								PERMISSION_CONNECT,
								currentDestination,
							) === true
						)
					},
					wait,
					onProgress: result => {
						setResults(previous => [...previous, result])
					},
				},
				{ isCancelled: () => cancelRef.current },
			)
			setResults(outcomes)
		} catch (error) {
			toast(
				`Falha ao mover: ${error instanceof Error ? error.message : String(error)}`,
				'critical',
			)
		} finally {
			movingRef.current = false
			setMoving(false)
		}
	}

	const close = () => {
		if (movingRef.current) cancelRef.current = true
		ActionSheetActionCreators.hideActionSheet(sheetKey)
	}
	const nameOf = (userId: string) =>
		participants.find(p => p.id === userId)?.name ?? userId

	const stageTitle =
		screen === 'members'
			? 'Mover participantes'
			: screen === 'destinations'
				? 'Canal de destino'
				: moving
					? 'Movendo participante...'
					: 'Resultado'

	return (
		<Design.BottomSheet
			startExpanded
			startHeight={sheetHeight}
			maxHeight={sheetHeight}
			handleDisabled
			containerHeight={
				devSheet.enabled && devSheet.useContainerProps
					? sheetHeight
					: undefined
			}
			contentHeight={
				devSheet.enabled && devSheet.useContainerProps
					? sheetHeight
					: undefined
			}
			ref={sheetRef}
		>
			<View
				style={[
					styles.container,
					devSheet.enabled && devSheet.fixedContainer
						? { height: sheetHeight }
						: null,
				]}
			>
				<View
					style={{
						flexDirection: 'row',
						alignItems: 'center',
						justifyContent: 'space-between',
						paddingTop: 4,
						paddingBottom: 4,
					}}
				>
					<Text style={styles.title}>{stageTitle}</Text>
					<Pressable
						accessibilityRole="button"
						accessibilityLabel="Fechar"
						onPress={close}
						style={{
							width: 36,
							height: 36,
							borderRadius: 18,
							alignItems: 'center',
							justifyContent: 'center',
							backgroundColor: '#2b2d31',
						}}
					>
						<Text
							style={{
								color: '#f2f3f5',
								fontSize: 16,
								fontWeight: '700' as const,
							}}
						>
							✕
						</Text>
					</Pressable>
				</View>
				{devSheet.enabled ? (
					<View style={styles.devPanel}>
						<Text style={styles.devTitle}>
							MODO DEV — dimensionamento da folha
						</Text>
						<Text style={styles.devText}>
							windowHeight={Math.round(windowHeight)}dp · altura=
							{sheetHeightPercent}% ({sheetHeight}dp)
						</Text>
						<Text style={styles.devText}>
							containerHeight/contentHeight:{' '}
							{devSheet.useContainerProps ? 'ON' : 'OFF'} ·
							container:{' '}
							{devSheet.fixedContainer ? 'fixo' : 'flex'}
						</Text>
						<View style={styles.devButtons}>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Diminuir altura da folha em 5%"
								style={styles.devButton}
								onPress={() =>
									updateDevSheet({
										heightPercent: Math.max(
											30,
											devSheet.heightPercent - 5,
										),
									})
								}
							>
								<Text style={styles.devButtonText}>
									Altura −5%
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Aumentar altura da folha em 5%"
								style={styles.devButton}
								onPress={() =>
									updateDevSheet({
										heightPercent: Math.min(
											100,
											devSheet.heightPercent + 5,
										),
									})
								}
							>
								<Text style={styles.devButtonText}>
									Altura +5%
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Alternar containerHeight e contentHeight"
								style={styles.devButton}
								onPress={() =>
									updateDevSheet({
										useContainerProps:
											!devSheet.useContainerProps,
									})
								}
							>
								<Text style={styles.devButtonText}>
									Props container:{' '}
									{devSheet.useContainerProps ? 'ON' : 'OFF'}
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Alternar container fixo ou flex"
								style={styles.devButton}
								onPress={() =>
									updateDevSheet({
										fixedContainer:
											!devSheet.fixedContainer,
									})
								}
							>
								<Text style={styles.devButtonText}>
									Container:{' '}
									{devSheet.fixedContainer ? 'fixo' : 'flex'}
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Expandir folha agora"
								style={styles.devButton}
								onPress={() =>
									sheetRef.current?.expandActionSheet?.()
								}
							>
								<Text style={styles.devButtonText}>
									Expandir agora
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								accessibilityLabel="Copiar configuração dev"
								style={styles.devButton}
								onPress={() => void copyDevConfig()}
							>
								<Text style={styles.devButtonText}>
									Copiar config
								</Text>
							</Pressable>
						</View>
					</View>
				) : null}
				{screen === 'members' && (
					<MembersScreen
						participants={participants}
						selected={selected}
						chosenCount={chosen.length}
						canMove={movePermission === true}
						loadError={loadError}
						sourceChannelId={sourceChannelId}
						onToggle={toggle}
						onClearSelection={() => setSelected(new Set())}
						onChooseDestination={loadDestinations}
					/>
				)}

				{screen === 'destinations' && (
					<DestinationsScreen
						destinations={destinations}
						effectiveGuildId={effectiveGuildId}
						confirmDestination={confirmDestination}
						chosenPeople={chosen}
						sourceName={sourceChannel?.name ?? sourceChannelId}
						canMove={movePermission === true}
						loadingDestinations={loadingDestinations}
						destinationsError={destinationsError}
						onSelectDestination={setConfirmDestination}
						onClearConfirm={() => setConfirmDestination(null)}
						onBackToMembers={() => setScreen('members')}
						onClose={close}
						onConfirmDestination={destination =>
							void confirmMove(destination)
						}
					/>
				)}

				{screen === 'result' && (
					<>
						<View>
							{results.map(result => (
								<View
									key={result.userId}
									style={{ paddingVertical: 6 }}
								>
									<Text
										style={
											result.ok
												? styles.successText
												: styles.errorText
										}
									>
										{result.ok ? '✓' : '✗'}{' '}
										{nameOf(result.userId)} · ID{' '}
										{result.userId}
									</Text>
									<Text style={styles.hint}>
										{result.message}
										{result.status
											? ` (HTTP ${result.status})`
											: ''}
									</Text>
								</View>
							))}
							{!results.length ? (
								<Text style={styles.hint}>Movendo...</Text>
							) : null}
						</View>
						{moving ? (
							<View style={styles.buttons}>
								<Pressable
									style={[styles.button, styles.cancelButton]}
									onPress={() => {
										cancelRef.current = true
									}}
								>
									<Text style={styles.cancelText}>
										Cancelar restantes
									</Text>
								</Pressable>
							</View>
						) : null}
						<View style={styles.buttons}>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								disabled={moving}
								onPress={() => {
									setScreen('members')
									setResults([])
									setConfirmDestination(null)
								}}
							>
								<Text style={styles.cancelText}>
									Voltar à seleção
								</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.primaryButton]}
								onPress={close}
							>
								<Text style={styles.primaryText}>Fechar</Text>
							</Pressable>
						</View>
					</>
				)}
			</View>
		</Design.BottomSheet>
	)
}

// ---------------------------------------------------------------------------
// Classic picker entry points (call-bar button + voice-channel long-press)
// ---------------------------------------------------------------------------

export interface MoveSource {
	id: string
	name: string
	guildId: string
}

/**
 * Opens the classic move BottomSheet for a voice channel. Validates that the
 * channel has other participants before opening, so the sheet never opens
 * empty without explanation.
 */
export function openMovePicker(source: MoveSource): boolean {
	if (
		!isDiscordSnowflake(source?.id) ||
		!isDiscordSnowflake(source?.guildId)
	) {
		markHook('move.open', 'invalid source')
		toast('Não consegui identificar o canal de origem.', 'critical')
		return false
	}
	const record = getChannelRecord(source.id)
	if (
		!record ||
		channelGuildId(record) !== source.guildId ||
		!isVoiceChannelRecord(record)
	) {
		markHook('move.open', 'source channel not validated')
		toast('Não consegui validar o canal de voz de origem.', 'critical')
		return false
	}
	const participants = record
		? getVoiceParticipants(record, false).filter(
				p => p.id !== getCurrentUserId(),
			)
		: []
	if (!participants.length) {
		markHook('move.open', 'no participants')
		toast(
			'Não consegui ler outras pessoas nesta call. Entre numa call de servidor e tente novamente.',
			'critical',
		)
		return false
	}
	markHook('move.open', 'opened')
	openMoveSheet(source.id, source.guildId)
	return true
}

export function openMovePickerFromCurrentCall(): boolean {
	const channelId = currentVoiceChannelId()
	if (!channelId) {
		markHook('move.open', 'no current voice channel')
		toast(
			'Entre em uma call de servidor antes de mover participantes.',
			'critical',
		)
		return false
	}
	const record = getChannelRecord(channelId)
	if (!record) {
		markHook('move.open', 'channel record not found')
		toast('Não consegui identificar a call atual.', 'critical')
		return false
	}
	return openMovePicker({
		id: channelId,
		name: String(hostProp(record, 'name') ?? channelId),
		guildId: channelGuildId(record),
	})
}

const MOVE_BUTTON_KEY = 'connected-move'

/** Call-bar shortcut that opens the classic picker (not an inline mode). */
export function MoveModeButton({
	descriptor,
}: {
	descriptor: ControlButtonDescriptor
}) {
	const width =
		descriptor.width && descriptor.width > 0 ? descriptor.width : 48
	const height =
		descriptor.height && descriptor.height > 0 ? descriptor.height : 48
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel="Mover participantes entre calls"
			onPress={() => {
				openMovePickerFromCurrentCall()
			}}
			style={{
				position: 'absolute',
				left: descriptor.x ?? 0,
				top: descriptor.y ?? 0,
				width,
				height,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			<Text
				style={{
					color: '#f2f3f5',
					fontSize: 10,
					fontWeight: '800' as const,
				}}
			>
				Mover
			</Text>
		</Pressable>
	)
}

/**
 * Inserts the Mover descriptor right after REC (or the mic button) and shifts
 * the following descriptors, cloning instead of mutating Discord's memoized
 * array.
 */
export function insertMoveButton(
	buttons: ControlButtonDescriptor[],
): ControlButtonDescriptor[] {
	const list = snapshotHostControlButtons(buttons, 64) as
		| ControlButtonDescriptor[]
		| null
	if (!list) return buttons
	if (list.some(b => hostProp(b, 'key') === MOVE_BUTTON_KEY)) return buttons
	if (
		!list.some(b => {
			const k = hostProp(b, 'key')
			return typeof k === 'string' && k.startsWith('connected-')
		})
	)
		return buttons

	const anchorIndex = list.findIndex(b =>
		[
			'connected-rec',
			'connected-mic',
			'connected-ptt',
			'connected-video',
		].includes(String(hostProp(b, 'key') ?? '')),
	)
	const anchorPos = Math.max(anchorIndex, 0)
	const anchor = list[anchorPos]
	const anchorWidth = hostProp(anchor, 'width')
	const anchorHeight = hostProp(anchor, 'height')
	const anchorX = hostProp(anchor, 'x')
	const anchorY = hostProp(anchor, 'y')
	const width =
		typeof anchorWidth === 'number' && anchorWidth > 0 ? anchorWidth : 48
	const height =
		typeof anchorHeight === 'number' && anchorHeight > 0
			? anchorHeight
			: width

	let gap = 8
	const byX = [...list].sort(
		(a, b) => Number(hostProp(a, 'x') ?? 0) - Number(hostProp(b, 'x') ?? 0),
	)
	for (let i = 0; i + 1 < byX.length; i++) {
		const current = byX[i]
		const next = byX[i + 1]
		const cw = hostProp(current, 'width')
		const cx = hostProp(current, 'x')
		const nx = hostProp(next, 'x')
		if (
			typeof cw === 'number' &&
			cw > 0 &&
			typeof nx === 'number' &&
			typeof cx === 'number'
		) {
			const value = nx - (cx + cw)
			if (value > 0 && value < 64) {
				gap = value
				break
			}
		}
	}

	const baseX = typeof anchorX === 'number' ? anchorX : 0
	const baseY = typeof anchorY === 'number' ? anchorY : 0
	const descriptor: ControlButtonDescriptor = {
		type: 'icon-normal',
		key: MOVE_BUTTON_KEY,
		width,
		height,
		x: baseX + width + gap,
		y: baseY,
		render: (key: string) => (
			<MoveModeButton key={key} descriptor={descriptor} />
		),
	}
	const shifted = list.map((button, index) => {
		if (index <= anchorPos) return button
		const bx = hostProp(button, 'x')
		return cloneControlButtonWithX(
			button,
			(typeof bx === 'number' ? bx : 0) + width + gap,
		)
	})
	shifted.splice(anchorPos + 1, 0, descriptor)
	return shifted
}
