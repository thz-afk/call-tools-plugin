import { getAssetIdByName } from '@valenced/assets'
import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { getModuleWithImportedPath } from '@valenced/discord/utils/modules/finders'
import { getModules } from '@valenced/modules/finders'
import { withName } from '@valenced/modules/finders/filters'
import { callNativeMethod } from '@valenced/modules/native'
import { after, instead } from '@valenced/patcher'
import { lookupGeneratedIconComponent } from '@valenced/utils/discord'
import { cloneElement, createElement } from 'react'
import { Alert } from 'react-native'
import {
	channelGuildId,
	copyWarn,
	isCategoryChannelRecord,
	isVoiceChannelRecord,
	toast,
} from './discord'
import { insertMoveButton, openMovePicker } from './move-sheets'
import {
	copyBoundedArray,
	hostProp,
	isDiscordSnowflake,
	ownValue,
	safeDisplayText,
} from './pure/validation'
import {
	activateRecorderRuntime,
	finalizeRecorderOnPluginStop,
	insertRecButton,
} from './recorder'
import SettingsComponent from './settings'
import {
	addDiagnosticError,
	DefaultSettings,
	markComponent,
	markHook,
	migrateSettings,
	PLUGIN_ID,
	parseNativeStatus,
	parseSettingsPatch,
	setSettings,
	updateDiagnostics,
} from './shared'
import { installTicketNotifications } from './tickets'
import { installSoundboardAutoPlay } from './soundboard'
import type { PluginApi } from '@valenced/plugins/types'
import type { FC, ReactElement, ReactNode } from 'react'
import type { ControlButtonDescriptor } from './recorder'
import type { Settings } from './shared'

type AnyRecord = Record<string, any>

const { ActionSheet, ActionSheetRow } = Design
let pluginRuntimeActive = false

interface ElementNode {
	type?: unknown
	props?: { children?: ReactNode; items?: unknown; label?: unknown }
	key?: string | null
}

const MAX_REACT_TREE_NODES = 4096
const MAX_REACT_TREE_DEPTH = 64
const MAX_REACT_CHILDREN = 512

function isElement(node: unknown): node is ReactElement<ElementNode['props']> {
	if (typeof node !== 'object' || node === null || Array.isArray(node))
		return false
	const marker = hostProp(node, '$$typeof')
	const props = hostProp(node, 'props')
	const reactElement =
		marker === Symbol.for('react.element') ||
		marker === Symbol.for('react.transitional.element')
	return (
		reactElement &&
		typeof props === 'object' &&
		props !== null &&
		!Array.isArray(props)
	)
}

interface TreeTraversalState {
	count: number
	visited: WeakSet<object>
}

/** Cycle-safe, bounded cloning of host-owned React trees; never mutates host elements. */
function replaceInTree(
	root: ReactNode,
	match: (node: ReactElement) => boolean,
	replace: (node: ReactElement) => ReactNode,
	depth = 0,
	state: TreeTraversalState = { count: 0, visited: new WeakSet<object>() },
): ReactNode {
	if (
		depth > MAX_REACT_TREE_DEPTH ||
		state.count >= MAX_REACT_TREE_NODES ||
		root === null ||
		typeof root !== 'object'
	)
		return root
	if (state.visited.has(root)) return root
	state.visited.add(root)
	state.count++
	if (Array.isArray(root)) {
		const len = root.length
		if (len > MAX_REACT_CHILDREN) return root
		const children = copyBoundedArray(root, MAX_REACT_CHILDREN) ?? []
		if (children.length === 0 && len > 0) {
			for (let i = 0; i < len; i++) children.push(root[i])
		}
		let changed = false
		for (let index = 0; index < children.length; index++) {
			const next = replaceInTree(
				children[index] as ReactNode,
				match,
				replace,
				depth + 1,
				state,
			)
			if (next !== children[index]) {
				children[index] = next
				changed = true
			}
		}
		return changed ? (children as ReactNode) : root
	}
	if (!isElement(root)) return root
	try {
		if (match(root)) return replace(root)
		const children = hostProp(hostProp(root, 'props'), 'children')
		if (children === undefined || children === null) return root
		const next = replaceInTree(
			children as ReactNode,
			match,
			replace,
			depth + 1,
			state,
		)
		if (next === children) return root
		return Array.isArray(next)
			? cloneElement(root, undefined, ...(next as ReactNode[]))
			: cloneElement(root, undefined, next as ReactNode)
	} catch {
		return root
	}
}

/** Add an action-sheet group by cloning, never mutating a host-owned element. */
function patchActionSheetChildren(
	tree: ReactElement,
	group: ReactNode,
	position: 'prepend' | 'append',
): ReactElement {
	return replaceInTree(
		tree,
		node => hostProp(node, 'type') === ActionSheet,
		node => {
			const existing = hostProp(hostProp(node, 'props'), 'children')
			let children: unknown[]
			if (Array.isArray(existing)) {
				if (existing.length > MAX_REACT_CHILDREN - 1) return node
				const strict = copyBoundedArray(
					existing,
					MAX_REACT_CHILDREN - 1,
				)
				if (strict) {
					children = strict
				} else {
					children = []
					for (let i = 0; i < existing.length; i++) {
						children.push(existing[i])
					}
				}
			} else {
				children =
					existing === undefined || existing === null
						? []
						: [existing]
			}
			const nextChildren =
				position === 'prepend'
					? [group, ...children]
					: [...children, group]
			return cloneElement(
				node,
				undefined,
				...(nextChildren as ReactNode[]),
			)
		},
	) as ReactElement
}

/** Snapshot bounded host-owned menu sections without invoking iterators. */
function readBoundedMenuSections(node: ReactElement): unknown[][] | null {
	try {
		const rawItems = hostProp(hostProp(node, 'props'), 'items')
		if (
			!Array.isArray(rawItems) ||
			rawItems.length === 0 ||
			rawItems.length > 64
		)
			return null
		const result: unknown[][] = []
		let total = 0
		for (let i = 0; i < rawItems.length; i++) {
			const rawSection = rawItems[i]
			if (!Array.isArray(rawSection) || rawSection.length > 64)
				return null
			total += rawSection.length
			if (total > 256) return null
			const section: unknown[] = []
			for (let j = 0; j < rawSection.length; j++) {
				section.push(rawSection[j])
			}
			result.push(section)
		}
		return result
	} catch {
		return null
	}
}

// ---------------------------------------------------------------------------
// Voice channel long-press: "Mover participantes"
// ---------------------------------------------------------------------------

interface ChannelSheetProps {
	channel: AnyRecord
	onClose?: () => void
}

function closeSheet(onClose?: () => void) {
	if (typeof onClose === 'function') onClose()
	else ActionSheetActionCreators.hideActionSheet()
}

type ChannelSheetComponent = FC<ChannelSheetProps>

interface TicketCategorySelection {
	id: string
	name: string
	guildId: string
}

function patchChannelLongPress(
	onError: (error: unknown) => void,
	onSelectCategory: (category: TicketCategorySelection) => void,
): () => void {
	const wrappers = new WeakMap<ChannelSheetComponent, ChannelSheetComponent>()
	let unpatch: (() => void) | undefined

	// Runs the inner sheet during the wrapper render so its hooks keep working.
	const wrap = (Inner: ChannelSheetComponent): ChannelSheetComponent => {
		let Wrapper = wrappers.get(Inner)
		if (!Wrapper) {
			Wrapper = props => {
				const tree = Inner(props) as ReactElement | null
				if (!pluginRuntimeActive || !tree) return tree as ReactElement
				try {
					const channel = hostProp(props, 'channel')
					const onCloseValue = hostProp(props, 'onClose')
					const onClose =
						typeof onCloseValue === 'function'
							? (onCloseValue as () => void)
							: undefined
					const channelId = hostProp(channel, 'id')
					const channelName = hostProp(channel, 'name')
					const guildId = channelGuildId(channel as AnyRecord)
					if (
						!isDiscordSnowflake(channelId) ||
						!isDiscordSnowflake(guildId)
					)
						return tree
					const safeChannelName = safeDisplayText(
						typeof channelName === 'string'
							? channelName
							: channelId,
						100,
					)

					if (isCategoryChannelRecord(channel)) {
						markHook('category long-press', 'found')
						const group = (
							<ActionSheetRow.Group
								hasIcons
								key="call-tools-ticket-category-group"
							>
								<ActionSheetRow
									label="Usar categoria para tickets"
									icon={
										<ActionSheetRow.Icon
											IconComponent={lookupGeneratedIconComponent(
												'CopyIcon',
											)}
										/>
									}
									onPress={() => {
										if (!pluginRuntimeActive) return
										closeSheet(onClose)
										onSelectCategory({
											id: channelId,
											name: safeChannelName,
											guildId,
										})
									}}
								/>
							</ActionSheetRow.Group>
						)
						return patchActionSheetChildren(tree, group, 'prepend')
					}

					if (isVoiceChannelRecord(channel)) {
						const iconId = getAssetIdByName('ArrowLargeUpIcon')
						const group = (
							<ActionSheetRow.Group
								hasIcons
								key="call-tools-move-group"
							>
								<ActionSheetRow
									label="Mover participantes"
									icon={
										iconId != null ? (
											<ActionSheetRow.Icon
												source={iconId}
											/>
										) : undefined
									}
									onPress={() => {
										if (!pluginRuntimeActive) return
										closeSheet(onClose)
										openMovePicker({
											id: channelId,
											name: safeChannelName,
											guildId,
										})
									}}
								/>
							</ActionSheetRow.Group>
						)
						return patchActionSheetChildren(tree, group, 'prepend')
					}
				} catch (error) {
					onError(error)
				}
				return tree
			}
			wrappers.set(Inner, Wrapper)
		}
		return Wrapper
	}

	const unsubscribe = getModules(
		// modules/channel/native/ChannelLongPressActionSheet.tsx
		withName<ChannelSheetComponent>('ChannelLongPressActionSheet'),
		mod => {
			if (!pluginRuntimeActive) return
			markHook('ChannelLongPressActionSheet', 'found')
			markComponent('ChannelLongPressActionSheet')
			const module = mod as { default: ChannelSheetComponent }
			unpatch = instead(module, 'default', (args, Sheet) => {
				const tree = Reflect.apply(
					Sheet,
					undefined,
					args,
				) as ReactElement | null
				if (!pluginRuntimeActive || !isElement(tree)) return tree
				const Inner = hostProp(tree, 'type')
				if (
					typeof Inner !== 'function' ||
					hostProp(Inner, 'name') !==
						'ChannelLongPressActionSheetConnected'
				)
					return tree
				const innerProps = hostProp(tree, 'props')
				const forwardedProps: Record<string, unknown> = {}
				if (innerProps && typeof innerProps === 'object') {
					for (const key of Object.keys(innerProps).slice(0, 64)) {
						if (
							key !== '__proto__' &&
							key !== 'constructor' &&
							key !== 'prototype'
						) {
							forwardedProps[key] = hostProp(innerProps, key)
						}
					}
				}
				const channel = hostProp(innerProps, 'channel')
				const onCloseValue = hostProp(innerProps, 'onClose')
				return createElement(wrap(Inner as ChannelSheetComponent), {
					...(forwardedProps as Partial<ChannelSheetProps>),
					channel: channel as AnyRecord,
					...(typeof onCloseValue === 'function'
						? { onClose: onCloseValue as () => void }
						: {}),
					key: hostProp(tree, 'key') as string | null | undefined,
				})
			})
		},
		{ returnNamespace: true },
	)

	return () => {
		unsubscribe()
		unpatch?.()
	}
}

// ---------------------------------------------------------------------------
// Message long-press: "Copiar warn" with the message author id
// ---------------------------------------------------------------------------

interface MessageSheetProps {
	message: AnyRecord
	channel: AnyRecord
}

type MessageSheetComponent = FC<MessageSheetProps>

function patchMessageLongPress(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModules(
		// modules/messages/native/long_press/LongPressMessageActionSheet.tsx
		withName<MessageSheetComponent>('LongPressMessageActionSheet'),
		mod => {
			if (!pluginRuntimeActive) return
			markHook('LongPressMessageActionSheet', 'found')
			markComponent('LongPressMessageActionSheet')
			const module = mod as { default: MessageSheetComponent }
			unpatch = instead(module, 'default', (args, Sheet) => {
				const tree = Reflect.apply(
					Sheet,
					undefined,
					args,
				) as ReactElement | null
				if (!pluginRuntimeActive) return tree
				try {
					const message = hostProp(args[0], 'message')
					const author = hostProp(message, 'author')
					const authorId = hostProp(author, 'id')
					if (tree && isDiscordSnowflake(authorId)) {
						const group = (
							<ActionSheetRow.Group key="call-tools-copy-warn-group">
								<ActionSheetRow
									label="Copiar warn"
									icon={
										<ActionSheetRow.Icon
											IconComponent={lookupGeneratedIconComponent(
												'CopyIcon',
											)}
										/>
									}
									onPress={() => {
										if (!pluginRuntimeActive) return
										closeSheet()
										void copyWarn(
											authorId,
											() => pluginRuntimeActive,
										)
									}}
								/>
							</ActionSheetRow.Group>
						)
						return patchActionSheetChildren(tree, group, 'append')
					}
				} catch (error) {
					onError(error)
				}
				return tree
			})
		},
		{ returnNamespace: true },
	)
	return () => {
		unsubscribe()
		unpatch?.()
	}
}

// ---------------------------------------------------------------------------
// Profile overflow menu (three dots): "Copiar warn"
// ---------------------------------------------------------------------------

interface OverflowMenuProps {
	user: AnyRecord
	currentUser?: AnyRecord
	displayProfile?: AnyRecord
	channel?: AnyRecord
	children?: ReactNode
}

type OverflowMenuComponent = FC<OverflowMenuProps>

function patchProfileOverflow(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModules(
		// modules/user_profile/native/UserProfileOverflowMenu.tsx
		withName<OverflowMenuComponent>('UserProfileOverflowMenu'),
		mod => {
			if (!pluginRuntimeActive) return
			markHook('UserProfileOverflowMenu', 'found')
			markComponent('UserProfileOverflowMenu')
			const module = mod as { default: OverflowMenuComponent }
			unpatch = instead(module, 'default', (args, Menu) => {
				const tree = Reflect.apply(
					Menu,
					undefined,
					args,
				) as ReactElement | null
				if (!pluginRuntimeActive) return tree
				try {
					const user = hostProp(args[0], 'user')
					const userId = hostProp(user, 'id')
					if (!tree || !isDiscordSnowflake(userId)) return tree
					return replaceInTree(
						tree,
						node => {
							const sections = readBoundedMenuSections(node)
							return Boolean(
								sections?.some(section =>
									section.some(
										item =>
											item !== null &&
											typeof item === 'object' &&
											typeof hostProp(item, 'label') ===
												'string' &&
											typeof hostProp(item, 'action') ===
												'function',
									),
								),
							)
						},
						node => {
							const items = readBoundedMenuSections(node)
							if (!items) return node
							const already = items.some(section =>
								section.some(
									item =>
										item !== null &&
										typeof item === 'object' &&
										hostProp(item, 'label') ===
											'Copiar warn',
								),
							)
							if (already) return node
							return cloneElement(node, {
								items: [
									...items,
									[
										{
											label: 'Copiar warn',
											action: () => {
												ActionSheetActionCreators.hideActionSheet()
												void copyWarn(
													userId,
													() => pluginRuntimeActive,
												)
											},
										},
									],
								],
							} as Partial<ElementNode['props']>)
						},
					) as ReactElement
				} catch (error) {
					onError(error)
					return tree
				}
			})
		},
		{ returnNamespace: true },
	)
	return () => {
		unsubscribe()
		unpatch?.()
	}
}

// ---------------------------------------------------------------------------
// Voice panel: REC button next to the mic controls
// ---------------------------------------------------------------------------

function patchVoiceControls(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModuleWithImportedPath<Record<string, unknown>>(
		// modules/voice_panel/native/controls/useControlsButtons.tsx
		'modules/voice_panel/native/controls/useControlsButtons.tsx',
		module => {
			if (!pluginRuntimeActive) return
			markHook('useControlsButtons', 'found')
			markComponent('useControlsButtons')
			try {
				unpatch = after(
					module as Record<'default', (...args: any[]) => any>,
					'default',
					(buttons: unknown) => {
						try {
							if (!pluginRuntimeActive || !Array.isArray(buttons))
								return buttons
							return insertMoveButton(
								insertRecButton(
									buttons as ControlButtonDescriptor[],
								),
							)
						} catch (error) {
							onError(error)
							return buttons
						}
					},
				)
			} catch (error) {
				onError(error)
			}
		},
	)
	return () => {
		unsubscribe?.()
		unpatch?.()
	}
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export default plugin<{ jsonStorage: Settings }>({
	jsonStorage: {
		load: true,
		default: DefaultSettings,
	},
	start(api: PluginApi<{ jsonStorage: Settings }>) {
		const { cleanup, jsonStorage, plugin } = api
		pluginRuntimeActive = true
		activateRecorderRuntime()
		const onError = (error: unknown) => {
			if (!pluginRuntimeActive) return
			const entry = addDiagnosticError('Patch', error)
			try {
				plugin.reportError(new Error(entry))
			} catch (reportError) {
				addDiagnosticError('Valenced reportError', reportError)
			}
		}

		const stored: unknown = jsonStorage.cache
		setSettings({
			...migrateSettings(stored),
			...parseSettingsPatch(stored),
		})
		const unsubscribeStorage = jsonStorage.subscribe(update => {
			// Merge-mode updates are partial external input; whitelist at every event.
			if (pluginRuntimeActive) setSettings(update)
		})

		const version = plugin.manifest.version
		const versionText = `${version.nums.join('.')}${version.label ? `-${version.label}` : ''}`
		updateDiagnostics({
			version: versionText,
			jsState: 'started',
			startedAt: new Date().toISOString(),
		})

		const pingNative = async () => {
			try {
				const statusRaw: unknown = await callNativeMethod(
					`${PLUGIN_ID}.recording.status`,
					[],
				)
				const status = parseNativeStatus(statusRaw)
				if (!pluginRuntimeActive) return
				const captureHook = [
					`webrtc onData=${status.webRtcSinkMethodHooks ?? 0} addSink=${status.webRtcAddSinkHooks ?? 0} (${status.webRtcCapturedBytes ?? 0}B)`,
					`AudioTrack hooks=${status.hookedMethods ?? 0} writes=${status.audioTrackWriteCalls ?? 0} accepted=${status.audioTrackAcceptedWrites ?? 0} rejected=${status.audioTrackRejectedWrites ?? 0}`,
					`micRead hooks=${status.microphoneReadHooks ?? 0} reads=${status.microphoneReadCalls ?? 0}`,
					status.fallbackCaptureMode ? 'fallback=MEDIA/UNKNOWN' : '',
					status.webRtcDiscoveryError
						? `webrtc erro: ${status.webRtcDiscoveryError}`
						: '',
					status.hasApplicationContext === false
						? 'sem contexto do app'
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
				})
				markHook('native.status', 'ok')
			} catch (error) {
				if (!pluginRuntimeActive) return
				const entry = addDiagnosticError('Kotlin (status)', error)
				updateDiagnostics({ kotlinState: `unavailable: ${entry}` })
				markHook('native.status', 'failed')
			}
		}
		void pingNative()

		const onSelectCategory = (category: TicketCategorySelection) => {
			if (!pluginRuntimeActive) return
			const validated = parseSettingsPatch({
				ticketGuildId: ownValue(category, 'guildId'),
				ticketCategoryId: ownValue(category, 'id'),
				ticketCategoryName: ownValue(category, 'name'),
			})
			if (!validated.ticketGuildId || !validated.ticketCategoryId) {
				toast(
					'Categoria inválida; nenhuma configuração foi alterada.',
					'critical',
				)
				return
			}
			const safeName =
				typeof validated.ticketCategoryName === 'string'
					? validated.ticketCategoryName
					: ''
			Alert.alert(
				'Usar categoria para tickets?',
				`Novos canais criados em “${safeName}” vão gerar uma notificação clicável.`,
				[
					{ text: 'Cancelar', style: 'cancel' },
					{
						text: 'Selecionar categoria',
						onPress: () => {
							void (async () => {
								try {
									await jsonStorage.set(validated)
									if (!pluginRuntimeActive) return
									setSettings(validated)
									markHook(
										'ticket category (long-press)',
										'selected',
									)
									toast(
										`Categoria ${safeName} será monitorada para tickets.`,
										'success',
									)
								} catch (error) {
									if (!pluginRuntimeActive) return
									addDiagnosticError(
										'Selecionar categoria de tickets',
										error,
									)
									toast(
										'Não foi possível salvar a categoria.',
										'critical',
									)
								}
							})()
						},
					},
				],
			)
		}

		cleanup(
			() => {
				pluginRuntimeActive = false
			},
			unsubscribeStorage,
			patchChannelLongPress(onError, onSelectCategory),
			patchMessageLongPress(onError),
			patchProfileOverflow(onError),
			patchVoiceControls(onError),
			installTicketNotifications(),
			installSoundboardAutoPlay(),
		)
	},
	async stop(api: PluginApi<{ jsonStorage: Settings }>) {
		pluginRuntimeActive = false
		// Finish through the same JS path so participant metadata is retained;
		// native Plugin.stop() runs only after this lifecycle resolves.
		await finalizeRecorderOnPluginStop()
		updateDiagnostics({ jsState: 'stopped' })
		api.plugin.requireReload()
	},
	SettingsComponent,
})
