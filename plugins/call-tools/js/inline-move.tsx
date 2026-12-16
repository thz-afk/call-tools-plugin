import { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import {
	canWithPermission,
	channelGuildId,
	getChannelRecord,
	getCurrentUserId,
	getVoiceParticipants,
	PERMISSION_CONNECT,
	PERMISSION_MOVE_MEMBERS,
	patchMemberVoiceChannel,
	toast,
} from './discord'
import { moveMembersSequentially } from './pure/move-logic'
import { currentVoiceChannelId } from './recorder'
import { addDiagnosticError, markHook } from './shared'
import type { ReactNode } from 'react'
import type { MoveAttemptResult } from './pure/move-logic'
import type { ControlButtonDescriptor } from './recorder'

export type InlineMoveStage =
	'members' | 'destination' | 'confirm' | 'moving' | 'done'

export interface InlineMoveState {
	active: boolean
	stage: InlineMoveStage
	sourceId: string
	sourceName: string
	guildId: string
	selected: Set<string>
	selectedNames: Record<string, string>
	destination: { id: string; name: string } | null
	results: MoveAttemptResult[]
	cancelRequested: boolean
}

const idleState: InlineMoveState = {
	active: false,
	stage: 'members',
	sourceId: '',
	sourceName: '',
	guildId: '',
	selected: new Set(),
	selectedNames: {},
	destination: null,
	results: [],
	cancelRequested: false,
}

let state: InlineMoveState = { ...idleState }
const listeners = new Set<() => void>()

function emit() {
	for (const listener of listeners) {
		try {
			listener()
		} catch {}
	}
}

function setState(patch: Partial<InlineMoveState>) {
	state = { ...state, ...patch }
	emit()
}

export function getInlineMoveState(): InlineMoveState {
	return state
}

export function subscribeInlineMove(listener: () => void): () => void {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

export function useInlineMove(): InlineMoveState {
	const [, setTick] = useState(0)
	useEffect(() => subscribeInlineMove(() => setTick(value => value + 1)), [])
	return state
}

export function activateInlineMove(source: {
	id: string
	name: string
	guildId: string
}) {
	const names: Record<string, string> = {}
	try {
		const record = getChannelRecord(source.id)
		if (record) {
			for (const p of getVoiceParticipants(record, false))
				names[p.id] = p.name
		}
	} catch {}
	state = {
		...idleState,
		active: true,
		stage: 'members',
		sourceId: source.id,
		sourceName: source.name,
		guildId: source.guildId,
		selected: new Set(),
		selectedNames: names,
	}
	emit()
}

export function cancelInlineMove() {
	state = { ...idleState }
	emit()
}

export function toggleInlineParticipant(userId: string) {
	if (!state.active || state.stage !== 'members') return
	const next = new Set(state.selected)
	if (next.has(userId)) next.delete(userId)
	else next.add(userId)
	setState({ selected: next })
}

export function isInlineParticipantSelected(userId: string): boolean {
	return state.active && state.selected.has(userId)
}

export function chooseInlineDestination(destination: {
	id: string
	name: string
}) {
	if (!state.active) return
	const record = getChannelRecord(destination.id)
	if (canWithPermission(PERMISSION_CONNECT, record) === false) {
		toast('Sem permissão de conexão no canal de destino.', 'critical')
		return
	}
	setState({ destination, stage: 'confirm' })
}

function wait(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms))
}

export async function confirmInlineMove() {
	if (!state.active || state.stage !== 'confirm' || !state.destination) return
	const destination = state.destination
	const sourceId = state.sourceId
	const guildId = state.guildId || channelGuildId(getChannelRecord(sourceId))
	const userIds = [...state.selected]
	setState({ stage: 'moving', results: [], cancelRequested: false })
	try {
		const outcomes = await moveMembersSequentially(
			userIds,
			{
				patch: userId =>
					patchMemberVoiceChannel(guildId, userId, destination.id),
				isStillInSource: userId => {
					const source = getChannelRecord(sourceId)
					if (!source) return false
					return getVoiceParticipants(source, false).some(
						p => p.id === userId,
					)
				},
				wait,
				onProgress: result => {
					setState({
						results: [...getInlineMoveState().results, result],
					})
				},
			},
			{ isCancelled: () => getInlineMoveState().cancelRequested },
		)
		setState({ stage: 'done', results: outcomes })
	} catch (error) {
		addDiagnosticError('Mover participantes', error)
		toast('Falha ao mover participantes.', 'critical')
		setState({ stage: 'confirm' })
	}
}

export function requestCancelRemaining() {
	setState({ cancelRequested: true })
}

const styles = {
	bar: {
		marginHorizontal: 8,
		marginVertical: 6,
		padding: 10,
		borderRadius: 10,
		backgroundColor: '#202b35',
		borderWidth: 1,
		borderColor: '#3b596c',
	},
	text: { color: '#f2f3f5', fontSize: 12, fontWeight: '600' as const },
	hint: { color: '#b5bac1', fontSize: 11, lineHeight: 16, marginTop: 4 },
	errorText: { color: '#f0a5a5', fontSize: 11, lineHeight: 16, marginTop: 4 },
	successText: {
		color: '#57f287',
		fontSize: 11,
		lineHeight: 16,
		marginTop: 4,
	},
	row: { flexDirection: 'row' as const, gap: 8, marginTop: 8 },
	button: {
		flex: 1,
		minHeight: 38,
		borderRadius: 8,
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
		paddingHorizontal: 8,
	},
	cancelButton: { backgroundColor: '#41444b' },
	primaryButton: { backgroundColor: '#248a55' },
	dangerButton: { backgroundColor: '#da373c' },
	disabledButton: { opacity: 0.45 },
	buttonText: {
		color: '#ffffff',
		fontSize: 12,
		fontWeight: '700' as const,
		textAlign: 'center' as const,
	},
}

/** Inline toolbar rendered under the source channel row in Discord's own list. */
export function InlineMoveToolbar() {
	const current = useInlineMove()
	if (!current.active) return null

	const names = (userIds: string[]) =>
		userIds.length > 3
			? `${userIds.length} participantes`
			: userIds.join(', ')

	return (
		<View style={styles.bar}>
			{current.stage === 'members' && (
				<>
					<Text style={styles.text}>
						Selecionando em {current.sourceName}:{' '}
						{current.selected.size} marcado(s)
					</Text>
					<Text style={styles.hint}>
						Toque nas linhas dos participantes na lista para marcar
						ou desmarcar.
					</Text>
					<View style={styles.row}>
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={cancelInlineMove}
						>
							<Text style={styles.buttonText}>
								Cancelar seleção
							</Text>
						</Pressable>
						<Pressable
							style={[
								styles.button,
								styles.primaryButton,
								current.selected.size === 0
									? styles.disabledButton
									: null,
							]}
							disabled={current.selected.size === 0}
							onPress={() => setState({ stage: 'destination' })}
						>
							<Text style={styles.buttonText}>
								Escolher destino
							</Text>
						</Pressable>
					</View>
				</>
			)}
			{current.stage === 'destination' && (
				<>
					<Text style={styles.text}>
						Escolha o canal de voz de destino tocando na linha dele.
					</Text>
					<Text style={styles.hint}>
						{names([...current.selected])} sairão de{' '}
						{current.sourceName}.
					</Text>
					<View style={styles.row}>
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={() => setState({ stage: 'members' })}
						>
							<Text style={styles.buttonText}>
								Voltar à seleção
							</Text>
						</Pressable>
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={cancelInlineMove}
						>
							<Text style={styles.buttonText}>Cancelar</Text>
						</Pressable>
					</View>
				</>
			)}
			{current.stage === 'confirm' && current.destination && (
				<>
					<Text style={styles.text}>
						Mover {current.selected.size} participante(s) para{' '}
						{current.destination.name}?
					</Text>
					<Text style={styles.hint}>
						Um por um, com verificação da origem antes de cada um.
					</Text>
					<View style={styles.row}>
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={() => setState({ stage: 'destination' })}
						>
							<Text style={styles.buttonText}>Voltar</Text>
						</Pressable>
						<Pressable
							style={[styles.button, styles.primaryButton]}
							onPress={() => void confirmInlineMove()}
						>
							<Text style={styles.buttonText}>
								Mover um por um
							</Text>
						</Pressable>
					</View>
				</>
			)}
			{current.stage === 'moving' && (
				<>
					<Text style={styles.text}>
						Movendo... ({current.results.length}/
						{current.selected.size})
					</Text>
					<TouchlessResults results={current.results} />
					<View style={styles.row}>
						<Pressable
							style={[styles.button, styles.dangerButton]}
							onPress={requestCancelRemaining}
						>
							<Text style={styles.buttonText}>
								Cancelar o restante
							</Text>
						</Pressable>
					</View>
				</>
			)}
			{current.stage === 'done' && (
				<>
					<Text style={styles.text}>Resultado</Text>
					<TouchlessResults results={current.results} />
					<View style={styles.row}>
						<Pressable
							style={[styles.button, styles.primaryButton]}
							onPress={cancelInlineMove}
						>
							<Text style={styles.buttonText}>Concluir</Text>
						</Pressable>
					</View>
				</>
			)}
		</View>
	)
}

function TouchlessResults({ results }: { results: MoveAttemptResult[] }) {
	const names = getInlineMoveState().selectedNames
	return (
		<View>
			{results.map(result => (
				<Text
					key={result.userId}
					style={result.ok ? styles.successText : styles.errorText}
				>
					{result.ok ? '✓' : '✗'}{' '}
					{names[result.userId] ?? result.userId} — {result.message}
					{result.status ? ` (HTTP ${result.status})` : ''}
				</Text>
			))}
		</View>
	)
}

export function movePermissionWarning(sourceChannelId: string): boolean {
	const record = getChannelRecord(sourceChannelId)
	return canWithPermission(PERMISSION_MOVE_MEMBERS, record) === false
}

// ---------------------------------------------------------------------------
// Participant row overlay (shared by sidebar VoiceUser and voice-sheet rows)
// ---------------------------------------------------------------------------

export function InlineParticipantRow({
	userId,
	children,
}: {
	userId: string
	children: ReactNode
}) {
	const move = useInlineMove()
	const selected = move.selected.has(userId)
	return (
		<View style={{ position: 'relative' }}>
			{children}
			<Pressable
				accessibilityRole="checkbox"
				accessibilityState={{ checked: selected }}
				onPress={() => toggleInlineParticipant(userId)}
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: 0,
					bottom: 0,
				}}
			/>
			<View
				style={{
					position: 'absolute',
					right: 8,
					top: 8,
					width: 24,
					height: 24,
					borderRadius: 12,
					borderWidth: 2,
					borderColor: selected ? '#57f287' : '#aeb4bd',
					backgroundColor: selected ? '#248a55' : '#3c424c',
					alignItems: 'center',
					justifyContent: 'center',
				}}
			>
				{selected ? (
					<View
						style={{
							width: 10,
							height: 10,
							borderRadius: 5,
							backgroundColor: '#ffffff',
						}}
					/>
				) : null}
			</View>
		</View>
	)
}

// ---------------------------------------------------------------------------
// "Mover" button in Discord's real voice control bar (next to REC)
// ---------------------------------------------------------------------------

const MOVE_BUTTON_KEY = 'connected-move'

export function startMoveFromCurrentCall(): boolean {
	if (state.active) {
		cancelInlineMove()
		toast('Modo mover desativado.', 'default')
		return true
	}
	const channelId = currentVoiceChannelId()
	if (!channelId) {
		markHook('move.start', 'no current voice channel')
		toast(
			'Entre em uma call de servidor antes de ativar o mover participantes.',
			'critical',
		)
		return false
	}
	const record = getChannelRecord(channelId)
	if (!record) {
		markHook('move.start', 'channel record not found')
		toast('Não consegui identificar a call atual.', 'critical')
		return false
	}
	const others = getVoiceParticipants(record, false).filter(
		p => p.id !== getCurrentUserId(),
	)
	if (!others.length) {
		markHook('move.start', 'no other participants')
		toast('Não há outras pessoas nesta call para mover.', 'critical')
		return false
	}
	markHook('move.start', 'activated')
	activateInlineMove({
		id: channelId,
		name: String(record.name ?? channelId),
		guildId: channelGuildId(record),
	})
	toast(
		`Modo mover ativado em #${String(record.name ?? '')}. Toque nas pessoas para marcar.`,
		'success',
	)
	return true
}

export function MoveModeButton({
	descriptor,
}: {
	descriptor: ControlButtonDescriptor
}) {
	const move = useInlineMove()
	const onPress = () => {
		if (!move.active) {
			startMoveFromCurrentCall()
			return
		}
		if (move.stage === 'members') {
			if (move.selected.size === 0) {
				toast(
					'Marque pelo menos uma pessoa tocando nas linhas dos participantes.',
					'critical',
				)
				return
			}
			setState({ stage: 'destination' })
			toast('Agora toque na linha do canal de destino.', 'default')
			return
		}
		if (move.stage === 'destination') {
			setState({ stage: 'members' })
			return
		}
		if (move.stage === 'confirm') {
			void confirmInlineMove()
			return
		}
		if (move.stage === 'moving') {
			requestCancelRemaining()
			return
		}
		cancelInlineMove()
	}

	const width =
		descriptor.width && descriptor.width > 0 ? descriptor.width : 48
	const height =
		descriptor.height && descriptor.height > 0 ? descriptor.height : 48
	const label = move.active
		? move.stage === 'moving'
			? 'MOVER…'
			: move.stage === 'confirm'
				? 'MOVER ✓'
				: `MOVER:${move.selected.size}`
		: 'Mover'

	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={
				move.active
					? 'Avançar no modo de mover participantes (segure para cancelar)'
					: 'Ativar modo de mover participantes'
			}
			onPress={onPress}
			onLongPress={() => {
				if (move.active && move.stage !== 'moving') cancelInlineMove()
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
					color: move.active ? '#57f287' : '#f2f3f5',
					fontSize: 10,
					fontWeight: '800' as const,
				}}
			>
				{label}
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
	if (!Array.isArray(buttons)) return buttons
	if (buttons.some(b => b?.key === MOVE_BUTTON_KEY)) return buttons
	if (!buttons.some(b => String(b?.key ?? '').startsWith('connected-')))
		return buttons

	const anchorIndex = buttons.findIndex(b =>
		[
			'connected-rec',
			'connected-mic',
			'connected-ptt',
			'connected-video',
		].includes(String(b?.key)),
	)
	const anchorPos = Math.max(anchorIndex, 0)
	const anchor = buttons[anchorPos]
	const width = anchor?.width && anchor.width > 0 ? anchor.width : 48
	const height = anchor?.height && anchor.height > 0 ? anchor.height : width

	let gap = 8
	const byX = [...buttons].sort((a, b) => (a.x ?? 0) - (b.x ?? 0))
	for (let i = 0; i + 1 < byX.length; i++) {
		const current = byX[i]
		const next = byX[i + 1]
		if (
			current.width &&
			current.width > 0 &&
			next.x !== undefined &&
			current.x !== undefined
		) {
			const value = next.x - (current.x + current.width)
			if (value > 0 && value < 64) {
				gap = value
				break
			}
		}
	}

	const descriptor: ControlButtonDescriptor = {
		type: 'icon-normal',
		key: MOVE_BUTTON_KEY,
		width,
		height,
		x: (anchor?.x ?? 0) + width + gap,
		y: anchor?.y ?? 0,
		render: (key: string) => (
			<MoveModeButton key={key} descriptor={descriptor} />
		),
	}
	const shifted = buttons.map((button, index) =>
		index > anchorPos
			? { ...button, x: (button.x ?? 0) + width + gap }
			: button,
	)
	shifted.splice(anchorPos + 1, 0, descriptor)
	return shifted
}
