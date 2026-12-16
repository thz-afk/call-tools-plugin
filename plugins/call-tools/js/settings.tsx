import Page from '@valenced/components/Page'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { copyText, getGuildCategories, getGuildName, toast } from './discord'
import { buildDiagnosticsText } from './pure/format'
import { isDiscordSnowflake, safeDisplayText } from './pure/validation'
import {
	addDiagnosticError,
	getDiagnosticsSnapshot,
	normalizeSettings,
	PLUGIN_ID,
	parseNativeStatus,
	parseSettingsPatch,
	subscribeDiagnostics,
	updateDiagnostics,
} from './shared'
import type { PluginSettingsComponent } from '@valenced/plugins/types'
import type { ComponentProps } from 'react'
import type { DiagnosticsSnapshot } from './pure/format'
import type { Settings } from './shared'

const { Stack, TableRowGroup, TableSwitchRow, TableRow } = Design

type Props = ComponentProps<PluginSettingsComponent<{ jsonStorage: Settings }>>

function formatVersion(api: Props['api']): string {
	const version = api.plugin.manifest.version
	const nums = Array.isArray(version?.nums)
		? version.nums.join('.')
		: String(version ?? 'unknown')
	return version?.label ? `${nums}-${version.label}` : nums
}

const DURATIONS = [4, 8, 12, 15]

export default function SettingsComponent({
	api: { jsonStorage, plugin },
}: Props) {
	const stored = normalizeSettings(jsonStorage.use())
	const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot>(() =>
		getDiagnosticsSnapshot(),
	)
	const [refreshing, setRefreshing] = useState(false)
	const [guildIdInput, setGuildIdInput] = useState(stored.ticketGuildId ?? '')
	const [categories, setCategories] = useState<
		Array<{ id: string; name: string }>
	>([])
	const [loadingCategories, setLoadingCategories] = useState(false)

	useEffect(() => subscribeDiagnostics(setSnapshot), [])

	const pingNative = async () => {
		setRefreshing(true)
		try {
			const statusRaw: unknown = await callNativeMethod(
				`${PLUGIN_ID}.recording.status`,
				[],
			)
			const status = parseNativeStatus(statusRaw)
			const captureHook = [
				`webrtc onData=${status.webRtcSinkMethodHooks ?? 0} addSink=${status.webRtcAddSinkHooks ?? 0} (${status.webRtcCapturedBytes ?? 0}B)`,
				`AudioTrack hooks=${status.hookedMethods ?? 0} writes=${status.audioTrackWriteCalls ?? 0} accepted=${status.audioTrackAcceptedWrites ?? 0} rejected=${status.audioTrackRejectedWrites ?? 0}`,
				`micRead hooks=${status.microphoneReadHooks ?? 0} reads=${status.microphoneReadCalls ?? 0}`,
				status.fallbackCaptureMode ? 'fallback=MEDIA/UNKNOWN' : '',
				status.webRtcDiscoveryError
					? `webrtc erro: ${status.webRtcDiscoveryError}`
					: '',
			]
				.filter(Boolean)
				.join(' | ')
			updateDiagnostics({
				kotlinState: 'ok (recording.status)',
				captureHook,
				recorderState: status.recording ? 'recording' : 'idle',
				recorderSamples: String(status.capturedBytes ?? 0),
				recorderFormat: `webrtc ${status.webRtcCapturedBytes ?? 0}B · fallback ${status.capturedBytes ?? 0}B · mic ${status.microphoneCapturedBytes ?? 0}B`,
				version: formatVersion({ plugin } as Props['api']),
			})
		} catch (error) {
			const entry = addDiagnosticError('Kotlin (status)', error)
			updateDiagnostics({ kotlinState: `unavailable: ${entry}` })
		} finally {
			setRefreshing(false)
		}
	}

	useEffect(() => {
		void pingNative()
		// pingNative reads plugin/store values captured on mount.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])

	const copyDiagnostics = async () => {
		try {
			await copyText(buildDiagnosticsText(getDiagnosticsSnapshot()))
			toast('Diagnóstico copiado.', 'success')
		} catch (error) {
			addDiagnosticError('Copiar diagnóstico', error)
			toast('Não foi possível copiar o diagnóstico.', 'critical')
		}
	}

	const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
		const validated = parseSettingsPatch({ [key]: value })
		if (!Object.keys(validated).length) {
			toast('Valor inválido; a configuração não foi salva.', 'critical')
			return Promise.resolve()
		}
		return jsonStorage.set(validated)
	}

	const loadCategories = async () => {
		const guildId = guildIdInput.trim()
		if (!isDiscordSnowflake(guildId)) {
			toast('Informe um ID de servidor válido.', 'critical')
			return
		}
		setLoadingCategories(true)
		try {
			setCategories(await getGuildCategories(guildId))
		} catch (error) {
			addDiagnosticError('Categorias do servidor', error)
			toast('Não foi possível carregar as categorias.', 'critical')
		} finally {
			setLoadingCategories(false)
		}
	}

	const cycleDuration = () => {
		const current = stored.ticketNotificationDurationSec ?? 8
		const index = DURATIONS.findIndex(d => d >= current)
		const next = DURATIONS[(Math.max(index, 0) + 1) % DURATIONS.length]
		void set('ticketNotificationDurationSec', next)
	}

	const excludedCount = stored.excludedParticipantIds?.length ?? 0
	const guildName = stored.ticketGuildId
		? getGuildName(stored.ticketGuildId)
		: undefined

	return (
		<Page>
			<ScrollView>
				<Stack spacing={24}>
					<TableRowGroup title="Gravação de chamada">
						<TableSwitchRow
							label="Capturar áudio remoto"
							subLabel="Decodificado do WebRTC (sink) com fallback na saída de áudio"
							value={stored.captureCallAudio}
							onValueChange={value =>
								void set('captureCallAudio', value)
							}
						/>
						<TableSwitchRow
							label="Observar microfone local"
							subLabel="Captura da entrada já aberta pelo Discord, sem segundo gravador"
							value={stored.captureLocalMic}
							onValueChange={value =>
								void set('captureLocalMic', value)
							}
						/>
						<TableSwitchRow
							label="Incluir sons que não são vozes"
							subLabel="Inclui música, notificações e soundboard no fallback de saída"
							value={stored.includeNonVoiceSounds}
							onValueChange={value =>
								void set('includeNonVoiceSounds', value)
							}
						/>
						<TableSwitchRow
							label="Separar participantes"
							subLabel="Não suportado: sink não é um ID de usuário; faixas ficam por sink/trilha"
							value={false}
							disabled
							onValueChange={() => {}}
						/>
						<TableSwitchRow
							label="Confirmar antes de gravar"
							subLabel="O botão REC abre a tela de confirmação antes de capturar"
							value={stored.confirmBeforeRecord}
							onValueChange={value =>
								void set('confirmBeforeRecord', value)
							}
						/>
					</TableRowGroup>

					<TableRowGroup title="Participantes e player">
						<TableSwitchRow
							label="Exibir avatares"
							subLabel="Avatares na seleção inline, no gravador e no player HTML"
							value={stored.showAvatars}
							onValueChange={value =>
								void set('showAvatars', value)
							}
						/>
						<TableSwitchRow
							label="Mostrar atividade de fala"
							subLabel="Pontos de quem está falando e eventos com timestamp"
							value={stored.showSpeakingActivity}
							onValueChange={value =>
								void set('showSpeakingActivity', value)
							}
						/>
						<TableRow
							label="Participantes excluídos"
							subLabel={
								excludedCount
									? `${excludedCount} na lista (válido apenas com faixas separadas)`
									: 'Nenhum. Vale apenas com faixas separadas (não suportado)'
							}
						/>
					</TableRowGroup>

					<TableRowGroup title="Notificações de tickets">
						<TableSwitchRow
							label="Notificar novos tickets"
							subLabel="Avisa quando um canal for criado na categoria monitorada"
							value={stored.ticketNotificationsEnabled}
							onValueChange={value =>
								void set('ticketNotificationsEnabled', value)
							}
						/>
						<TableRow
							label="Servidor monitorado"
							subLabel={
								stored.ticketGuildId
									? `${safeDisplayText(guildName ?? 'Servidor', 80)} (${stored.ticketGuildId})`
									: 'Nenhum servidor configurado'
							}
						/>
						<TableRow
							label="Categoria de tickets"
							subLabel={
								stored.ticketCategoryId
									? `${safeDisplayText(stored.ticketCategoryName || 'Categoria', 80)} (${stored.ticketCategoryId})`
									: 'Nenhuma categoria salva — segure uma categoria na lista ou escolha abaixo'
							}
						/>
						<View
							style={{
								paddingHorizontal: 16,
								paddingBottom: 8,
								gap: 8,
							}}
						>
							<TextInput
								value={guildIdInput}
								onChangeText={value => {
									setGuildIdInput(value)
									const trimmed = value.trim()
									if (
										trimmed === '' ||
										isDiscordSnowflake(trimmed)
									) {
										void set('ticketGuildId', trimmed)
									}
								}}
								placeholder="ID do servidor"
								keyboardType="number-pad"
								style={{
									backgroundColor: '#1e1f22',
									color: '#f2f3f5',
									borderRadius: 8,
									paddingHorizontal: 12,
									paddingVertical: 10,
								}}
							/>
							<Pressable
								accessibilityRole="button"
								onPress={() => void loadCategories()}
								style={{
									minHeight: 40,
									borderRadius: 10,
									alignItems: 'center',
									justifyContent: 'center',
									backgroundColor: '#41444b',
								}}
							>
								<Text
									style={{
										color: '#f2f3f5',
										fontWeight: '700' as const,
									}}
								>
									{loadingCategories
										? 'Carregando...'
										: 'Carregar categorias'}
								</Text>
							</Pressable>
						</View>
						{categories.map(category => (
							<TableRow
								key={category.id}
								label={category.name}
								subLabel={
									stored.ticketCategoryId === category.id
										? 'Categoria selecionada'
										: 'Toque para monitorar esta categoria'
								}
								onPress={() => {
									void set('ticketCategoryId', category.id)
									void set(
										'ticketCategoryName',
										category.name,
									)
								}}
							/>
						))}
						<TableRow
							label="Duração da notificação"
							subLabel={`${stored.ticketNotificationDurationSec ?? 8} segundos (toque para alterar)`}
							onPress={cycleDuration}
						/>
					</TableRowGroup>

					<TableRowGroup title="Diagnóstico">
						<TableRow
							label="Versão do plugin"
							subLabel={formatVersion({ plugin } as Props['api'])}
						/>
						<TableRow
							label="Estado JavaScript"
							subLabel={snapshot.jsState}
						/>
						<TableRow
							label="Estado Kotlin"
							subLabel={snapshot.kotlinState}
						/>
						<TableRow
							label="Capturador"
							subLabel={snapshot.captureHook}
						/>
						<TableRow
							label="Estado do gravador"
							subLabel={snapshot.recorderState}
						/>
						<TableRow
							label="Amostras capturadas"
							subLabel={`${snapshot.recorderSamples} · ${snapshot.recorderFormat}`}
						/>
						{Object.entries(snapshot.hooks).map(([name, state]) => (
							<TableRow
								key={name}
								label={`Hook ${name}`}
								subLabel={state}
							/>
						))}
						<TableRow
							label="Componentes encontrados"
							subLabel={
								snapshot.components.length
									? snapshot.components.join(', ')
									: 'nenhum ainda'
							}
						/>
						{snapshot.errors.length ? (
							<TableRow
								label="Erros recentes"
								subLabel={snapshot.errors.slice(-3).join(' | ')}
							/>
						) : null}
						<View
							style={{
								paddingHorizontal: 16,
								paddingVertical: 12,
								gap: 10,
							}}
						>
							<Pressable
								accessibilityRole="button"
								onPress={() => void pingNative()}
								style={{
									minHeight: 44,
									borderRadius: 10,
									alignItems: 'center',
									justifyContent: 'center',
									backgroundColor: '#41444b',
								}}
							>
								<Text
									style={{
										color: '#f2f3f5',
										fontWeight: '700' as const,
									}}
								>
									{refreshing
										? 'Verificando...'
										: 'Verificar estado nativo'}
								</Text>
							</Pressable>
							<Pressable
								accessibilityRole="button"
								onPress={() => void copyDiagnostics()}
								style={{
									minHeight: 44,
									borderRadius: 10,
									alignItems: 'center',
									justifyContent: 'center',
									backgroundColor: '#248a55',
								}}
							>
								<Text
									style={{
										color: '#ffffff',
										fontWeight: '700' as const,
									}}
								>
									Copiar diagnóstico
								</Text>
							</Pressable>
						</View>
					</TableRowGroup>
				</Stack>
			</ScrollView>
		</Page>
	)
}
