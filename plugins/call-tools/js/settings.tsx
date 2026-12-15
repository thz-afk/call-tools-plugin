import Page from '@valenced/components/Page'
import { Design } from '@valenced/discord/design'
import { callNativeMethod } from '@valenced/modules/native'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { copyText, toast } from './discord'
import { buildDiagnosticsText } from './pure/format'
import {
	addDiagnosticError,
	DefaultSettings,
	diagnostics,
	getDiagnosticsSnapshot,
	PLUGIN_ID,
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

export default function SettingsComponent({
	api: { jsonStorage, plugin },
}: Props) {
	const stored = { ...DefaultSettings, ...(jsonStorage.use() ?? {}) }
	const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot>(() =>
		getDiagnosticsSnapshot(),
	)
	const [refreshing, setRefreshing] = useState(false)

	useEffect(() => subscribeDiagnostics(setSnapshot), [])

	const pingNative = async () => {
		setRefreshing(true)
		try {
			const ping = await callNativeMethod(`${PLUGIN_ID}.ping`, [])
			updateDiagnostics({
				kotlinState: ping.ok
					? `ok (API ${ping.version})`
					: 'native respondeu sem ok',
				captureHook: ping.captureHook,
				version: formatVersion({ plugin } as Props['api']),
			})
			try {
				const status = await callNativeMethod(
					`${PLUGIN_ID}.recorder.status`,
					[],
				)
				updateDiagnostics({
					recorderState: status.state,
					recorderSamples: String(status.samplesPerChannel),
					recorderFormat:
						status.sampleRate > 0
							? `${status.sampleRate} Hz · ${status.channels} canal(is)`
							: 'unknown',
					captureHook: status.captureHook ?? diagnostics.captureHook,
				})
			} catch (error) {
				addDiagnosticError('Status do gravador', error)
			}
		} catch (error) {
			const entry = addDiagnosticError('Kotlin (ping)', error)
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

	const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
		jsonStorage.set({ [key]: value } as Partial<Settings>)

	const excludedCount = stored.excludedParticipantIds?.length ?? 0

	return (
		<Page>
			<ScrollView>
				<Stack spacing={24}>
					<TableRowGroup title="Gravação de chamada">
						<TableSwitchRow
							label="Gravar áudio remoto"
							subLabel="Captura o áudio decodificado da call (faixa mixada)"
							value={stored.recordRemoteAudio}
							onValueChange={value =>
								void set('recordRemoteAudio', value)
							}
						/>
						<TableSwitchRow
							label="Gravar microfone local"
							subLabel="Mistura seu microfone no mesmo WAV. Exige permissão de microfone"
							value={stored.recordMicrophone}
							onValueChange={value =>
								void set('recordMicrophone', value)
							}
						/>
						<TableSwitchRow
							label="Incluir sons que não são vozes"
							subLabel="Inclui música, notificações e soundboard além da voz"
							value={stored.includeNonVoiceSounds}
							onValueChange={value =>
								void set('includeNonVoiceSounds', value)
							}
						/>
						<TableSwitchRow
							label="Separar participantes"
							subLabel="Não suportado: o ponto de captura entrega a mistura dos participantes"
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
							subLabel="Avatares na seleção, no gravador e no player HTML"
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
									: 'Nenhum. Vale apenas com faixas separadas, não suportado na captura mixada'
							}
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
