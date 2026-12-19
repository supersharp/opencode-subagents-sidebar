import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type SessionSummary = {
  id: string
  title?: string
  parentID?: string
  status?: string
  time?: {
    created?: number
    updated?: number
  }
}

type ToolState = {
  status?: string
  input?: unknown
  content?: Array<{ type?: string; text?: string }>
  title?: string
  error?: string
  metadata?: Record<string, unknown>
}

type MessagePart = {
  type?: string
  text?: string
  name?: string
  tool?: string
  id?: string
  state?: ToolState
}

type SessionMessage = {
  id?: string
  type?: string
  role?: string
  time?: { created?: number }
  info?: {
    id?: string
    role?: string
    time?: { created?: number }
  }
  content?: MessagePart[]
  parts?: MessagePart[]
}

type PluginView = any

const LIST_INSTANCE = "list"

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Tabs = ctx.GetService("Tabs")
  const Store = ctx.GetService("Store")
  const changed = ctx.CreateSignal()

  const openInSidebarStore = Store.Value<boolean>("open-in-sidebar", true)
  openInSidebarStore.Changed.Connect(() => changed.Fire())

  let lastParentId: string | null = Sessions.Routed?.()?.id ?? null
  let redirecting = false

  let allSessions: SessionSummary[] = []
  let loadingSessions = false

  const knownOpenIds = new Set<string>()
  const messagesBySession = new Map<string, SessionMessage[]>()
  const messageErrors = new Map<string, string>()
  const loadedMessages = new Set<string>()
  const loadingMessages = new Set<string>()
  const pendingMessages = new Set<string>()
  const expandedKeys = new Set<string>()

  function getActiveParentId(fallback?: string): string | null {
    if (fallback) return fallback
    return lastParentId ?? Sessions.Routed?.()?.id ?? null
  }

  function getChildren(parentId: string | null): SessionSummary[] {
    if (!parentId) return []
    return allSessions
      .filter((s) => s.parentID === parentId)
      .sort((a, b) => (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0))
  }

  function shortTitle(s: SessionSummary): string {
    const raw = (s.title ?? "").trim()
    if (!raw) return s.id.slice(0, 12)
    return raw.length > 28 ? raw.slice(0, 27) + "..." : raw
  }

  function isRunning(s: SessionSummary): boolean {
    const st = (s.status ?? "").toLowerCase()
    return st === "running" || st === "busy" || st === "pending"
  }

  function titleForSessionId(id: string): string {
    const cached = allSessions.find((s) => s.id === id)
    if (cached?.title?.trim()) return shortTitle(cached)
    const live = Sessions.Get?.(id) as { title?: string } | null | undefined
    const liveTitle = typeof live?.title === "string" ? live.title.trim() : ""
    if (liveTitle) return shortTitle({ id, title: liveTitle })
    return id.slice(0, 12)
  }

  function extractArray<T>(json: unknown): T[] | null {
    if (Array.isArray(json)) return json as T[]
    if (json && typeof json === "object") {
      const obj = json as Record<string, unknown>
      for (const key of ["data", "items", "messages", "sessions"]) {
        if (Array.isArray(obj[key])) return obj[key] as T[]
      }
    }
    return null
  }

  function eventSessionId(event: unknown): string | null {
    const data = (event as { data?: Record<string, unknown> } | undefined)?.data ?? (event as Record<string, unknown> | undefined)
    if (!data) return null
    const direct = (data as { sessionID?: unknown; sessionId?: unknown }).sessionID ?? (data as { sessionId?: unknown }).sessionId
    if (typeof direct === "string" && direct) return direct
    for (const key of ["info", "part", "message"]) {
      const nested = (data as Record<string, unknown>)[key] as Record<string, unknown> | undefined
      const sid = nested?.sessionID ?? nested?.sessionId
      if (typeof sid === "string" && sid) return sid
    }
    return null
  }

  function fetchSessions() {
    if (!Server.IsLive() || loadingSessions) return
    loadingSessions = true
    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync("GET", "/api/session?limit=500")
        const list = res.ok ? extractArray<SessionSummary>(res.json) : null
        if (list) {
          allSessions = list
          changed.Fire()
        }
      } finally {
        loadingSessions = false
      }
    })
  }

  function fetchMessages(sessionId: string) {
    if (!Server.IsLive()) return
    if (loadingMessages.has(sessionId)) {
      pendingMessages.add(sessionId)
      return
    }
    loadingMessages.add(sessionId)
    messageErrors.delete(sessionId)
    changed.Fire()
    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync("GET", `/api/session/${encodeURIComponent(sessionId)}/message`)
        if (res.ok) {
          const list = extractArray<SessionMessage>(res.json)
          if (list) {
            messagesBySession.set(sessionId, list)
            loadedMessages.add(sessionId)
            messageErrors.delete(sessionId)
          } else {
            messageErrors.set(sessionId, "Unexpected message response format.")
          }
        } else {
          messageErrors.set(sessionId, res.error ?? `Failed to load messages (HTTP ${res.status ?? "?"})`)
        }
      } catch (err) {
        messageErrors.set(sessionId, err instanceof Error ? err.message : String(err))
      } finally {
        loadingMessages.delete(sessionId)
        changed.Fire()
        if (pendingMessages.delete(sessionId)) fetchMessages(sessionId)
      }
    })
  }

  function openSubagentTab(sessionId: string, ownerSessionId?: string) {
    knownOpenIds.add(sessionId)
    fetchMessages(sessionId)
    const options: Record<string, unknown> = { instance: sessionId }
    if (ownerSessionId) options.sessionId = ownerSessionId
    Layout.OpenPanel("subagents", options)
    changed.Fire()
  }

  function openSubagentList(ownerSessionId?: string) {
    fetchSessions()
    const options: Record<string, unknown> = { instance: LIST_INSTANCE }
    if (ownerSessionId) options.sessionId = ownerSessionId
    Layout.OpenPanel("subagents", options)
    changed.Fire()
  }

  function storedSubagentIds(sessionId?: string): string[] {
    const sid = sessionId ?? getActiveParentId() ?? undefined
    if (!sid || typeof Layout.StoredPanels !== "function") return []
    const keys = Layout.StoredPanels(sid) ?? []
    const ids: string[] = []
    for (const key of keys) {
      if (!key.startsWith("subagents:")) continue
      const id = key.slice("subagents:".length)
      if (id && id !== LIST_INSTANCE) ids.push(id)
    }
    return ids
  }

  function activeSubagentTab(sessionId?: string): boolean {
    const sid = sessionId ?? getActiveParentId() ?? undefined
    if (!sid || typeof Layout.StoredPanels !== "function") return false
    const keys = Layout.StoredPanels(sid) ?? []
    for (const key of keys) {
      if (!key.startsWith("subagents:")) continue
      const state = Layout.PanelState?.(key, sid)
      if (state === "selected" || state === "visible") return true
    }
    return false
  }

  function refreshSubagents(sessionId?: string) {
    fetchSessions()
    const ids = new Set<string>(storedSubagentIds(sessionId))
    for (const id of knownOpenIds) ids.add(id)
    for (const id of ids) fetchMessages(id)
    changed.Fire()
  }

  function toggleExpanded(key: string) {
    if (expandedKeys.has(key)) expandedKeys.delete(key)
    else expandedKeys.add(key)
    changed.Fire()
  }

  function truncate(value: string, max: number): string {
    if (value.length <= max) return value
    return value.slice(0, max - 1) + "..."
  }

  function oneLine(value: string): string {
    return value.replace(/\s+/g, " ").trim()
  }

  function messageParts(message: SessionMessage): MessagePart[] {
    if (Array.isArray(message.content)) return message.content
    if (Array.isArray(message.parts)) return message.parts
    return []
  }

  function messageTime(message: SessionMessage): number {
    return message.time?.created ?? message.info?.time?.created ?? 0
  }

  function messageRole(message: SessionMessage): string {
    return message.role ?? message.info?.role ?? message.type ?? "assistant"
  }

  function prettyToolName(name: string): string {
    if (!name) return "Tool"
    return name
      .replace(/[_-]+/g, " ")
      .replace(/^\w/, (c) => c.toUpperCase())
  }

  function toolSummary(input: unknown): string {
    if (!input || typeof input !== "object") return ""
    const obj = input as Record<string, unknown>
    for (const key of ["filePath", "path", "command", "pattern", "query", "url", "description", "prompt", "title"]) {
      const value = obj[key]
      if (typeof value === "string" && value.trim()) return truncate(oneLine(value), 120)
    }
    const parts: string[] = []
    for (const [key, value] of Object.entries(obj)) {
      if (value == null || typeof value === "object") continue
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        parts.push(`${key}=${oneLine(String(value))}`)
      }
      if (parts.length >= 2) break
    }
    return truncate(parts.join(" "), 120)
  }

  function toolOutput(part: MessagePart): string {
    const state = part.state ?? {}
    const chunks: string[] = []
    if (Array.isArray(state.content)) {
      for (const item of state.content) {
        if (item && typeof item.text === "string" && item.text.trim()) chunks.push(item.text)
      }
    }
    if (!chunks.length && typeof state.error === "string" && state.error.trim()) {
      chunks.push(state.error)
    }
    if (!chunks.length && typeof part.text === "string" && part.text.trim()) {
      chunks.push(part.text)
    }
    return truncate(chunks.join("\n\n").trim(), 4000)
  }

  function toolStatus(part: MessagePart): string {
    return (part.state?.status ?? "completed").toLowerCase()
  }

  function renderReasoning(part: MessagePart, key: string, view: PluginView) {
    const text = (part.text ?? "").trim()
    if (!text) return null
    const open = expandedKeys.has(key)
    return ui.col({ w: "full", gap: 0 }, [
      ui.collapsible(
        {
          key: key + "-reasoning",
          title: "Thinking",
          open,
          size: "small",
          ghost: true,
          onToggle: view.Handler(() => toggleExpanded(key)),
        },
        open
          ? [
              ui.col(
                {
                  w: "full",
                  pl: 12,
                  pr: 8,
                  pb: 4,
                  color: "text-weak",
                },
                [ui.markdown({ source: truncate(text, 12000), size: 12, w: "full" })],
              ),
            ]
          : [],
      ),
    ])
  }

  function renderTool(part: MessagePart, key: string, view: PluginView) {
    const name = part.name ?? part.tool ?? "tool"
    const state = part.state ?? {}
    const status = toolStatus(part)
    const summary = toolSummary(state.input)
    const title = prettyToolName(name) + (summary ? " - " + summary : "")
    const output = toolOutput(part)
    const open = expandedKeys.has(key)
    return ui.col(
      {
        key: key + "-tool",
        w: "full",
        px: 8,
        py: 4,
        gap: 0,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
      },
      [
        ui.collapsible(
          {
            key: key + "-tool-collapse",
            title,
            badge: state.title || status,
            open,
            size: "small",
            onToggle: view.Handler(() => toggleExpanded(key)),
          },
          open
            ? [
                ui.col({ w: "full", px: 8, pb: 8, gap: 6 }, [
                  ...(output ? [ui.markdown({ source: truncate(output, 4000), size: 12, w: "full" })] : []),
                  ...(output ? [] : [ui.text("No output.", { size: 12, color: "text-weak" })]),
                ]),
              ]
            : [],
        ),
      ],
    )
  }

  function renderMessage(message: SessionMessage, index: number, view: PluginView) {
    const parts = messageParts(message)
    if (!parts.length) return null
    const role = messageRole(message).toLowerCase()
    const messageId = message.id ?? message.info?.id ?? `msg-${index}`
    const children: any[] = []

    if (role === "assistant") {
      children.push(
        ui.row({ w: "full", align: "center", gap: 6 }, [
          ui.text("Assistant", { size: 10, weight: "semibold", color: "text-weak" }),
        ]),
      )
    }

    parts.forEach((part, partIndex) => {
      const key = `${messageId}:${partIndex}`
      if (part.type === "reasoning") {
        const node = renderReasoning(part, key, view)
        if (node) children.push(node)
        return
      }
      if (part.type === "tool") {
        children.push(renderTool(part, key, view))
        return
      }
      if (part.type === "text" && part.text && part.text.trim()) {
        children.push(
          ui.col({ w: "full", gap: 4 }, [
            ui.markdown({ source: truncate(part.text.trim(), 16000), size: 13, w: "full" }),
          ]),
        )
      }
    })

    if (!children.length) return null
    return ui.col({ key: messageId, w: "full", gap: 8 }, children)
  }

  function renderMessages(sessionId: string, view: PluginView) {
    const messages = (messagesBySession.get(sessionId) ?? [])
      .slice()
      .sort((a, b) => messageTime(a) - messageTime(b))
      .slice(-60)
    const error = messageErrors.get(sessionId)
    if (error) {
      return ui.col({ w: "full", grow: 1, pad: 12, gap: 8 }, [
        ui.text(error, { size: 12, color: "status-danger" }),
        ui.button({
          text: "Retry",
          size: "small",
          variant: "primary",
          onPress: view.Handler(() => fetchMessages(sessionId)),
        }),
      ])
    }
    if (loadingMessages.has(sessionId) && messages.length === 0) {
      return ui.col({ w: "full", grow: 1, pad: 12 }, [
        ui.text("Loading subagent messages...", { size: 12, color: "text-weak" }),
      ])
    }
    if (messages.length === 0) {
      return ui.col({ w: "full", grow: 1, pad: 12 }, [
        ui.text(loadedMessages.has(sessionId) ? "No messages yet." : "Loading subagent messages...", {
          size: 12,
          color: "text-weak",
        }),
      ])
    }
    return ui.col(
      {
        w: "full",
        grow: 1,
        scrollY: true,
        stickBottom: true,
        gap: 14,
        px: 12,
        py: 10,
        fill: "bg-base",
      },
      messages
        .map((message, index) => renderMessage(message, index, view))
        .filter((node): node is NonNullable<typeof node> => Boolean(node)),
    )
  }

  function renderSubagentList(view: PluginView, props: { sessionId?: string }) {
    const ownerId = props?.sessionId ?? getActiveParentId()
    const children = getChildren(ownerId)
    return ui.col(
      {
        w: "full",
        h: "full",
        fill: "bg-base",
        gap: 0,
      },
      [
        ui.col(
          {
            w: "full",
            grow: 1,
            scrollY: true,
            px: 12,
            py: 10,
            gap: 6,
          },
          [
            ui.text(
              children.length === 1 ? "1 subagent session" : `${children.length} subagent sessions`,
              { size: 12, color: "text-weak" },
            ),
            ...(children.length === 0
              ? [ui.text("No subagent sessions for this session yet.", { size: 12, color: "text-weak" })]
              : children.map((child) =>
                  ui.button({
                    key: child.id,
                    text: `${isRunning(child) ? "[running] " : ""}${shortTitle(child)}`,
                    size: "small",
                    variant: "ghost",
                    w: "full",
                    onPress: view.Handler(() => openSubagentTab(child.id, ownerId ?? undefined)),
                  }),
                )),
          ],
        ),
      ],
    )
  }

  // Live updates
  for (const eventName of ["session.created", "session.updated", "session.deleted"]) {
    Server.OnEvent(eventName, { allServers: true }).Connect(() => {
      fetchSessions()
    })
  }
  for (const eventName of ["message.created", "message.updated", "message.part.updated"]) {
    Server.OnEvent(eventName, { allServers: true }).Connect((event) => {
      const sid = eventSessionId(event)
      if (sid && (knownOpenIds.has(sid) || storedSubagentIds().includes(sid))) fetchMessages(sid)
      else fetchSessions()
    })
  }

  // Initial load
  fetchSessions()

  // Setting to intercept built-in subagent clicks and open them in the sidebar panel instead
  ctx.AddSetting({
    id: "open-in-sidebar",
    title: "Open subagents in sidebar",
    description: "When enabled, clicking a subagent opens it as a native side-panel tab instead of replacing the current page.",
    render: (view) =>
      view.Memo("open-in-sidebar-setting", `${openInSidebarStore.Version()}:${openInSidebarStore.Get()}`, () =>
        ui.switch({
          checked: openInSidebarStore.Get(),
          onChange: view.Handler((ev) => {
            openInSidebarStore.Set(Boolean(ev.checked))
          }),
        }),
      ),
  })

  // Intercept navigation to child/subagent sessions using Sessions.RoutedChanged (contract 1.22)
  Sessions.RoutedChanged?.Connect?.((session: { id?: string; parentID?: string; parentId?: string } | undefined) => {
    const sid = session?.id
    if (!sid) return
    const cached = allSessions.find((s) => s.id === sid) ?? (Sessions.List?.() ?? []).find((s: { id?: string }) => s.id === sid)
    const parentId = session?.parentID ?? session?.parentId ?? cached?.parentID ?? (cached as { parentId?: string } | undefined)?.parentId
    if (!parentId) {
      lastParentId = sid
      return
    }
    if (!openInSidebarStore.Get() || redirecting) return

    redirecting = true
    try {
      const owner = parentId || lastParentId
      if (owner) {
        openSubagentTab(sid, owner)
        Tabs.Open({ sessionId: owner })
      } else {
        openSubagentTab(sid)
      }
    } finally {
      redirecting = false
    }
  })

  // Command to open the subagent list
  ctx.AddCommand({
    id: "open",
    title: "Subagents: Open subagent list",
    bind: "mod+shift+s",
    slash: { name: "subagents" },
    run: () => {
      openSubagentList()
    },
  })

  // Launcher in the side panel's + / New tab menu
  ctx.AddMenuItem({
    id: "open-list",
    menu: "session.panel",
    title: "Subagents",
    description: "Open the subagent session list",
    icon: "bullet-list",
    order: 25,
    run: (sessionId) => {
      openSubagentList(sessionId)
    },
  })

  // Refresh icon in the same row as the native side-panel tab strip, shown while a subagent tab is active
  ctx.AddSlot({
    id: "subagents-refresh",
    at: "session.panel.end",
    order: 50,
    render: (view, props) => {
      const sid = props?.sessionId
      if (!activeSubagentTab(sid)) return null
      const ver = `${sid ?? ""}:${changed.Version()}:${Server.IsLive()}`
      return view.Memo("subagents-refresh-slot", ver, () =>
        ui.iconButton({
          key: "subagents-refresh-button",
          icon: "refresh",
          label: "Refresh subagents",
          help: "Refresh subagents",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => refreshSubagents(sid)),
        }),
      )
    },
  })

  // Native instance panel: each subagent is its own side-panel tab
  ctx.AddPanel({
    id: "subagents",
    title: "Subagents",
    icon: "comment",
    list: (_sessionId, open) => {
      const tabs: Array<{ instance: string; title: string; icon?: string }> = []
      for (const id of open ?? []) {
        if (id === LIST_INSTANCE) {
          tabs.push({ instance: id, title: "Subagents", icon: "bullet-list" })
        } else {
          knownOpenIds.add(id)
          tabs.push({ instance: id, title: titleForSessionId(id), icon: "comment" })
        }
      }
      return tabs
    },
    render: (view, props) => {
      const instance = props?.instance ?? LIST_INSTANCE
      if (instance === LIST_INSTANCE) {
        return renderSubagentList(view, props)
      }
      const ver = `${instance}:${changed.Version()}:${Server.IsLive()}`
      return view.Memo("subagents-panel", ver, () => renderMessages(instance, view))
    },
    onFocus: (props) => {
      if (!props?.instance || props.instance === LIST_INSTANCE) {
        fetchSessions()
      } else {
        knownOpenIds.add(props.instance)
        fetchMessages(props.instance)
      }
      changed.Fire()
    },
    onClose: (props) => {
      if (props?.instance && props.instance !== LIST_INSTANCE) {
        knownOpenIds.delete(props.instance)
      }
      changed.Fire()
    },
  })
})
