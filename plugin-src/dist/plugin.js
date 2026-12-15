(() => {
    'use strict'

    const PLUGIN_ID = 'dev.valenced.call-tools'
    const DEFAULTS = { showAvatars: true }

    const React = valenced.react.React
    const RN = valenced.react.ReactNative
    const h = React.createElement
    const {
        View,
        Text,
        Image,
        Pressable,
        ScrollView,
        Switch,
        Alert,
    } = RN

    const getModules = valenced.modules.finders.getModules
    const withProps = valenced.modules.finders.filters.withProps
    const insteadJSX = valenced.react.jsxRuntime.insteadJSX
    const Stores = valenced.discord.flux.Stores
    const Actions = valenced.discord.actions
    const Clipboard = valenced.externals.ReactNativeClipboard.Clipboard
    const BottomSheet = valenced.discord.design.Design.BottomSheet
    const SheetHeader = valenced.components.SheetHeader

    const CHANNEL_EXPORTS = [
        'VoiceChannelItem',
        'VoiceChannelRow',
        'VoiceChannelListItem',
        'VoiceChannel',
        'ChannelItem',
        'GuildChannelItem',
        'ChannelListItem',
    ]

    const CONTEXT_SOURCE_EXPORTS = [
        'UserContextMenu',
        'MessageContextMenu',
        'UserProfileContextMenu',
        'ProfileContextMenu',
        'UserProfileActions',
        'MessageLongPressMenu',
        'MessageActionSheet',
    ]

    const patchedRows = new WeakMap()
    const patchedContextSources = new WeakMap()
    const patchedMenus = new WeakSet()
    let pluginApi

    // Visible diagnostics: a plugin can be enabled while no Discord component
    // from the current client build matches our hooks. Never hide that state.
    const diagnostics = {
        started: false,
        channelModules: [],
        contextModules: [],
        menuModules: [],
        errors: [],
        startedAt: null,
    }
    const diagnosticListeners = new Set()

    function updateDiagnostics(patch) {
        Object.assign(diagnostics, patch)
        for (const listener of diagnosticListeners) {
            try { listener({ ...diagnostics }) } catch {}
        }
    }

    function addDiagnosticError(area, error) {
        const entry = `${area}: ${String(error?.message ?? error)}`
        updateDiagnostics({ errors: [...diagnostics.errors.slice(-4), entry] })
        try { pluginApi?.logger?.error?.(`[${PLUGIN_ID}] ${entry}`, error) } catch {}
    }

    async function saveSetting(api, patch) {
        try {
            await api.jsonStorage.set(patch)
            const stored = await api.jsonStorage.get()
            const matches = Object.entries(patch).every(([key, value]) => stored?.[key] === value)
            if (!matches) throw new Error('O valor salvo não pôde ser confirmado no armazenamento do plugin.')
            try { api.logger?.log?.(`[${PLUGIN_ID}] settings saved: ${Object.keys(patch).join(', ')}`) } catch {}
            return true
        } catch (error) {
            Alert.alert('Não foi possível salvar', String(error?.message ?? error))
            addDiagnosticError('Armazenamento', error)
            return false
        }
    }

    const colors = {
        text: '#f2f3f5',
        muted: '#b5bac1',
        subtle: '#949ba4',
        green: '#248a55',
        surface: '#2b2d31',
        selected: '#243c31',
        border: '#42464d',
        red: '#da373c',
    }

    const styles = {
        description: { color: colors.muted, fontSize: 13, lineHeight: 19, marginHorizontal: 16, marginTop: 8, marginBottom: 12 },
        list: { maxHeight: 420, marginHorizontal: 12 },
        memberRow: { minHeight: 58, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10, marginBottom: 4 },
        memberSelected: { backgroundColor: colors.selected },
        avatar: { width: 38, height: 38, borderRadius: 19, backgroundColor: '#343943' },
        avatarFallback: { alignItems: 'center', justifyContent: 'center' },
        avatarText: { color: '#ffffff', fontWeight: '700' },
        memberText: { flex: 1, marginLeft: 10, marginRight: 10 },
        memberName: { color: colors.text, fontSize: 14, fontWeight: '600' },
        memberUsername: { color: colors.subtle, fontSize: 11, marginTop: 2 },
        checkbox: { width: 23, height: 23, borderRadius: 7, borderWidth: 1, borderColor: '#727986', alignItems: 'center', justifyContent: 'center' },
        checkboxActive: { backgroundColor: colors.green, borderColor: colors.green },
        checkmark: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
        empty: { color: colors.muted, textAlign: 'center', padding: 24, lineHeight: 20 },
        footer: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 },
        button: { flex: 1, minHeight: 46, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
        cancelButton: { backgroundColor: '#41444b' },
        primaryButton: { backgroundColor: colors.green },
        disabledButton: { opacity: 0.45 },
        cancelText: { color: colors.text, fontSize: 13, fontWeight: '700' },
        primaryText: { color: '#ffffff', fontSize: 13, fontWeight: '700' },
        destinationRow: { minHeight: 50, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: '#35383f' },
        destinationName: { flex: 1, color: colors.text, fontSize: 14, marginLeft: 8 },
        voiceIcon: { color: colors.muted, fontSize: 18 },
        chevron: { color: colors.subtle, fontSize: 23 },
        resultContainer: { padding: 18, gap: 10 },
        resultTitle: { color: colors.text, fontSize: 17, fontWeight: '700', marginBottom: 4 },
        resultSuccess: { color: '#57f287', fontSize: 14, fontWeight: '700' },
        resultFailure: { color: '#f0a5a5', fontSize: 12, lineHeight: 18 },
        settingTitle: { color: colors.text, fontSize: 16, fontWeight: '700', marginBottom: 6 },
        settingText: { color: colors.muted, fontSize: 13, lineHeight: 19, marginBottom: 10 },
        settingRow: { minHeight: 50, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    }

    function safeStore(name) {
        try { return Stores?.[name] } catch { return undefined }
    }

    function asValues(value) {
        if (!value) return []
        if (Array.isArray(value)) return value
        if (typeof value.values === 'function') {
            try { return [...value.values()] } catch {}
        }
        if (typeof value.toArray === 'function') {
            try { return value.toArray() } catch {}
        }
        if (typeof value.valueSeq === 'function') {
            try { return value.valueSeq().toArray() } catch {}
        }
        if (typeof value === 'object') return Object.values(value)
        return []
    }

    function getUser(userId) {
        try { return safeStore('UserStore')?.getUser?.(String(userId)) } catch { return undefined }
    }

    function getUserInfo(userId, showAvatars = true) {
        const user = getUser(userId)
        let avatarUrl
        if (showAvatars) {
            try { avatarUrl = user?.getAvatarURL?.(null, 128, true) } catch {}
            if (!avatarUrl && user?.avatar) {
                const ext = String(user.avatar).startsWith('a_') ? 'gif' : 'png'
                avatarUrl = `https://cdn.discordapp.com/avatars/${userId}/${user.avatar}.${ext}?size=128`
            }
        }
        return {
            id: String(userId),
            name: String(user?.globalName ?? user?.global_name ?? user?.username ?? `Usuário ${String(userId).slice(-4)}`),
            username: String(user?.username ?? user?.tag ?? user?.globalName ?? userId),
            avatarUrl,
        }
    }

    function getCurrentUserId() {
        try {
            const user = safeStore('UserStore')?.getCurrentUser?.()
            return user?.id ? String(user.id) : undefined
        } catch { return undefined }
    }

    function getVoiceStatesForChannel(channelId, guildId) {
        const store = safeStore('VoiceStateStore') ?? safeStore('VoiceStatesStore')
        if (!store) return []
        const calls = [
            () => store.getVoiceStatesForChannel?.(channelId),
            () => store.getVoiceStatesForGuild?.(guildId),
            () => store.getVoiceStates?.(guildId),
            () => store.getAllVoiceStates?.(),
        ]
        for (let i = 0; i < calls.length; i++) {
            try {
                const result = calls[i]()
                if (!result) continue
                const states = asValues(result)
                const filtered = states.filter(state => {
                    const stateChannelId = String(state?.channelId ?? state?.channel_id ?? state?.channel?.id ?? '')
                    const stateGuildId = String(state?.guildId ?? state?.guild_id ?? state?.guild?.id ?? guildId)
                    return stateChannelId === String(channelId) && stateGuildId === String(guildId)
                })
                if (filtered.length) return filtered
                if (i === 0 && states.length) return states
            } catch {}
        }
        return []
    }

    function getChannel(channelId) {
        for (const name of ['ChannelStore', 'GuildChannelStore', 'GuildChannelsStore']) {
            try {
                const channel = safeStore(name)?.getChannel?.(String(channelId))
                if (channel) return channel
            } catch {}
        }
        return undefined
    }

    function isVoiceChannel(channel) {
        const raw = channel?.type ?? channel?.channelType
        const type = typeof raw === 'string' ? raw.toUpperCase() : raw
        if (type === 2 || type === 13 || type === 'GUILD_VOICE' || type === 'GUILD_STAGE_VOICE') return true
        try { return channel?.isVoice?.() === true || channel?.isStageVoice?.() === true } catch { return false }
    }

    function collectChannels(value, output, depth = 0, seen = new Set()) {
        if (!value || depth > 5 || typeof value !== 'object' || seen.has(value)) return
        seen.add(value)
        if (value instanceof Map || value instanceof Set) {
            for (const item of value.values()) collectChannels(item, output, depth + 1, seen)
            return
        }
        if (typeof value.valueSeq === 'function') {
            try { collectChannels(value.valueSeq().toArray(), output, depth + 1, seen); return } catch {}
        }
        if (typeof value.toJS === 'function') {
            try { collectChannels(value.toJS(), output, depth + 1, seen); return } catch {}
        }
        if (typeof value.toArray === 'function') {
            try { collectChannels(value.toArray(), output, depth + 1, seen); return } catch {}
        }
        if (Array.isArray(value)) {
            for (const item of value) collectChannels(item, output, depth + 1, seen)
            return
        }
        if (value.id && (value.guild_id || value.guildId) && ('type' in value || typeof value.isVoice === 'function'))
            output.set(String(value.id), value)
        for (const child of Object.values(value)) {
            if (child && typeof child === 'object') collectChannels(child, output, depth + 1, seen)
        }
    }

    function getGuildVoiceChannels(guildId, sourceChannelId) {
        const found = new Map()
        for (const name of ['GuildChannelStore', 'GuildChannelsStore', 'ChannelStore']) {
            const store = safeStore(name)
            if (!store) continue
            for (const method of ['getChannels', 'getMutableGuildChannelsForGuild', 'getGuildChannels', 'getChannelsForGuild', 'getGuildChannelIds', 'getChannelIds']) {
                try {
                    const value = store[method]?.(guildId)
                    collectChannels(value, found)
                    for (const candidate of asValues(value)) {
                        const id = typeof candidate === 'string' || typeof candidate === 'number' ? String(candidate) : String(candidate?.id ?? '')
                        if (/^\d{5,25}$/.test(id)) {
                            const channel = getChannel(id)
                            if (channel) found.set(id, channel)
                        }
                    }
                } catch {}
            }
        }
        return [...found.values()]
            .filter(channel => String(channel.guild_id ?? channel.guildId ?? '') === String(guildId) && String(channel.id) !== String(sourceChannelId) && isVoiceChannel(channel))
            .map(channel => ({ id: String(channel.id), name: String(channel.name ?? 'Canal de voz') }))
            .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
    }

    function channelInfoFromProps(props) {
        const candidates = [
            props?.channelId,
            props?.channel_id,
            props?.channel?.id,
            typeof props?.channel === 'string' || typeof props?.channel === 'number' ? props.channel : undefined,
            props?.voiceChannel?.id,
            props?.channelRecord?.id,
            props?.item?.channelId,
            props?.item?.channel_id,
            props?.item?.id,
            props?.record?.channelId,
            props?.record?.id,
        ]
        const channelId = candidates.find(value => value != null)
        if (!channelId || !/^\d{5,25}$/.test(String(channelId))) return undefined
        const channel = (props?.channel && typeof props.channel === 'object' ? props.channel : undefined) ?? props?.voiceChannel ?? props?.channelRecord ?? getChannel(channelId)
        if (!channel || !isVoiceChannel(channel)) return undefined
        const guildId = String(channel.guild_id ?? channel.guildId ?? props?.guildId ?? props?.guild_id ?? '')
        if (!/^\d{5,25}$/.test(guildId)) return undefined
        return { id: String(channelId), guildId, name: String(channel.name ?? channel.displayName ?? 'canal de voz') }
    }

    function getAuthToken() {
        for (const name of ['AuthenticationStore', 'AuthStore']) {
            const store = safeStore(name)
            try {
                const token = store?.getToken?.() ?? store?.token
                if (typeof token === 'string' && token.length > 10) return token
            } catch {}
        }
        return undefined
    }

    function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

    async function patchMemberVoiceChannel(guildId, userId, channelId, token) {
        const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}`, {
            method: 'PATCH',
            headers: { Authorization: token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel_id: channelId }),
        })
        if (response.ok) return
        let detail = ''
        try { detail = String((await response.json())?.message ?? '') } catch {}
        const error = new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
        error.status = response.status
        error.retryAfter = response.headers?.get?.('Retry-After')
        throw error
    }

    async function moveMembersSequentially(guildId, sourceChannelId, memberIds, destination) {
        const token = getAuthToken()
        if (!token) throw new Error('Não consegui acessar a sessão autenticada do Discord.')
        const moved = []
        const failed = []
        let stoppedEarly
        for (const userId of memberIds) {
            const participant = getUserInfo(userId, false)
            const stillThere = new Set(getVoiceStatesForChannel(sourceChannelId, guildId).map(state => String(state?.userId ?? state?.user_id ?? state?.user?.id ?? '')))
            if (!stillThere.has(String(userId))) {
                failed.push({ id: String(userId), name: participant.name, reason: 'A pessoa já não está na call de origem.' })
                continue
            }
            try {
                await patchMemberVoiceChannel(guildId, userId, destination.id, token)
                moved.push(String(userId))
            } catch (error) {
                const status = Number(error?.status)
                if (status === 429) {
                    const retryAfter = Math.min(10000, Math.max(500, Number(error?.retryAfter ?? 1) * 1000))
                    await wait(retryAfter)
                    try {
                        await patchMemberVoiceChannel(guildId, userId, destination.id, token)
                        moved.push(String(userId))
                    } catch (retryError) {
                        failed.push({ id: String(userId), name: participant.name, reason: String(retryError?.message ?? retryError) })
                        if (Number(retryError?.status) === 403) {
                            stoppedEarly = 'O Discord recusou a operação por falta de permissão. Os próximos participantes não foram tentados.'
                            break
                        }
                    }
                } else {
                    failed.push({ id: String(userId), name: participant.name, reason: String(error?.message ?? error) })
                    if (status === 403) {
                        stoppedEarly = 'O Discord recusou a operação por falta de permissão. Os próximos participantes não foram tentados.'
                        break
                    }
                }
            }
            await wait(550)
        }
        return { moved, failed, stoppedEarly }
    }

    function closeMoveSheet() {
        try { Actions.ActionSheetActionCreators.hideActionSheet('VALENCED_CALL_TOOLS_MOVE') } catch {}
    }

    function VoiceMoveSheet(props) {
        const [selected, setSelected] = React.useState(() => new Set())
        const [stage, setStage] = React.useState('members')
        const [busy, setBusy] = React.useState(false)
        const [result, setResult] = React.useState(null)
        const chosen = props.participants.filter(member => selected.has(member.id))

        const cancel = () => {
            if (busy) return
            closeMoveSheet()
        }
        const toggle = id => setSelected(current => {
            const next = new Set(current)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
        const chooseDestination = destination => {
            const names = chosen.map(member => member.name).join(', ')
            Alert.alert(
                'Confirmar movimentação',
                `Mover ${selected.size} ${selected.size === 1 ? 'pessoa' : 'pessoas'} de #${props.sourceName} para #${destination.name}?\n\n${names}`,
                [
                    { text: 'Voltar', style: 'cancel' },
                    { text: 'Mover um por um', onPress: () => {
                        setBusy(true)
                        moveMembersSequentially(props.guildId, props.sourceChannelId, [...selected], destination)
                            .then(setResult)
                            .then(() => setStage('result'))
                            .catch(error => setResult({ moved: [], failed: chosen.map(member => ({ id: member.id, name: member.name, reason: String(error?.message ?? error) })) }))
                            .finally(() => setBusy(false))
                    } },
                ],
            )
        }

        let content
        if (stage === 'members') {
            content = h(View, null,
                h(Text, { style: styles.description }, 'Marque as pessoas conectadas nesta call. Depois escolha o canal de destino.'),
                h(ScrollView, { style: styles.list }, props.participants.length ? props.participants.map(member => {
                    const active = selected.has(member.id)
                    return h(Pressable, { key: member.id, onPress: () => toggle(member.id), style: [styles.memberRow, active && styles.memberSelected] },
                        member.avatarUrl
                            ? h(Image, { source: { uri: member.avatarUrl }, style: styles.avatar })
                            : h(View, { style: [styles.avatar, styles.avatarFallback] }, h(Text, { style: styles.avatarText }, member.name.slice(0, 1).toUpperCase())),
                        h(View, { style: styles.memberText },
                            h(Text, { style: styles.memberName, numberOfLines: 1 }, member.name),
                            h(Text, { style: styles.memberUsername, numberOfLines: 1 }, `@${member.username}`),
                        ),
                        h(View, { style: [styles.checkbox, active && styles.checkboxActive] }, active ? h(Text, { style: styles.checkmark }, '✓') : null),
                    )
                }) : h(Text, { style: styles.empty }, 'Não encontrei participantes nesta call.')),
                h(View, { style: styles.footer },
                    h(Pressable, { onPress: cancel, style: [styles.button, styles.cancelButton] }, h(Text, { style: styles.cancelText }, 'Cancelar seleção')),
                    h(Pressable, { disabled: !selected.size || busy, onPress: () => setStage('destinations'), style: [styles.button, styles.primaryButton, (!selected.size || busy) && styles.disabledButton] }, h(Text, { style: styles.primaryText }, `Escolher destino (${selected.size})`)),
                ),
            )
        } else if (stage === 'destinations') {
            content = h(View, null,
                h(Text, { style: styles.description }, `${selected.size} ${selected.size === 1 ? 'pessoa selecionada' : 'pessoas selecionadas'}. Toque no canal de destino.`),
                h(ScrollView, { style: styles.list }, props.destinations.length ? props.destinations.map(destination => h(Pressable, { key: destination.id, disabled: busy, onPress: () => chooseDestination(destination), style: styles.destinationRow },
                    h(Text, { style: styles.voiceIcon }, '◖'),
                    h(Text, { style: styles.destinationName }, destination.name),
                    h(Text, { style: styles.chevron }, '›'),
                )) : h(Text, { style: styles.empty }, 'Não encontrei outros canais de voz nesta comunidade.')),
                h(View, { style: styles.footer },
                    h(Pressable, { disabled: busy, onPress: () => setStage('members'), style: [styles.button, styles.cancelButton] }, h(Text, { style: styles.cancelText }, 'Voltar')),
                    h(Pressable, { disabled: busy, onPress: cancel, style: [styles.button, styles.primaryButton] }, h(Text, { style: styles.primaryText }, 'Cancelar seleção')),
                ),
            )
        } else {
            const summary = result ?? { moved: [], failed: [] }
            content = h(View, { style: styles.resultContainer },
                h(Text, { style: styles.resultTitle }, 'Resultado da movimentação'),
                h(Text, { style: styles.resultSuccess }, `✓ ${summary.moved.length} movido(s)`),
                ...summary.failed.map(item => h(Text, { key: item.id, style: styles.resultFailure }, `• ${item.name}: ${item.reason}`)),
                summary.stoppedEarly ? h(Text, { style: styles.resultFailure }, summary.stoppedEarly) : null,
                h(Pressable, { onPress: closeMoveSheet, style: [styles.button, styles.primaryButton] }, h(Text, { style: styles.primaryText }, 'Fechar')),
            )
        }
        return h(BottomSheet, { scrollable: true, header: h(SheetHeader, { title: stage === 'members' ? `Selecionar pessoas · #${props.sourceName}` : stage === 'destinations' ? 'Escolher call de destino' : 'Resultado da movimentação' }) }, content)
    }

    function openMovePicker(source) {
        const settings = pluginApi?.jsonStorage?.cache ?? DEFAULTS
        const showAvatars = settings.showAvatars !== false
        const states = getVoiceStatesForChannel(source.id, source.guildId)
        const currentUserId = getCurrentUserId()
        const ids = [...new Set(states.map(state => String(state?.userId ?? state?.user_id ?? state?.user?.id ?? '')).filter(id => /^\d{5,25}$/.test(id) && id !== currentUserId))]
        const participants = ids.map(id => getUserInfo(id, showAvatars))
        if (!participants.length) {
            Alert.alert('Nenhum participante encontrado', 'Não consegui obter a lista de pessoas conectadas nesta call. O resultado depende do VoiceStateStore desta versão do Discord.')
            return
        }
        const destinations = getGuildVoiceChannels(source.guildId, source.id)
        Actions.ActionSheetActionCreators.openLazy(Promise.resolve({ default: VoiceMoveSheet }), 'VALENCED_CALL_TOOLS_MOVE', {
            sourceName: source.name,
            sourceChannelId: source.id,
            guildId: source.guildId,
            participants,
            destinations,
        }, 'replaceTopSheet')
    }

    function mapElementTree(node, visit) {
        if (Array.isArray(node)) {
            let changed = false
            const next = node.map(child => {
                const mapped = mapElementTree(child, visit)
                if (mapped !== child) changed = true
                return mapped
            })
            return changed ? next : node
        }
        if (!React.isValidElement(node)) return node
        const patch = visit(node)
        const children = node.props?.children
        const mappedChildren = children === undefined ? children : mapElementTree(children, visit)
        if (!patch && mappedChildren === children) return node
        return React.cloneElement(node, { ...(patch ?? {}), ...(mappedChildren === children ? {} : { children: mappedChildren }) })
    }

    function patchChannelRow(Component) {
        const existing = patchedRows.get(Component)
        if (existing) return existing
        const Patched = function ValencedCallToolsChannelRow(props) {
            const rendered = Component(props)
            const channel = channelInfoFromProps(props)
            if (!channel) return rendered
            let attached = false
            return mapElementTree(rendered, element => {
                if (attached || typeof element.props?.onPress !== 'function') return undefined
                attached = true
                return {
                    onLongPress: () => openMovePicker(channel),
                    delayLongPress: 450,
                    accessibilityHint: 'Mantenha pressionado para selecionar pessoas e movê-las para outra call',
                }
            })
        }
        patchedRows.set(Component, Patched)
        return Patched
    }

    function getTargetUserId(props) {
        const messageId = props?.messageId ?? props?.message_id ?? props?.message?.id
        const channelId = props?.channelId ?? props?.channel_id ?? props?.message?.channel_id
        let storedMessage
        if (messageId && channelId) {
            try { storedMessage = safeStore('MessageStore')?.getMessage?.(String(channelId), String(messageId)) } catch {}
        }
        const candidates = [
            props?.userId, props?.user_id, props?.targetUserId, props?.target_user_id,
            props?.recipientId, props?.recipient_id, props?.user?.id,
            props?.targetUser?.id, props?.target_user?.id,
            props?.member?.userId, props?.member?.user_id, props?.member?.user?.id,
            props?.message?.author?.id, props?.message?.user_id,
            storedMessage?.author?.id, storedMessage?.user_id,
            props?.author?.id, props?.authorId, props?.context?.userId,
            props?.context?.user_id, props?.context?.user?.id,
            props?.target?.id, props?.subject?.id,
        ]
        const id = candidates.find(value => value != null)
        return id != null && /^\d{5,25}$/.test(String(id)) ? String(id) : undefined
    }

    function appendCopyWarnItem(items, userId) {
        if (!Array.isArray(items)) return items
        const exists = items.some(group => (Array.isArray(group) ? group : [group]).some(item => String(item?.label ?? '').toLowerCase() === 'copiar warn'))
        if (exists) return items
        const item = {
            label: 'Copiar warn',
            action: () => {
                const command = `s!warn ${userId}`
                try {
                    Clipboard.setString(command)
                    Actions.ToastActionCreators.open('VALENCED_COPY_WARN', { text: `Copiado: ${command}` })
                } catch (error) {
                    Alert.alert('Não foi possível copiar', String(error?.message ?? error))
                }
            },
        }
        return [...items, item]
    }

    function patchContextSource(Component) {
        const existing = patchedContextSources.get(Component)
        if (existing) return existing
        const Patched = function ValencedCopyWarnContextSource(props) {
            const rendered = Component(props)
            const userId = getTargetUserId(props)
            if (!userId) return rendered
            let inserted = false
            return mapElementTree(rendered, element => {
                if (inserted || !Array.isArray(element.props?.items)) return undefined
                if (typeof element.props?.children !== 'function' && !element.props?.title) return undefined
                inserted = true
                return { items: appendCopyWarnItem(element.props.items, userId) }
            })
        }
        patchedContextSources.set(Component, Patched)
        return Patched
    }

    function installPatches(api) {
        const recordModule = (key, exportName) => {
            const current = diagnostics[key]
            if (!current.includes(exportName)) updateDiagnostics({ [key]: [...current, exportName] })
        }

        for (const exportName of CHANNEL_EXPORTS) {
            try {
                const unsubscribe = getModules(withProps(exportName), exports => {
                    try {
                        const Component = exports?.[exportName]
                        if (typeof Component !== 'function') return
                        recordModule('channelModules', exportName)
                        const unpatch = insteadJSX(Component, ([type, props, key], jsx) => {
                            if (typeof type !== 'function' || type.prototype?.isReactComponent) return jsx(type, props, key)
                            return jsx(patchChannelRow(type), props, key)
                        })
                        api.cleanup(unpatch)
                        try { api.logger?.log?.(`[${PLUGIN_ID}] channel component matched: ${exportName}`) } catch {}
                    } catch (error) {
                        addDiagnosticError(`Hook de canal ${exportName}`, error)
                    }
                }, { max: 1 })
                api.cleanup(unsubscribe)
            } catch (error) {
                addDiagnosticError(`Busca de canal ${exportName}`, error)
            }
        }

        try {
            const menuUnsubscribe = getModules(withProps('ContextMenu'), exports => {
                try {
                    const Component = exports?.ContextMenu
                    if (typeof Component !== 'function' || patchedMenus.has(Component)) return
                    patchedMenus.add(Component)
                    recordModule('menuModules', 'ContextMenu')
                    const unpatch = insteadJSX(Component, ([type, props, key], jsx) => {
                        const userId = getTargetUserId(props)
                        if (!userId || !Array.isArray(props?.items)) return jsx(type, props, key)
                        return jsx(type, { ...props, items: appendCopyWarnItem(props.items, userId) }, key)
                    })
                    api.cleanup(unpatch)
                    try { api.logger?.log?.(`[${PLUGIN_ID}] ContextMenu component matched`) } catch {}
                } catch (error) {
                    addDiagnosticError('Hook ContextMenu', error)
                }
            }, { max: 4 })
            api.cleanup(menuUnsubscribe)
        } catch (error) {
            addDiagnosticError('Busca ContextMenu', error)
        }

        for (const exportName of CONTEXT_SOURCE_EXPORTS) {
            try {
                const unsubscribe = getModules(withProps(exportName), exports => {
                    try {
                        const Component = exports?.[exportName]
                        if (typeof Component !== 'function') return
                        recordModule('contextModules', exportName)
                        const unpatch = insteadJSX(Component, ([type, props, key], jsx) => {
                            if (typeof type !== 'function' || type.prototype?.isReactComponent) return jsx(type, props, key)
                            return jsx(patchContextSource(type), props, key)
                        })
                        api.cleanup(unpatch)
                        try { api.logger?.log?.(`[${PLUGIN_ID}] context component matched: ${exportName}`) } catch {}
                    } catch (error) {
                        addDiagnosticError(`Hook de contexto ${exportName}`, error)
                    }
                }, { max: 1 })
                api.cleanup(unsubscribe)
            } catch (error) {
                addDiagnosticError(`Busca de contexto ${exportName}`, error)
            }
        }

        updateDiagnostics({ started: true, startedAt: Date.now() })
        try {
            api.logger?.log?.(
                `[${PLUGIN_ID}] start concluído; aguardando módulos. Nomes monitorados: ${CHANNEL_EXPORTS.length} de canais, ${CONTEXT_SOURCE_EXPORTS.length} de contexto e ContextMenu.`,
            )
        } catch {}
    }

    function SettingsComponent({ api }) {
        const stored = { ...DEFAULTS, ...(api.jsonStorage.use() ?? {}) }
        const [diag, setDiag] = React.useState({ ...diagnostics })

        React.useEffect(() => {
            const listener = value => setDiag(value)
            diagnosticListeners.add(listener)
            setDiag({ ...diagnostics })
            return () => diagnosticListeners.delete(listener)
        }, [])

        const copyDiagnostics = () => {
            const report = [
                `Plugin iniciado: ${diag.started ? 'sim' : 'não'}`,
                `Componentes de canal encontrados: ${diag.channelModules.join(', ') || 'nenhum'}`,
                `Componentes de contexto encontrados: ${diag.contextModules.join(', ') || 'nenhum'}`,
                `Menus encontrados: ${diag.menuModules.join(', ') || 'nenhum'}`,
                `Erros: ${diag.errors.join(' | ') || 'nenhum registrado'}`,
            ].join('\n')
            try {
                Clipboard.setString(report)
                Alert.alert('Diagnóstico copiado', 'Cole o relatório aqui para identificarmos por que os comandos não aparecem.')
            } catch (error) {
                Alert.alert('Falha ao copiar diagnóstico', String(error?.message ?? error))
            }
        }

        return h(ScrollView, { contentContainerStyle: { padding: 16, paddingBottom: 36 } },
            h(Text, { style: styles.settingTitle }, 'Call Tools'),
            h(Text, { style: styles.settingText }, 'Segure um canal de voz para selecionar participantes e movê-los um por um para outra call. Nos menus de perfil e mensagem, use “Copiar warn” para copiar s!warn com o ID do autor.'),
            h(View, { style: styles.settingRow },
                h(View, { style: { flex: 1, paddingRight: 12 } },
                    h(Text, { style: { color: colors.text, fontSize: 14, fontWeight: '600' } }, 'Mostrar avatares'),
                    h(Text, { style: { color: colors.muted, fontSize: 12 } }, 'Só altera as fotos dentro da tela de seleção de participantes; não ativa a movimentação nem a gravação.'),
                ),
                h(Switch, { value: stored.showAvatars !== false, onValueChange: value => void saveSetting(api, { showAvatars: value }) }),
            ),
            h(View, { style: { marginTop: 18, padding: 12, borderRadius: 10, backgroundColor: '#20242c' } },
                h(Text, { style: styles.settingTitle }, 'Diagnóstico de integração'),
                h(Text, { style: styles.settingText }, `Estado: ${diag.started ? 'plugin iniciado' : 'aguardando inicialização'}`),
                h(Text, { style: styles.settingText }, `Componentes de canais encontrados: ${diag.channelModules.length}`),
                h(Text, { style: styles.settingText }, `Componentes de perfil/mensagem encontrados: ${diag.contextModules.length}`),
                h(Text, { style: styles.settingText }, `Menus encontrados: ${diag.menuModules.length}`),
                diag.errors.length
                    ? h(Text, { style: { color: '#f0a5a5', fontSize: 12, lineHeight: 18, marginBottom: 10 } }, `Último erro: ${diag.errors[diag.errors.length - 1]}`)
                    : h(Text, { style: styles.settingText }, 'Nenhum erro registrado. Zero componentes encontrados significa que os nomes internos do Discord não coincidem com esta versão.'),
                h(Pressable, { onPress: copyDiagnostics, style: [styles.button, styles.cancelButton] },
                    h(Text, { style: styles.cancelText }, 'Copiar diagnóstico'),
                ),
            ),
            h(Text, { style: { color: colors.subtle, fontSize: 11, lineHeight: 17, marginTop: 12 } }, 'Para testar: mantenha pressionado um canal de voz. Para copiar warn, abra o menu de contexto do perfil ou de uma mensagem. Se nada aparecer, envie o diagnóstico acima. Esta versão ainda não contém o gravador nativo de áudio.'),
        )
    }

    return {
        default: {
            jsonStorage: { load: true, default: DEFAULTS },
            start(api) {
                pluginApi = api
                installPatches(api)
                api.logger?.info?.(`[${PLUGIN_ID}] patches registrados`)
            },
            SettingsComponent,
        },
    }
})()
