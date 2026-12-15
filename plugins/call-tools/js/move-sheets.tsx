import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { useEffect, useMemo, useState } from 'react'
import { Image, Pressable, ScrollView, Text, View } from 'react-native'
import {
	canWithPermission,
	channelGuildId,
	getChannelRecord,
	getCurrentUserId,
	getGuildVoiceChannels,
	getVoiceParticipants,
	PERMISSION_CONNECT,
	PERMISSION_MOVE_MEMBERS,
	patchMemberVoiceChannel,
	toast,
} from './discord'
import { moveMembersSequentially } from './pure/move-logic'
import { getSettings } from './shared'
import type { VoiceDestination } from './discord'
import type { MoveAttemptResult } from './pure/move-logic'
import type { PlayerParticipant } from './pure/player'

const MOVE_SHEET_KEY = 'call-tools-move'

export interface MoveSheetProps {
	sourceChannelId: string
	guildId: string
	sheetKey: string
}

const styles = {
	container: { paddingHorizontal: 16, paddingBottom: 16 },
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
}

function wait(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms))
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
	participant: PlayerParticipant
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
					{participant.name}
				</Text>
				<Text style={styles.username} numberOfLines={1}>
					@{participant.username}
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

export function MoveSheet({
	sourceChannelId,
	guildId,
	sheetKey,
}: MoveSheetProps) {
	const [screen, setScreen] = useState<'members' | 'destinations' | 'result'>(
		'members',
	)
	const [participants, setParticipants] = useState<PlayerParticipant[]>([])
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
	const [loadError, setLoadError] = useState<string | null>(null)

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
		} catch (error) {
			setLoadError(
				`Não foi possível ler os participantes: ${String(error)}`,
			)
		}
	}, [sourceChannel, sourceChannelId, effectiveGuildId, currentUserId])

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
		const destinationRecord = getChannelRecord(destination.id)
		if (
			canWithPermission(PERMISSION_CONNECT, destinationRecord) === false
		) {
			toast('Sem permissão de conexão no canal de destino.', 'critical')
			return
		}
		setScreen('result')
		setMoving(true)
		setResults([])
		const source =
			sourceChannel ??
			({ id: sourceChannelId, guild_id: effectiveGuildId } as never)
		try {
			const outcomes = await moveMembersSequentially(
				chosen.map(p => p.id),
				{
					patch: userId =>
						patchMemberVoiceChannel(
							effectiveGuildId,
							userId,
							destination.id,
						),
					isStillInSource: userId =>
						getVoiceParticipants(source, false).some(
							p => p.id === userId,
						),
					wait,
					onProgress: result => {
						setResults(previous => [...previous, result])
					},
				},
			)
			setResults(outcomes)
		} catch (error) {
			toast(
				`Falha ao mover: ${error instanceof Error ? error.message : String(error)}`,
				'critical',
			)
		} finally {
			setMoving(false)
		}
	}

	const close = () => ActionSheetActionCreators.hideActionSheet(sheetKey)
	const nameOf = (userId: string) =>
		participants.find(p => p.id === userId)?.name ?? userId

	return (
		<Design.ActionSheet>
			<View style={styles.container}>
				{screen === 'members' && (
					<>
						<Text style={styles.title}>Mover participantes</Text>
						<Text style={styles.subtitle}>
							{chosen.length} selecionado(s). A movimentação
							acontece um por um, com verificação da call de
							origem antes de cada requisição.
						</Text>
						{movePermission === false ? (
							<Text style={styles.errorText}>
								Você não tem permissão MOVE_MEMBERS neste
								servidor. A seleção continua visível, mas a
								movimentação será recusada.
							</Text>
						) : null}
						{loadError ? (
							<Text style={styles.errorText}>{loadError}</Text>
						) : null}
						<ScrollView style={{ maxHeight: 420 }}>
							{participants.map(participant => (
								<MemberRow
									key={participant.id}
									participant={participant}
									selected={selected.has(participant.id)}
									onToggle={() => toggle(participant.id)}
								/>
							))}
						</ScrollView>
						<View style={styles.buttons}>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={() => setSelected(new Set())}
							>
								<Text style={styles.cancelText}>
									Cancelar seleção
								</Text>
							</Pressable>
							<Pressable
								style={[
									styles.button,
									styles.primaryButton,
									chosen.length === 0
										? styles.disabledButton
										: null,
								]}
								disabled={chosen.length === 0}
								onPress={loadDestinations}
							>
								<Text style={styles.primaryText}>
									Escolher destino
								</Text>
							</Pressable>
						</View>
					</>
				)}

				{screen === 'destinations' && (
					<>
						<Text style={styles.title}>Canal de destino</Text>
						<Text style={styles.subtitle}>
							Mover {chosen.map(p => p.name).join(', ')} para:
						</Text>
						{loadingDestinations ? (
							<Text style={styles.hint}>
								Carregando canais de voz...
							</Text>
						) : null}
						{destinationsError ? (
							<Text style={styles.errorText}>
								{destinationsError}
							</Text>
						) : null}
						<ScrollView style={{ maxHeight: 420 }}>
							{destinations.map(destination => {
								const isConfirming =
									confirmDestination?.id === destination.id
								const connectOk =
									canWithPermission(
										PERMISSION_CONNECT,
										getChannelRecord(destination.id),
									) !== false
								return (
									<View key={destination.id}>
										<Pressable
											style={styles.row}
											onPress={() =>
												setConfirmDestination(
													destination,
												)
											}
										>
											<View style={{ flex: 1 }}>
												<Text style={styles.name}>
													{destination.name}
												</Text>
												<Text style={styles.destMeta}>
													{destination.type === 13
														? 'Canal de palco'
														: 'Canal de voz'}
													{destination.userLimit > 0
														? ` · limite de ${destination.userLimit}`
														: ''}
													{connectOk
														? ''
														: ' · sem permissão de conexão'}
												</Text>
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
										{isConfirming ? (
											<View style={styles.buttons}>
												<Pressable
													style={[
														styles.button,
														styles.cancelButton,
													]}
													onPress={() =>
														setConfirmDestination(
															null,
														)
													}
												>
													<Text
														style={
															styles.cancelText
														}
													>
														Voltar
													</Text>
												</Pressable>
												<Pressable
													style={[
														styles.button,
														styles.primaryButton,
													]}
													onPress={() =>
														confirmMove(destination)
													}
												>
													<Text
														style={
															styles.primaryText
														}
													>
														Mover um por um
													</Text>
												</Pressable>
											</View>
										) : null}
									</View>
								)
							})}
						</ScrollView>
						<View style={styles.buttons}>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={() => setScreen('members')}
							>
								<Text style={styles.cancelText}>
									Voltar à seleção
								</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Fechar</Text>
							</Pressable>
						</View>
					</>
				)}

				{screen === 'result' && (
					<>
						<Text style={styles.title}>
							{moving ? 'Movendo participante...' : 'Resultado'}
						</Text>
						<ScrollView style={{ maxHeight: 420 }}>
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
										{nameOf(result.userId)}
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
						</ScrollView>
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
		</Design.ActionSheet>
	)
}
