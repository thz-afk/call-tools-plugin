import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { writeFile } from '@valenced/modules/native/fs'
import { useEffect, useState } from 'react'
import { Image, Pressable, ScrollView, Text, View } from 'react-native'
import {
	findUseIsSpeaking,
	getChannelRecord,
	getCurrentUserId,
	getVoiceParticipants,
	safeStore,
	toast,
} from './discord'
import { formatDuration } from './pure/format'
import { buildPlayerHtml } from './pure/player'
import {
	addDiagnosticError,
	diagnostics,
	getSettings,
	PLUGIN_ID,
	recorderUi,
	recordSpeakingEvent,
	setRecorderUi,
	subscribeRecorderUi,
	updateDiagnostics,
} from './shared'
import type { PlayerParticipant } from './pure/player'
import type { NativeStopResult } from './shared'

const RECORDER_SHEET_KEY = 'call-tools-recorder'
const REC_BUTTON_KEY = 'connected-rec'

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
		marginBottom: 8,
	},
	hint: {
		color: '#b5bac1',
		fontSize: 13,
		lineHeight: 19,
		paddingVertical: 6,
	},
	errorText: { color: '#f0a5a5', fontSize: 13, lineHeight: 19 },
	successText: { color: '#57f287', fontSize: 13, lineHeight: 19 },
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
	recordButton: { backgroundColor: '#da373c' },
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
	participantRow: {
		flexDirection: 'row' as const,
		alignItems: 'center' as const,
		paddingVertical: 5,
	},
	speakingDot: {
		width: 10,
		height: 10,
		borderRadius: 5,
		backgroundColor: '#23a559',
		marginRight: 10,
	},
	idleDot: {
		width: 10,
		height: 10,
		borderRadius: 5,
		backgroundColor: '#4e5058',
		marginRight: 10,
	},
	avatar: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: '#343943',
		marginRight: 10,
	},
	avatarFallback: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: '#5865f2',
		alignItems: 'center' as const,
		justifyContent: 'center' as const,
		marginRight: 10,
	},
	avatarText: { color: '#ffffff', fontWeight: '700' as const, fontSize: 12 },
	name: { color: '#f2f3f5', fontSize: 14, fontWeight: '600' as const },
}

export function useRecorderUiTick(): number {
	const [tick, setTick] = useState(0)
	useEffect(() => subscribeRecorderUi(() => setTick(value => value + 1)), [])
	return tick
}

export function currentVoiceChannelId(): string | undefined {
	try {
		const id = safeStore('SelectedChannelStore')?.getVoiceChannelId?.()
		if (id) return String(id)
	} catch {}
	return undefined
}

function snapshotParticipants(channelId: string): PlayerParticipant[] {
	const channel = getChannelRecord(channelId)
	if (!channel) return []
	const settings = getSettings()
	const all = getVoiceParticipants(channel, settings.showAvatars)
	// The remote mix never contains your own microphone unless mic capture is on.
	if (settings.recordMicrophone) return all
	const selfId = getCurrentUserId()
	return selfId ? all.filter(p => p.id !== selfId) : all
}

export async function startRecording(channelId: string): Promise<boolean> {
	const settings = getSettings()
	if (!settings.recordRemoteAudio && !settings.recordMicrophone) {
		setRecorderUi({
			state: 'error',
			detail: 'Gravação desativada nas configurações do Call Tools.',
		})
		toast('Ative a gravação nas configurações do Call Tools.', 'critical')
		return false
	}
	setRecorderUi({
		state: 'preparing',
		detail: 'Preparando o capturador...',
		result: null,
	})
	try {
		const result = await callNativeMethod(`${PLUGIN_ID}.recorder.start`, [
			settings.includeNonVoiceSounds,
			settings.recordMicrophone,
		])
		if (result.captureHook)
			updateDiagnostics({ captureHook: result.captureHook })
		if (result.error === 'mic_permission_required') {
			setRecorderUi({
				state: 'permission',
				detail: 'A permissão de microfone é necessária para gravar o áudio local.',
			})
			return false
		}
		if (result.error) {
			setRecorderUi({ state: 'error', detail: result.error })
			addDiagnosticError('Gravador', result.error)
			return false
		}
		setRecorderUi({
			state: 'recording',
			detail: '',
			session: {
				sessionId: result.sessionId ?? '',
				directory: result.directory ?? '',
				wavPath: result.wavPath ?? '',
				channelId,
				startedAtMs: Date.now(),
				participants: snapshotParticipants(channelId),
				events: [],
			},
		})
		toast('Gravação iniciada.', 'success')
		return true
	} catch (error) {
		const entry = addDiagnosticError('Gravador (start)', error)
		updateDiagnostics({ kotlinState: `unavailable: ${entry}` })
		setRecorderUi({
			state: 'error',
			detail: 'Capturador nativo indisponível. Instale o componente Android do plugin.',
		})
		return false
	}
}

export async function stopRecording(): Promise<NativeStopResult | null> {
	setRecorderUi({ state: 'stopping', detail: 'Finalizando o arquivo...' })
	try {
		const result: NativeStopResult = await callNativeMethod(
			`${PLUGIN_ID}.recorder.stop`,
			[],
		)
		updateDiagnostics({
			recorderSamples: String(result.samplesPerChannel),
			recorderFormat: `${result.sampleRate} Hz · ${result.channels} canal(is)`,
			kotlinState: `ok (${result.sessionId})`,
		})
		if (result.silent || result.error) {
			setRecorderUi({
				state: 'error',
				detail:
					result.error ?? 'Nenhuma amostra não-zero foi capturada.',
				result,
			})
			toast(
				'Gravação encerrada com problema: áudio silencioso ou vazio.',
				'critical',
			)
			return result
		}
		setRecorderUi({ state: 'saved', detail: '', result })
		toast(
			`Gravação salva (${formatDuration(result.durationMs)}).`,
			'success',
		)
		return result
	} catch (error) {
		addDiagnosticError('Gravador (stop)', error)
		setRecorderUi({
			state: 'error',
			detail: 'Falha ao finalizar a gravação.',
		})
		return null
	}
}

export async function exportPlayerHtml(): Promise<void> {
	const { session, result } = recorderUi
	if (!session || !result?.directory) {
		toast('Nenhuma gravação finalizada para exportar.', 'critical')
		return
	}
	try {
		const html = buildPlayerHtml({
			title: `Call Tools — ${new Date(session.startedAtMs).toLocaleString('pt-BR')}`,
			wavFileName: 'call.wav',
			durationMs: result.durationMs,
			sampleRate: result.sampleRate,
			channels: result.channels,
			mixed: true,
			participants: session.participants,
			events: session.events,
		})
		await writeFile(`${result.directory}/call-tools-player.html`, html)
		await writeFile(
			`${result.directory}/events.json`,
			JSON.stringify(
				{
					sessionId: result.sessionId,
					exportedAtMs: Date.now(),
					durationMs: result.durationMs,
					sampleRate: result.sampleRate,
					channels: result.channels,
					participants: session.participants,
					events: session.events,
				},
				null,
				2,
			),
		)
		toast(`Player exportado para ${result.directory}`, 'success')
	} catch (error) {
		addDiagnosticError('Exportar player', error)
		toast('Não foi possível escrever o player HTML.', 'critical')
	}
}

export async function shareRecording(): Promise<void> {
	const { result } = recorderUi
	if (!result?.wavPath) {
		toast('Nenhuma gravação finalizada para compartilhar.', 'critical')
		return
	}
	try {
		const outcome = await callNativeMethod(`${PLUGIN_ID}.recorder.share`, [
			result.wavPath,
		])
		if (!outcome.ok) {
			toast(
				`Não foi possível compartilhar: ${outcome.error ?? 'erro desconhecido'}`,
				'critical',
			)
			addDiagnosticError(
				'Compartilhar WAV',
				outcome.error ?? 'share failed',
			)
		}
	} catch (error) {
		addDiagnosticError('Compartilhar WAV', error)
		toast('Não foi possível compartilhar o WAV.', 'critical')
	}
}

export async function openAppSettingsForMic(): Promise<void> {
	try {
		await callNativeMethod(`${PLUGIN_ID}.recorder.openAppSettings`, [])
	} catch (error) {
		addDiagnosticError('Permissão do microfone', error)
		toast('Não foi possível abrir as configurações do app.', 'critical')
	}
}

export function openRecorderSheet(channelId: string) {
	ActionSheetActionCreators.openLazy(
		Promise.resolve({ default: RecorderSheet }),
		RECORDER_SHEET_KEY,
		{ channelId, sheetKey: RECORDER_SHEET_KEY },
	)
}

type UseIsSpeakingFn = (options: { userId: string }) => boolean

function SpeakingProbe({
	userId,
	hookFn,
}: {
	userId: string
	hookFn: UseIsSpeakingFn
}) {
	const speaking = hookFn({ userId })
	useEffect(() => {
		recordSpeakingEvent(userId, Boolean(speaking))
	}, [userId, speaking])
	return null
}

function useSpeakingHookAvailable(): boolean {
	const [available, setAvailable] = useState(() =>
		Boolean(findUseIsSpeaking()),
	)
	useEffect(() => {
		if (available) return
		let attempts = 0
		const timer = setInterval(() => {
			attempts++
			if (findUseIsSpeaking()) {
				setAvailable(true)
				clearInterval(timer)
			} else if (attempts > 20) {
				clearInterval(timer)
				updateDiagnostics({
					hooks: { ...diagnostics.hooks, useIsSpeaking: 'not found' },
				})
			}
		}, 1000)
		return () => clearInterval(timer)
	}, [available])
	return available
}

export interface ControlButtonDescriptor {
	type?: string
	key: string
	width?: number
	height?: number
	x?: number
	y?: number
	render?: (key: string, props: unknown) => unknown
	[extra: string]: unknown
}

/**
 * Inserts the REC descriptor right after the mic/PTT button and shifts the
 * following buttons. The array Discord hands out is memoized per render, so
 * shifted descriptors are cloned instead of mutated.
 */
export function insertRecButton(
	buttons: ControlButtonDescriptor[],
): ControlButtonDescriptor[] {
	if (!Array.isArray(buttons)) return buttons
	if (buttons.some(b => b?.key === REC_BUTTON_KEY)) return buttons
	if (!buttons.some(b => String(b?.key ?? '').startsWith('connected-')))
		return buttons

	const micIndex = buttons.findIndex(b =>
		['connected-mic', 'connected-ptt', 'connected-video'].includes(
			String(b?.key),
		),
	)
	const anchorIndex = Math.max(micIndex, 0)
	const anchor = buttons[anchorIndex]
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
		key: REC_BUTTON_KEY,
		width,
		height,
		x: (anchor?.x ?? 0) + width + gap,
		y: anchor?.y ?? 0,
		render: (key: string) => (
			<RecButton key={key} descriptor={descriptor} />
		),
	}
	const shifted = buttons.map((button, index) =>
		index > anchorIndex
			? { ...button, x: (button.x ?? 0) + width + gap }
			: button,
	)
	shifted.splice(anchorIndex + 1, 0, descriptor)
	return shifted
}

export function RecButton({
	descriptor,
}: {
	descriptor: ControlButtonDescriptor
}) {
	useRecorderUiTick()
	const [nowMs, setNowMs] = useState(Date.now())
	const recording =
		recorderUi.state === 'recording' || recorderUi.state === 'stopping'
	const busy =
		recorderUi.state === 'preparing' || recorderUi.state === 'stopping'

	useEffect(() => {
		if (!recording) return
		const timer = setInterval(() => setNowMs(Date.now()), 500)
		return () => clearInterval(timer)
	}, [recording])

	const onPress = async () => {
		if (busy) return
		if (recording) {
			await stopRecording()
			return
		}
		const channelId = currentVoiceChannelId()
		if (!channelId) {
			toast('Entre em uma call para gravar.', 'critical')
			return
		}
		if (getSettings().confirmBeforeRecord) {
			openRecorderSheet(channelId)
			return
		}
		await startRecording(channelId)
	}

	const width =
		descriptor.width && descriptor.width > 0 ? descriptor.width : 48
	const height =
		descriptor.height && descriptor.height > 0 ? descriptor.height : 48
	const elapsed =
		recording && recorderUi.session
			? nowMs - recorderUi.session.startedAtMs
			: 0

	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={recording ? 'Parar gravação' : 'Gravar chamada'}
			onPress={onPress}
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
			{recording ? (
				<>
					<View
						style={{
							width: 16,
							height: 16,
							borderRadius: 3,
							backgroundColor: '#da373c',
						}}
					/>
					<Text
						style={{
							color: '#f2f3f5',
							fontSize: 9,
							fontWeight: '700' as const,
						}}
					>
						{formatDuration(elapsed)}
					</Text>
				</>
			) : (
				<>
					<View
						style={{
							width: 14,
							height: 14,
							borderRadius: 7,
							backgroundColor: '#da373c',
						}}
					/>
					<Text
						style={{
							color: '#f2f3f5',
							fontSize: 10,
							fontWeight: '800' as const,
						}}
					>
						REC
					</Text>
				</>
			)}
		</Pressable>
	)
}

export interface RecorderSheetProps {
	channelId: string
	sheetKey: string
}

export function RecorderSheet({ channelId, sheetKey }: RecorderSheetProps) {
	useRecorderUiTick()
	const settings = getSettings()
	const canProbe = useSpeakingHookAvailable()
	const [previewParticipants, setPreviewParticipants] = useState<
		PlayerParticipant[]
	>([])
	const [nativeStatus, setNativeStatus] = useState<string>('')
	const [speakingNow, setSpeakingNow] = useState<Record<string, boolean>>({})

	const state = recorderUi.state
	const session = recorderUi.session
	const result = recorderUi.result

	useEffect(() => {
		if (state !== 'idle') return
		try {
			setPreviewParticipants(snapshotParticipants(channelId))
		} catch {}
	}, [channelId, state])

	// Live speaking dots inside the sheet come from the recorded events log.
	useEffect(() => {
		if (state !== 'recording' || !session) return
		const timer = setInterval(() => {
			const next: Record<string, boolean> = {}
			for (const event of [...session.events].reverse()) {
				if (!(event.userId in next)) next[event.userId] = event.speaking
			}
			setSpeakingNow(next)
		}, 400)
		return () => clearInterval(timer)
	}, [state, session])

	// Refresh participants and native counters while recording.
	useEffect(() => {
		if (state !== 'recording' || !session) return
		let cancelled = false
		const poll = async () => {
			try {
				const status = await callNativeMethod(
					`${PLUGIN_ID}.recorder.status`,
					[],
				)
				if (cancelled) return
				setNativeStatus(
					`${status.samplesPerChannel} amostras · amplitude máx ${status.maxAmplitude} · descartados ${status.droppedFrames}`,
				)
				updateDiagnostics({
					recorderSamples: String(status.samplesPerChannel),
					recorderFormat: `${status.sampleRate} Hz · ${status.channels} canal(is)`,
					captureHook: status.captureHook,
				})
			} catch {}
			try {
				const fresh = snapshotParticipants(session.channelId)
				if (!fresh.length || cancelled) return
				const merged = new Map(session.participants.map(p => [p.id, p]))
				for (const person of fresh) {
					if (!merged.has(person.id)) merged.set(person.id, person)
				}
				if (merged.size !== session.participants.length) {
					setRecorderUi({
						session: {
							...session,
							participants: [...merged.values()],
						},
					})
				}
			} catch {}
		}
		void poll()
		const timer = setInterval(() => void poll(), 3000)
		return () => {
			cancelled = true
			clearInterval(timer)
		}
	}, [state, session])

	const close = () => ActionSheetActionCreators.hideActionSheet(sheetKey)
	const participants =
		state === 'recording' || state === 'saved' || state === 'error'
			? (session?.participants ?? [])
			: previewParticipants

	const title =
		state === 'recording'
			? `Gravando ${formatDuration(Date.now() - (session?.startedAtMs ?? Date.now()))}`
			: state === 'saved'
				? 'Gravação salva'
				: state === 'error'
					? 'Gravação com problema'
					: 'Gravar chamada'

	return (
		<Design.ActionSheet>
			<View style={styles.container}>
				<Text style={styles.title}>{title}</Text>
				{state === 'recording' ? (
					<Text style={styles.subtitle}>
						Captura mixada do áudio remoto
						{settings.recordMicrophone ? ' + microfone' : ''}.
						{nativeStatus ? ` ${nativeStatus}` : ''}
					</Text>
				) : null}
				{state === 'preparing' ? (
					<Text style={styles.hint}>Preparando o capturador...</Text>
				) : null}
				{state === 'stopping' ? (
					<Text style={styles.hint}>Finalizando o arquivo...</Text>
				) : null}
				{state === 'permission' ? (
					<>
						<Text style={styles.errorText}>
							{recorderUi.detail}
						</Text>
						<Text style={styles.hint}>
							Abra as configurações do app, permita o microfone e
							inicie a gravação de novo.
						</Text>
					</>
				) : null}
				{state === 'error' ? (
					<Text style={styles.errorText}>{recorderUi.detail}</Text>
				) : null}
				{state === 'idle' ? (
					<Text style={styles.subtitle}>
						Áudio remoto da call, sem usar o microfone
						{settings.recordMicrophone
							? ' (microfone local incluído)'
							: ''}
						. A reprodução continua normal durante a gravação.
					</Text>
				) : null}

				{settings.showSpeakingActivity && participants.length ? (
					<ScrollView style={{ maxHeight: 220 }}>
						{participants.map(person => {
							const speaking = speakingNow[person.id] === true
							return (
								<View
									key={person.id}
									style={styles.participantRow}
								>
									<View
										style={
											speaking
												? styles.speakingDot
												: styles.idleDot
										}
									/>
									{settings.showAvatars &&
									person.avatarUrl ? (
										<Image
											source={{ uri: person.avatarUrl }}
											style={styles.avatar}
										/>
									) : (
										<View style={styles.avatarFallback}>
											<Text style={styles.avatarText}>
												{person.name
													.slice(0, 1)
													.toUpperCase()}
											</Text>
										</View>
									)}
									<Text style={styles.name}>
										{person.name}
									</Text>
								</View>
							)
						})}
					</ScrollView>
				) : null}

				{state === 'saved' && result ? (
					<Text style={styles.hint}>
						{formatDuration(result.durationMs)} ·{' '}
						{result.sampleRate} Hz · {result.channels} canal(is) ·{' '}
						{result.samplesPerChannel} amostras
						{result.droppedFrames > 0
							? ` · ${result.droppedFrames} chunks descartados`
							: ''}
						{'\n'}
						{result.wavPath}
					</Text>
				) : null}
				{state === 'error' && result?.wavPath ? (
					<Text style={styles.hint}>
						Arquivo gerado, mas a captura não é válida como sucesso:
						{'\n'}
						{result.wavPath}
					</Text>
				) : null}

				<View style={styles.buttons}>
					{state === 'idle' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Cancelar</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.recordButton]}
								onPress={() => void startRecording(channelId)}
							>
								<Text style={styles.primaryText}>
									● Iniciar gravação
								</Text>
							</Pressable>
						</>
					) : null}

					{state === 'recording' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Ocultar</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.recordButton]}
								onPress={() => void stopRecording()}
							>
								<Text style={styles.primaryText}>■ STOP</Text>
							</Pressable>
						</>
					) : null}

					{state === 'permission' ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={close}
							>
								<Text style={styles.cancelText}>Fechar</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.primaryButton]}
								onPress={() => void openAppSettingsForMic()}
							>
								<Text style={styles.primaryText}>
									Abrir configurações
								</Text>
							</Pressable>
						</>
					) : null}

					{state === 'saved' || (state === 'error' && result) ? (
						<>
							<Pressable
								style={[styles.button, styles.cancelButton]}
								onPress={() => void exportPlayerHtml()}
							>
								<Text style={styles.cancelText}>
									Exportar player
								</Text>
							</Pressable>
							<Pressable
								style={[styles.button, styles.primaryButton]}
								onPress={() => void shareRecording()}
							>
								<Text style={styles.primaryText}>
									Compartilhar WAV
								</Text>
							</Pressable>
						</>
					) : null}

					{state === 'error' && !result ? (
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={close}
						>
							<Text style={styles.cancelText}>Fechar</Text>
						</Pressable>
					) : null}

					{state !== 'idle' &&
					state !== 'recording' &&
					state !== 'permission' &&
					state !== 'saved' &&
					!(state === 'error' && result) &&
					state !== 'error' ? (
						<Pressable
							style={[styles.button, styles.cancelButton]}
							onPress={close}
						>
							<Text style={styles.cancelText}>Fechar</Text>
						</Pressable>
					) : null}
				</View>

				{canProbe && state === 'recording' && session
					? session.participants.map(person => {
							const hookFn = findUseIsSpeaking()
							return hookFn ? (
								<SpeakingProbe
									key={person.id}
									userId={person.id}
									hookFn={hookFn}
								/>
							) : null
						})
					: null}
			</View>
		</Design.ActionSheet>
	)
}
