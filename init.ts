import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type SessionSummary = {
  id: string
  title?: string
  parentID?: string
  status?: string
  outcome?: string
  time?: {
    created?: number
    updated?: number
    busy?: number
    idle?: number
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
const PANEL_ID = "subagents"
const TAB_PREFIX = "subagents-sidebar:"

// V2 session events that can change the session list, child titles, or running state.
const SESSION_LIST_EVENTS = new Set([
  "session.created",
  "session.deleted",
  "session.moved",
  "session.renamed",
  "session.metadata.updated",
  "session.archived",
  "session.unarchived",
  "session.forked",
  "session.inbox.delivered",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

// Session events that do not change message content.
const NON_MESSAGE_EVENTS = new Set([
  "session.created",
  "session.deleted",
  "session.moved",
  "session.renamed",
  "session.metadata.updated",
  "session.archived",
  "session.unarchived",
  "session.forked",
  "session.permissions",
  "session.viewed",
  "session.agent.selected",
  "session.model.selected",
  "session.usage.updated",
])

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Tabs = ctx.GetService("Tabs")
  const Store = ctx.GetService("Store")
  const Diff = ctx.GetService("Diff")
  const changed = ctx.CreateSignal()
  const scrolled = ctx.CreateSignal()

  const openInSidebarStore = Store.Value<boolean>("open-in-sidebar", true)
  openInSidebarStore.Changed.Connect(() => changed.Fire())

  let lastParentId: string | null = Sessions.Routed?.()?.id ?? null
  let redirecting = false

  let allSessions: SessionSummary[] = []
  let loadingSessions = false
  let pendingSessions = false
  let sessionsTimer: any = null
  const messageTimers = new Map<string, any>()
  const scrollStates = new Map<string, { y: number; maxY: number; fy: number; far: boolean }>()
  const scrollEpochs = new Map<string, number>()
  const diffCache = new Map<string, { sig: string; doc: any }>()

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
    const busy = s.time?.busy ?? 0
    const idle = s.time?.idle ?? 0
    if (busy > 0 && busy > idle) return true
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
    if (!Server.IsLive()) return
    if (loadingSessions) {
      pendingSessions = true
      return
    }
    loadingSessions = true
    const ownerId = getActiveParentId()
    task.spawn(async () => {
      try {
        const [res, childRes] = await Promise.all([
          Server.RequestAsync("GET", "/api/session?limit=500"),
          ownerId
            ? Server.RequestAsync("GET", `/api/session?parentID=${encodeURIComponent(ownerId)}&limit=200`)
            : Promise.resolve(null),
        ])
        const list = res?.ok ? extractArray<SessionSummary>(res.json) : null
        const children = childRes?.ok ? extractArray<SessionSummary>(childRes.json) : null
        if (list || children) {
          const merged = new Map<string, SessionSummary>()
          for (const s of list ?? []) if (s?.id) merged.set(s.id, s)
          for (const s of children ?? []) if (s?.id) merged.set(s.id, s)
          allSessions = [...merged.values()]
          changed.Fire()
        }
      } catch {
        // Keep the last known list; the next event or Refresh retries.
      } finally {
        loadingSessions = false
        if (pendingSessions) {
          pendingSessions = false
          fetchSessions()
        }
      }
    })
  }

  function scheduleSessionsRefresh() {
    if (!Server.IsLive() || sessionsTimer) return
    sessionsTimer = task.delay(0.12, () => {
      sessionsTimer = null
      fetchSessions()
    })
  }

  function isMonitoredSession(sessionId: string): boolean {
    return knownOpenIds.has(sessionId) || storedSubagentIds().includes(sessionId)
  }

  function scheduleMessagesRefresh(sessionId: string) {
    if (!Server.IsLive() || !isMonitoredSession(sessionId)) return
    if (messageTimers.has(sessionId)) return
    const timer = task.delay(0.15, () => {
      messageTimers.delete(sessionId)
      if (isMonitoredSession(sessionId)) fetchMessages(sessionId)
    })
    messageTimers.set(sessionId, timer)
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

  function storedSubagentKeys(sessionId?: string): string[] {
    const sid = sessionId ?? getActiveParentId() ?? undefined
    if (!sid || typeof Layout.StoredPanels !== "function") return []
    const keys = Layout.StoredPanels(sid) ?? []
    return keys.filter((key) => key.startsWith(TAB_PREFIX))
  }

  function storedSubagentIds(sessionId?: string): string[] {
    const ids: string[] = []
    for (const key of storedSubagentKeys(sessionId)) {
      const id = key.slice(TAB_PREFIX.length)
      if (id && id !== LIST_INSTANCE && id !== PANEL_ID) ids.push(id)
    }
    return ids
  }

  function activeSubagentTab(sessionId?: string): boolean {
    const sid = sessionId ?? getActiveParentId() ?? undefined
    if (!sid || typeof Layout.StoredPanels !== "function") return false
    for (const key of storedSubagentKeys(sid)) {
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

  function toggleToolExpanded(part: MessagePart, key: string) {
    if (!expandedKeys.has(key)) {
      // Create the custom diff in the event turn (before the render that mounts
      // ui.diffView), and nudge a redraw after the host has registered it.
      if (fileToolInfo(part)) {
        toolDiffDocument(part, key)
        task.delay(0.04, () => changed.Fire())
      }
    }
    toggleExpanded(key)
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

  function stripAnsi(text: string): string {
    if (text.indexOf("\x1b") === -1 && text.indexOf("\x9b") === -1) return text
    return text
      .replace(/\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x9b[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b[@-_]/g, "")
  }

  function cleanToolText(text: string): string {
    return stripAnsi(text).replace(/\r\n?/g, "\n")
  }

  function toolInputText(input: unknown, toolName?: string): string {
    if (typeof input === "string") return truncate(cleanToolText(input).trim(), 4000)
    if (!input || typeof input !== "object") return ""
    const obj = input as Record<string, unknown>
    const tool = (toolName ?? "").toLowerCase()
    const preferred: Record<string, string[]> = {
      shell: ["command"],
      bash: ["command"],
      powershell: ["command"],
      execute: ["code"],
      read: ["filePath", "path"],
      write: ["filePath", "path"],
      edit: ["filePath", "path"],
      multiedit: ["filePath", "path"],
      patch: ["patch", "patchText", "filePath", "path"],
      apply_patch: ["patch", "patchText", "filePath", "path"],
      grep: ["pattern", "query"],
      glob: ["pattern", "query"],
      websearch: ["query"],
      webfetch: ["url"],
      subagent: ["description", "prompt"],
      skill: ["id"],
    }
    const keys = preferred[tool] ?? ["command", "code", "filePath", "path", "pattern", "query", "url", "description", "prompt", "title"]
    for (const key of keys) {
      const value = obj[key]
      if (typeof value === "string" && value.trim()) return truncate(cleanToolText(value).trim(), 4000)
    }
    const parts: string[] = []
    for (const [key, value] of Object.entries(obj)) {
      if (value == null || typeof value === "object") continue
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        parts.push(`${key}=${oneLine(cleanToolText(String(value)))}`)
      }
      if (parts.length >= 4) break
    }
    return truncate(parts.join("\n"), 4000)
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
    const text = cleanToolText(chunks.join("\n\n"))
    if (!text.trim()) return ""
    return truncate(text, 4000)
  }

  function isFileTool(name: string): boolean {
    return ["write", "edit", "multiedit", "patch", "apply_patch"].includes(name.toLowerCase())
  }

  function lineCount(text: string): number {
    const clean = text.replace(/\n$/, "")
    return clean ? clean.split("\n").length : 0
  }

  function patchCounts(patch: string): { added: number; removed: number } {
    let added = 0
    let removed = 0
    for (const line of patch.replace(/\r\n?/g, "\n").split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue
      if (line.startsWith("+")) added++
      else if (line.startsWith("-")) removed++
    }
    return { added, removed }
  }

  function splitPath(path: string): { dir: string; name: string } {
    const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    if (i < 0) return { dir: "", name: path }
    return { dir: path.slice(0, i + 1), name: path.slice(i + 1) || path }
  }

  function fileToolInfo(part: MessagePart) {
    const name = (part.name ?? part.tool ?? "").toLowerCase()
    if (!isFileTool(name)) return null
    const state = part.state ?? {}
    const metadata = (state.metadata ?? {}) as Record<string, unknown>
    const rawFiles = Array.isArray(metadata.files) ? metadata.files : []
    const file = rawFiles.find((f) => f && typeof f === "object") as Record<string, unknown> | undefined
    const input = (state.input && typeof state.input === "object" ? state.input : {}) as Record<string, unknown>
    const path = String(file?.file ?? input.filePath ?? input.path ?? "")
    let patch = typeof file?.patch === "string" ? file.patch : ""
    if (!patch && typeof input.patch === "string") patch = input.patch
    if (!patch && typeof input.patchText === "string") patch = input.patchText
    const content = typeof input.content === "string" ? input.content : undefined
    const oldString = typeof input.oldString === "string" ? input.oldString : undefined
    const newString = typeof input.newString === "string" ? input.newString : undefined
    let added = 0
    let removed = 0
    if (patch) {
      const counts = patchCounts(patch)
      added = counts.added
      removed = counts.removed
    } else if (content != null) {
      added = lineCount(content)
    } else if (oldString != null || newString != null) {
      added = newString != null ? lineCount(newString) : 0
      removed = oldString != null ? lineCount(oldString) : 0
    }
    if (!path && !patch && content == null) return null
    return { path, patch, content, oldString, newString, added, removed }
  }

  function toolDiffDocument(part: MessagePart, key: string): any | null {
    const info = fileToolInfo(part)
    if (!info) return null
    const sig = info.patch
      ? info.patch
      : info.path && info.content != null
        ? `write:${info.path}:${info.content}`
        : info.path && (info.oldString != null || info.newString != null)
          ? `edit:${info.path}:${info.oldString ?? ""}:${info.newString ?? ""}`
          : ""
    if (!sig) return null
    const cached = diffCache.get(key)
    if (cached && cached.sig === sig) return cached.doc
    if (cached) {
      diffCache.delete(key)
      try {
        cached.doc?.Close?.()
      } catch {
        // ignore
      }
    }
    try {
      let doc: any = null
      if (info.patch) {
        doc = Diff.FromPatch(info.patch)
      } else if (info.path && info.content != null) {
        doc = Diff.FromFiles([{ path: info.path, before: "", after: info.content, status: "added" }])
      } else if (info.path && (info.oldString != null || info.newString != null)) {
        doc = Diff.FromFiles([
          { path: info.path, before: info.oldString ?? "", after: info.newString ?? "", status: "modified" },
        ])
      }
      if (!doc) return null
      diffCache.set(key, { sig, doc })
      if (diffCache.size > 48) {
        const oldest = diffCache.keys().next().value
        if (oldest) {
          const old = diffCache.get(oldest)
          diffCache.delete(oldest)
          try {
            old?.doc?.Close?.()
          } catch {
            // ignore
          }
        }
      }
      return doc
    } catch {
      return null
    }
  }

  function toolDiffHeight(info: { patch: string; content?: string; oldString?: string; newString?: string }): number {
    const text = info.patch || info.content || `${info.oldString ?? ""}\n${info.newString ?? ""}`
    const lines = text ? text.split("\n").length : 8
    return Math.min(420, Math.max(96, lines * 22))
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
          title: "Thought",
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

  function renderToolStatus(status: string): string {
    if (status === "completed" || status === "success") return ""
    if (status === "error" || status === "failed") return "Failed"
    if (status === "running" || status === "pending") return status === "running" ? "Running" : "Pending"
    return status
  }

  function renderPlainToolBody(part: MessagePart, name: string, state: any, status: string, key: string): any[] {
    const body: any[] = []
    const inputText = toolInputText(state.input, name)
    if (inputText && name.toLowerCase() !== "read") {
      body.push(
        ui.code({
          key: key + "-tool-input",
          content: inputText,
          wrap: true,
          w: "full",
        }),
      )
    }
    const output = toolOutput(part)
    if (output) {
      body.push(
        ui.code({
          key: key + "-tool-output",
          content: output,
          wrap: true,
          w: "full",
        }),
      )
    }
    if (!output) {
      body.push(ui.text(status === "running" ? "Running..." : "No output.", { size: 12, color: "text-weak" }))
    }
    return body
  }

  function renderFileTool(
    part: MessagePart,
    key: string,
    view: PluginView,
    name: string,
    state: any,
    status: string,
    info: { path: string; patch: string; content?: string; oldString?: string; newString?: string; added: number; removed: number },
    open: boolean,
  ) {
    const split = splitPath(info.path || "file")
    const dirLabel = split.dir.length > 46 ? "..." + split.dir.slice(-43) : split.dir
    const statusLabel = status === "error" || status === "failed" ? "Failed" : renderToolStatus(status)
    const body: any[] = []
    if (open) {
      const diffDoc = status !== "error" ? toolDiffDocument(part, key) : null
      if (diffDoc) {
        body.push(
          ui.col({ key: key + "-tool-diff-wrap", w: "full", h: toolDiffHeight(info), gap: 0 }, [
            ui.diffView({
              key: key + "-tool-diff",
              diff: diffDoc,
              mode: "unified",
              w: "full",
              h: "full",
            }),
          ]),
        )
      } else {
        body.push(...renderPlainToolBody(part, name, state, status, key))
      }
    }
    const header: any[] = [
      ui.icon(`file:${split.name || "file"}`, { size: 16, color: "icon-weak" }),
      ui.row({ grow: 1, minW: 0, gap: 0, align: "center" }, [
        ...(dirLabel
          ? [ui.text(dirLabel, { size: 12, color: "text-weak", noWrap: true, truncate: true, shrink: true, minW: 0 })]
          : []),
        ui.text(split.name || "file", { size: 12, color: "text-strong", weight: "medium", noWrap: true, shrink: false }),
      ]),
    ]
    if (statusLabel) {
      header.push(
        ui.text(statusLabel, {
          size: 10,
          weight: "semibold",
          color: status === "error" || status === "failed" ? "status-danger" : "text-weak",
          noWrap: true,
        }),
      )
    }
    if (info.added > 0) {
      header.push(ui.text(`+${info.added}`, { size: 11, weight: "medium", color: "status-success", tabular: true, noWrap: true }))
    }
    if (info.removed > 0) {
      header.push(ui.text(`-${info.removed}`, { size: 11, weight: "medium", color: "status-danger", tabular: true, noWrap: true }))
    }
    header.push(ui.icon(open ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }))
    return ui.col(
      {
        key: key + "-tool",
        w: "full",
        gap: 0,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
        clip: true,
      },
      [
        ui.row(
          {
            key: key + "-file-header",
            w: "full",
            minH: 32,
            px: 8,
            py: 4,
            gap: 8,
            align: "center",
            role: "button",
            focusable: true,
            label: `${split.name || "file"} +${info.added} -${info.removed}`,
            hover: "surface-hover",
            hoverTransition: "instant",
            onPress: view.Handler(() => toggleToolExpanded(part, key)),
          },
          header,
        ),
        ...(open && body.length
          ? [ui.col({ key: key + "-file-body", w: "full", px: 8, pb: 8, pt: 2, gap: 6 }, body)]
          : []),
      ],
    )
  }

  function renderTool(part: MessagePart, key: string, view: PluginView) {
    const name = part.name ?? part.tool ?? "tool"
    const state = part.state ?? {}
    const status = toolStatus(part)
    const open = expandedKeys.has(key)
    const info = fileToolInfo(part)
    if (info) return renderFileTool(part, key, view, name, state, status, info, open)
    const title = prettyToolName(name)
    const inputText = toolInputText(state.input, name)
    const summary = truncate(oneLine(inputText), 220)
    const statusLabel = renderToolStatus(status)
    const body = open ? renderPlainToolBody(part, name, state, status, key) : []
    const header: any[] = [
      ui.text(title, { size: 12, color: "text-weak", weight: "medium", noWrap: true, shrink: false }),
    ]
    if (summary) {
      header.push(
        ui.text(summary, { size: 12, color: "text-strong", noWrap: true, truncate: true, shrink: true, minW: 0, grow: 1 }),
      )
    } else {
      header.push(ui.spacer())
    }
    if (statusLabel) {
      header.push(
        ui.text(statusLabel, {
          size: 10,
          weight: "semibold",
          color: status === "error" || status === "failed" ? "status-danger" : "text-weak",
          noWrap: true,
          shrink: false,
        }),
      )
    }
    header.push(ui.icon(open ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }))
    return ui.col(
      { key: key + "-tool", w: "full", gap: 0 },
      [
        ui.row(
          {
            key: key + "-tool-header",
            w: "full",
            minH: 30,
            px: 8,
            py: 4,
            gap: 8,
            align: "center",
            radius: 6,
            role: "button",
            focusable: true,
            label: `${title}${summary ? ": " + summary : ""}`,
            hover: "surface-hover",
            hoverTransition: "instant",
            onPress: view.Handler(() => toggleToolExpanded(part, key)),
          },
          header,
        ),
        ...(open && body.length
          ? [ui.col({ key: key + "-tool-body", w: "full", px: 8, pb: 8, pt: 2, gap: 6 }, body)]
          : []),
      ],
    )
  }

  function renderMessage(message: SessionMessage, index: number, view: PluginView) {
    const parts = messageParts(message)
    if (!parts.length) return null
    const messageId = message.id ?? message.info?.id ?? `msg-${index}`
    const children: any[] = []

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

  function handleMessageScroll(sessionId: string, event: any) {
    const y = typeof event?.y === "number" && Number.isFinite(event.y) ? event.y : 0
    const maxY = typeof event?.maxY === "number" && Number.isFinite(event.maxY) ? event.maxY : 0
    const fy =
      typeof event?.fy === "number" && Number.isFinite(event.fy)
        ? Math.max(0, Math.min(1, event.fy))
        : maxY > 0
          ? Math.max(0, Math.min(1, y / maxY))
          : 1
    const far = maxY > 32 && maxY - y > 32
    const prev = scrollStates.get(sessionId)
    if (prev && prev.y === y && prev.maxY === maxY && prev.fy === fy && prev.far === far) return
    scrollStates.set(sessionId, { y, maxY, fy, far })
    scrolled.Fire()
  }

  function jumpToLatest(sessionId: string) {
    const prev = scrollStates.get(sessionId)
    if (prev) scrollStates.set(sessionId, { ...prev, y: prev.maxY, fy: 1, far: false })
    scrollEpochs.set(sessionId, (scrollEpochs.get(sessionId) ?? 0) + 1)
    changed.Fire()
  }

  function renderScrollbar(sessionId: string, viewportHeight: number) {
    const state = scrollStates.get(sessionId)
    const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0
    if (!state || state.maxY <= 1 || height <= 48) return null
    const inset = 6
    const trackH = Math.max(0, height - inset * 2)
    const contentH = state.maxY + height
    const thumbH = Math.min(trackH, Math.max(24, (height * height) / contentH))
    const fy = Math.max(0, Math.min(1, state.fy))
    const top = inset + fy * Math.max(0, trackH - thumbH)
    return ui.box({
      key: `messages-scrollbar-thumb-${sessionId}`,
      pin: { top, right: 4 },
      w: 5,
      h: thumbH,
      radius: 3,
      fill: "border-strong",
      opacity: 0.7,
    })
  }

  function renderJumpToLatest(sessionId: string, view: PluginView) {
    const state = scrollStates.get(sessionId)
    if (!state?.far) return null
    return ui.col(
      {
        key: `messages-jump-${sessionId}`,
        pin: { right: 16, bottom: 16 },
        w: 30,
        h: 30,
        center: true,
        fill: "bg-base",
        radius: 999,
        border: "border-weak",
        borderWidth: 1,
        shadow: "raised",
      },
      [
        ui.iconButton({
          key: "messages-jump-button",
          icon: "chevron-down",
          label: "Jump to latest message",
          help: "Jump to latest message",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => jumpToLatest(sessionId)),
        }),
      ],
    )
  }

  function renderMessages(sessionId: string, view: PluginView, props: any) {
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
    const nodes = messages
      .map((message, index) => renderMessage(message, index, view))
      .filter((node): node is NonNullable<typeof node> => Boolean(node))
    const epoch = scrollEpochs.get(sessionId) ?? 0
    const live = Server.IsLive()
    const far = scrollStates.get(sessionId)?.far ? 1 : 0
    const height = typeof props?.height === "number" ? props.height : 0
    const scrollVer = `${sessionId}:${changed.Version()}:${live}:${epoch}`
    const scrollBarVer = `${sessionId}:${changed.Version()}:${scrolled.Version()}:${live}:${epoch}`
    const jumpVer = `${sessionId}:${far}:${changed.Version()}:${live}:${epoch}`
    const children: any[] = [
      view.Memo(`messages-scroll-${sessionId}`, scrollVer, () =>
        ui.col({ w: "full", grow: 1, minH: 0, gap: 0 }, [
          ui.col(
            {
              key: `messages-viewport-${sessionId}-${epoch}`,
              w: "full",
              grow: 1,
              minH: 0,
              scrollY: true,
              stickBottom: true,
              onScroll: view.Handler((event: any) => handleMessageScroll(sessionId, event)),
              gap: 14,
              px: 12,
              py: 10,
            },
            nodes,
          ),
        ]),
      ),
    ]
    const scrollbar = view.Memo(`messages-scrollbar-${sessionId}`, scrollBarVer, () => renderScrollbar(sessionId, height))
    if (scrollbar) children.push(scrollbar)
    const jump = view.Memo(`messages-jump-${sessionId}`, jumpVer, () => renderJumpToLatest(sessionId, view))
    if (jump) children.push(jump)
    return ui.col(
      { key: `messages-root-${sessionId}`, w: "full", h: "full", grow: 1, minH: 0, gap: 0, fill: "bg-base" },
      children,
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

  // Live updates: V2 publishes session.* events (session.text.delta, session.tool.*,
  // session.execution.*, session.renamed, ...), not the old message.* event names.
  Server.OnEvent("session.", { allServers: true }).Connect((event) => {
    const type = typeof event?.type === "string" ? event.type : ""
    if (!type) return
    if (SESSION_LIST_EVENTS.has(type)) scheduleSessionsRefresh()
    if (NON_MESSAGE_EVENTS.has(type)) return
    const sid = eventSessionId(event)
    if (sid) scheduleMessagesRefresh(sid)
  })

  Server.Connected?.Connect?.(() => {
    scheduleSessionsRefresh()
    const ids = new Set<string>([...knownOpenIds, ...storedSubagentIds()])
    for (const id of ids) scheduleMessagesRefresh(id)
  })

  ctx.Disposing?.Connect?.(() => {
    sessionsTimer?.cancel?.()
    sessionsTimer = null
    for (const timer of messageTimers.values()) timer?.cancel?.()
    messageTimers.clear()
  })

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
      const active = activeSubagentTab(sid)
      if (!active) return null
      const ver = `${sid ?? ""}:${active}:${changed.Version()}:${Server.IsLive()}`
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
      return renderMessages(instance, view, props)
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
