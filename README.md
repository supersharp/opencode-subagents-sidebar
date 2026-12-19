# opencode-subagents-sidebar

An OpenCode Desktop plugin that opens subagent sessions as native side-panel tabs, with a full conversation view and no changes to OpenCode core.

![Subagents opened in the OpenCode Desktop side panel](screenshot.jpg)

## What it does

- Turns the right sidebar into a tabbed subagent workspace using OpenCode's native panel tabs.
- Clicking a subagent in the conversation opens its session in the right sidebar instead of replacing the main view.
- Adds **Subagents** to the side panel's `+` / New tab menu, opening a list of every subagent session for the current session.
- Renders each subagent's conversation with the same formatting as the main conversation:
  - assistant replies as Markdown, without an extra "Assistant" heading
  - collapsible **Thought** blocks for reasoning
  - **Shell / command** rows show the command summary inline; click anywhere on the row to expand the full command and output in wrapped monospace code blocks
  - ANSI escape codes are stripped and line endings normalized for shell output
  - **Edit / Write / Patch** tools render as file cards with a file-type icon, muted directory path, bright filename, green `+added` / red `-removed` counts, and an expandable native unified diff
  - other tools (`Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, etc.) show a clickable summary row with expandable input and output code
  - failed and running tool calls show their status; successful calls stay uncluttered
- Streams live updates as subagent activity arrives:
  - refreshes open subagent messages on V2 `session.*` events with short coalescing so streaming doesn't flood requests
  - refreshes the subagent list, child titles, and running status as sessions are created, renamed, or finish
- Shows a visible scrollbar thumb when the conversation overflows, and a floating **jump to latest** chevron when scrolled up.
- Adds a refresh icon to the side-panel tab strip while a subagent tab is active.
- Remembers preferences with the plugin store.

## Requirements

- OpenCode Desktop V2 with GUI plugin contract `1.22` or newer.
- Windows, macOS, or Linux (Desktop).

## Install

Clone the plugin into your OpenCode plugins folder:

```sh
git clone https://github.com/supersharp/opencode-subagents-sidebar.git ~/.config/opencode/plugins/subagents-sidebar
```

On Windows (PowerShell):

```powershell
git clone https://github.com/supersharp/opencode-subagents-sidebar.git "$env:USERPROFILE\.config\opencode\plugins\subagents-sidebar"
```

Then in OpenCode Desktop:

1. Open **Settings > Extensions > Plugins**.
2. Enable/approve **Subagents Sidebar** if prompted.
3. Click **Reload** after pulling changes.

## Use

- **Click a subagent in the conversation** to open it as a tab in the right sidebar. The main view stays on the parent session.
- **`+` > Subagents** opens the subagent list tab. Pick a subagent to open or focus its tab.
- **`/subagents`** (or `Ctrl+Shift+S` / `Cmd+Shift+S`) opens the subagent list.
- **Click anywhere on a tool row** to expand or collapse it. File rows show the diff; shell rows show the command and output; other tools show their input and output.
- **Scroll up** to reveal the jump-to-latest chevron in the bottom-right corner of the conversation.
- **Refresh icon** in the side-panel tab strip refreshes sessions and open subagent tabs.
- **Settings > Extensions > Plugins > Open subagents in sidebar** toggles the click interception behavior. When disabled, clicking a subagent uses OpenCode's normal navigation.

Each subagent tab is a native instance tab (`<plugin>:<session-id>`), so tabs can be rearranged, closed, and restored with the rest of the side panel.

## How it works

- `plugin.toml` declares a window-half GUI plugin targeting contract `1.22`.
- `init.ts`:
  - subscribes to `Sessions.RoutedChanged` to intercept subagent navigation
  - registers an instance panel (`list` + `render`) so each subagent is its own native side-panel tab
  - registers a `session.panel` menu item for the `+` / New tab launcher
  - registers a `session.panel.end` slot for the refresh icon
  - reads sessions with `/api/session` and `/api/session?parentID=...`, and messages with `/api/session/:id/message`
  - subscribes to V2 `session.*` server events for live updates
  - creates file-tool diffs with `Diff.FromPatch` / `Diff.FromFiles` and renders them with `ui.diffView`
  - renders command and tool output with `ui.code`, and tracks scroll state for the custom scrollbar and jump-to-latest button

It uses only documented OpenCode plugin APIs (`@opencode/plugin`, `@opencode/ui`, contract `1.22`) and adds no server-side code.

## Files

| File | Purpose |
| --- | --- |
| `plugin.toml` | Plugin manifest |
| `init.ts` | Window-half plugin implementation |
| `screenshot.jpg` | Screenshot used above |
| `LICENSE` | MIT license |

## License

MIT
