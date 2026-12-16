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
import { Pressable, View } from 'react-native'
import {
	channelGuildId,
	copyWarn,
	getCurrentUserId,
	isVoiceChannelType,
} from './discord'
import {
	activateInlineMove,
	chooseInlineDestination,
	getInlineMoveState,
	InlineMoveToolbar,
	InlineParticipantRow,
	insertMoveButton,
	useInlineMove,
} from './inline-move'
import { insertRecButton } from './recorder'
import SettingsComponent from './settings'
import {
	addDiagnosticError,
	DefaultSettings,
	markComponent,
	markHook,
	migrateSettings,
	PLUGIN_ID,
	setSettings,
	updateDiagnostics,
} from './shared'
import { installTicketNotifications } from './tickets'
import type { PluginApi } from '@valenced/plugins/types'
import type { FC, ReactElement, ReactNode } from 'react'
import type { ControlButtonDescriptor } from './recorder'
import type { Settings } from './shared'

type AnyRecord = Record<string, any>

const { ActionSheet, ActionSheetRow } = Design

interface ElementNode {
	type?: unknown
	props?: { children?: ReactNode; items?: unknown; label?: unknown }
	key?: string | null
}

function isElement(node: unknown): node is ReactElement<ElementNode['props']> {
	const candidate = node as { $$typeof?: unknown; props?: unknown } | null
	return (
		typeof candidate === 'object' &&
		candidate !== null &&
		candidate.$$typeof !== undefined &&
		typeof candidate.props === 'object'
	)
}

function findActionSheet(element: unknown): ReactElement | undefined {
	if (!element || typeof element !== 'object') return undefined
	if (Array.isArray(element)) {
		for (const child of element) {
			const found = findActionSheet(child)
			if (found) return found
		}
		return undefined
	}
	const node = element as ElementNode
	if (node.type === ActionSheet) return element as ReactElement
	return findActionSheet(node.props?.children)
}

function closeSheet(onClose?: () => void) {
	if (typeof onClose === 'function') onClose()
	else ActionSheetActionCreators.hideActionSheet()
}

function replaceInTree(
	root: ReactNode,
	match: (node: ReactElement) => boolean,
	replace: (node: ReactElement) => ReactNode,
	depth = 0,
): ReactNode {
	if (depth > 12 || !isElement(root)) return root
	const node = root as ReactElement
	if (match(node)) return replace(node)
	const children = (node.props as ElementNode['props'])?.children
	if (Array.isArray(children)) {
		for (let i = 0; i < children.length; i++) {
			const next = replaceInTree(children[i], match, replace, depth + 1)
			if (next === children[i]) continue
			const copy = [...children]
			copy[i] = next
			return cloneElement(node, undefined, ...copy)
		}
		return root
	}
	if (children === undefined || children === null) return root
	const next = replaceInTree(children, match, replace, depth + 1)
	return next === children
		? root
		: cloneElement(node, undefined, next as ReactNode)
}

// ---------------------------------------------------------------------------
// Voice channel long-press: "Mover participantes"
// ---------------------------------------------------------------------------

interface ChannelSheetProps {
	channel: AnyRecord
	onClose?: () => void
}

type ChannelSheetComponent = FC<ChannelSheetProps>

function patchChannelLongPress(onError: (error: unknown) => void): () => void {
	const wrappers = new WeakMap<ChannelSheetComponent, ChannelSheetComponent>()
	let unpatch: (() => void) | undefined

	// Runs the inner sheet during the wrapper render so its hooks keep working.
	const wrap = (Inner: ChannelSheetComponent): ChannelSheetComponent => {
		let Wrapper = wrappers.get(Inner)
		if (!Wrapper) {
			Wrapper = props => {
				const tree = Inner(props) as ReactElement | null
				try {
					const { channel, onClose } = props
					const isVocal =
						typeof channel?.isGuildVocal === 'function'
							? channel.isGuildVocal()
							: isVoiceChannelType(channel?.type)
					if (tree && isVocal) {
						const sheet = findActionSheet(tree)
						if (sheet) {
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
											closeSheet(onClose)
											activateInlineMove({
												id: String(channel.id),
												name: String(
													channel.name ?? channel.id,
												),
												guildId:
													channelGuildId(channel),
											})
										}}
									/>
								</ActionSheetRow.Group>
							)
							const sheetProps = sheet.props as {
								children?: ReactNode
							}
							const children = [sheetProps.children]
								.flat()
								.filter(Boolean)
							children.unshift(group)
							;(
								sheet as { props: { children: ReactNode } }
							).props.children = children
						}
					}
				} catch (error) {
					onError(error)
				}
				return tree as ReactElement
			}
			wrappers.set(Inner, Wrapper)
		}
		return Wrapper
	}

	const unsubscribe = getModules(
		// modules/channel/native/ChannelLongPressActionSheet.tsx
		withName<ChannelSheetComponent>('ChannelLongPressActionSheet'),
		mod => {
			markHook('ChannelLongPressActionSheet', 'found')
			markComponent('ChannelLongPressActionSheet')
			const module = mod as { default: ChannelSheetComponent }
			unpatch = instead(module, 'default', (args, Sheet) => {
				const tree = Reflect.apply(
					Sheet,
					undefined,
					args,
				) as ReactElement | null
				const Inner = (tree as ElementNode | null)?.type
				if (
					typeof Inner !== 'function' ||
					(Inner as { name?: string }).name !==
						'ChannelLongPressActionSheetConnected'
				) {
					return tree
				}
				return createElement(wrap(Inner as ChannelSheetComponent), {
					...(tree!.props as ChannelSheetProps),
					key: tree!.key,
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
			markHook('LongPressMessageActionSheet', 'found')
			markComponent('LongPressMessageActionSheet')
			const module = mod as { default: MessageSheetComponent }
			unpatch = instead(module, 'default', (args, Sheet) => {
				const tree = Reflect.apply(
					Sheet,
					undefined,
					args,
				) as ReactElement | null
				try {
					const [{ message }] = args as [MessageSheetProps]
					const authorId = message?.author?.id
					if (tree && authorId) {
						const sheet = findActionSheet(tree)
						if (sheet) {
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
											closeSheet()
											void copyWarn(String(authorId))
										}}
									/>
								</ActionSheetRow.Group>
							)
							const sheetProps = sheet.props as {
								children?: ReactNode
							}
							const children = [sheetProps.children]
								.flat()
								.filter(Boolean)
							children.push(group)
							;(
								sheet as { props: { children: ReactNode } }
							).props.children = children
						}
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
			markHook('UserProfileOverflowMenu', 'found')
			markComponent('UserProfileOverflowMenu')
			const module = mod as { default: OverflowMenuComponent }
			unpatch = instead(module, 'default', (args, Menu) => {
				const tree = Reflect.apply(
					Menu,
					undefined,
					args,
				) as ReactElement | null
				try {
					const [{ user }] = args as [OverflowMenuProps]
					const userId = user?.id
					if (!tree || !userId) return tree
					return replaceInTree(
						tree,
						node => {
							const items = (node.props as ElementNode['props'])
								?.items
							return (
								Array.isArray(items) &&
								items.length > 0 &&
								items.every(section =>
									Array.isArray(section),
								) &&
								items
									.flat()
									.some(
										item =>
											item &&
											typeof item === 'object' &&
											'label' in (item as AnyRecord) &&
											'action' in (item as AnyRecord),
									)
							)
						},
						node => {
							const items = (node.props as ElementNode['props'])!
								.items as unknown[]
							const already = items
								.flat()
								.some(
									item =>
										(item as AnyRecord)?.label ===
										'Copiar warn',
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
												void copyWarn(String(userId))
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
			markHook('useControlsButtons', 'found')
			markComponent('useControlsButtons')
			try {
				unpatch = after(
					module as Record<'default', (...args: any[]) => any>,
					'default',
					(buttons: unknown) => {
						try {
							if (!Array.isArray(buttons)) return buttons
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
// Inline move selection on Discord's own rows (no extra window)
// ---------------------------------------------------------------------------

function patchVoiceUserRow(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModuleWithImportedPath<Record<string, unknown>>(
		// modules/guild_sidebar/native/VoiceUser.tsx (default: VoiceUserConnected)
		'modules/guild_sidebar/native/VoiceUser.tsx',
		module => {
			markHook('VoiceUser row', 'found')
			markComponent('VoiceUser')
			try {
				unpatch = instead(
					module as Record<'default', (...args: any[]) => any>,
					'default',
					(args, Original) => {
						const tree = Reflect.apply(Original, undefined, args)
						try {
							const [{ channel, user }] = args as [
								{ channel: AnyRecord; user: AnyRecord },
							]
							const move = getInlineMoveState()
							if (
								!move.active ||
								move.stage !== 'members' ||
								!user?.id
							)
								return tree
							if (String(channel?.id) !== move.sourceId)
								return tree
							if (String(user.id) === getCurrentUserId())
								return tree
							return (
								<InlineParticipantRow userId={String(user.id)}>
									{tree as ReactNode}
								</InlineParticipantRow>
							)
						} catch (error) {
							onError(error)
							return tree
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

function patchVoiceMemberRow(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModuleWithImportedPath<Record<string, unknown>>(
		// modules/voice_calls/native/action_sheet/VoiceMemberUser.tsx (memo default)
		'modules/voice_calls/native/action_sheet/VoiceMemberUser.tsx',
		module => {
			markHook('VoiceMemberUser row', 'found')
			markComponent('VoiceMemberUser')
			try {
				unpatch = instead(
					module as Record<'default', any>,
					'default',
					(args, Original) => {
						const OriginalFn =
							typeof Original === 'function'
								? Original
								: (Original as { type?: unknown })?.type
						if (typeof OriginalFn !== 'function') return Original
						const tree = Reflect.apply(
							OriginalFn as (...a: unknown[]) => unknown,
							undefined,
							args,
						)
						try {
							const [props] = args as [
								{
									user?: AnyRecord
									voiceState?: AnyRecord
									channel?: AnyRecord
								},
							]
							const move = getInlineMoveState()
							if (
								!move.active ||
								move.stage !== 'members' ||
								!props?.user?.id
							) {
								return tree
							}
							const channelId = String(
								props.channel?.id ??
									props.voiceState?.channelId ??
									'',
							)
							if (channelId !== move.sourceId) return tree
							if (String(props.user.id) === getCurrentUserId())
								return tree
							return (
								<InlineParticipantRow
									userId={String(props.user.id)}
								>
									{tree as ReactNode}
								</InlineParticipantRow>
							)
						} catch (error) {
							onError(error)
							return tree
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

function InlineChannelWrapper({
	channel,
	children,
}: {
	channel: AnyRecord
	children: ReactNode
}) {
	const move = useInlineMove()
	const channelId = String(channel?.id ?? '')
	const isSource = move.active && channelId === move.sourceId
	const isDestinationStage =
		move.active &&
		(move.stage === 'destination' || move.stage === 'confirm') &&
		isVoiceChannelType(channel?.type) &&
		channelId !== move.sourceId
	const isChosen = move.destination?.id === channelId
	return (
		<View style={{ position: 'relative' }}>
			{children}
			{isSource ? <InlineMoveToolbar /> : null}
			{isDestinationStage ? (
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`Mover para ${String(channel?.name ?? '')}`}
					onPress={() =>
						chooseInlineDestination({
							id: channelId,
							name: String(channel?.name ?? channelId),
						})
					}
					style={{
						position: 'absolute',
						left: 0,
						right: 0,
						top: 0,
						bottom: 0,
						borderWidth: isChosen ? 2 : 0,
						borderColor: '#57f287',
						borderRadius: 8,
					}}
				/>
			) : null}
		</View>
	)
}

function patchChannelItemRow(onError: (error: unknown) => void): () => void {
	let unpatch: (() => void) | undefined
	const unsubscribe = getModuleWithImportedPath<Record<string, unknown>>(
		// modules/main_tabs_v2/native/shared_components/guild_channels/ChannelItem.tsx
		'modules/main_tabs_v2/native/shared_components/guild_channels/ChannelItem.tsx',
		module => {
			markHook('renderChannelItem', 'found')
			markComponent('renderChannelItem')
			try {
				unpatch = instead(
					module as Record<
						'renderChannelItem',
						(...args: any[]) => any
					>,
					'renderChannelItem',
					(args, Original) => {
						const tree = Reflect.apply(Original, undefined, args)
						try {
							const [{ channel }] = args as [
								{ channel: AnyRecord },
							]
							if (!channel?.id) return tree
							return (
								<InlineChannelWrapper channel={channel}>
									{tree as ReactNode}
								</InlineChannelWrapper>
							)
						} catch (error) {
							onError(error)
							return tree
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
		const onError = (error: unknown) => {
			const entry = addDiagnosticError('Patch', error)
			try {
				plugin.reportError(new Error(entry))
			} catch {}
		}

		const stored = (jsonStorage.cache ?? {}) as Record<string, unknown>
		setSettings({
			...DefaultSettings,
			...migrateSettings(stored),
			...(stored as Partial<Settings>),
		})
		const unsubscribeStorage = jsonStorage.subscribe(update => {
			setSettings(update as Partial<Settings>)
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
				const status = await callNativeMethod(
					`${PLUGIN_ID}.recording.status`,
					[],
				)
				updateDiagnostics({
					kotlinState: 'ok (recording.status)',
					captureHook: `webrtc onData=${status.webRtcSinkMethodHooks ?? 0} addSink=${status.webRtcAddSinkHooks ?? 0} audiotrack=${status.hookedMethods ?? 0} micRead=${status.microphoneReadHooks ?? 0}`,
					recorderState: status.recording ? 'recording' : 'idle',
					recorderSamples: String(status.capturedBytes ?? 0),
				})
				markHook('native.status', 'ok')
			} catch (error) {
				const entry = addDiagnosticError('Kotlin (status)', error)
				updateDiagnostics({ kotlinState: `unavailable: ${entry}` })
				markHook('native.status', 'failed')
			}
		}
		void pingNative()

		cleanup(
			unsubscribeStorage,
			patchChannelLongPress(onError),
			patchMessageLongPress(onError),
			patchProfileOverflow(onError),
			patchVoiceControls(onError),
			patchVoiceUserRow(onError),
			patchVoiceMemberRow(onError),
			patchChannelItemRow(onError),
			installTicketNotifications(),
		)
	},
	stop(api: PluginApi<{ jsonStorage: Settings }>) {
		void callNativeMethod(`${PLUGIN_ID}.recording.stop`, ['{}']).catch(
			() => {},
		)
		updateDiagnostics({ jsState: 'stopped' })
		api.plugin.requireReload()
	},
	SettingsComponent,
})
