# opencode-subagents-sidebar

An OpenCode Desktop plugin that opens subagent sessions as native side-panel tabs, with a full conversation view and no changes to OpenCode core.

![Subagents opened in the OpenCode Desktop side panel](screenshot.jpg)

## What it does

- Turns the right sidebar into a tabbed subagent workspace using OpenCode's native panel tabs.
- Clicking a subagent in the conversation opens its session in the right sidebar instead of replacing the main view.
- Adds **Subagents** to the side panel's `+` / New tab menu, opening a list of every subagent session for the current session.
- Renders each subagent's conversation natively:
  - assistant replies as Markdown
  - collapsible **Thinking** blocks for reasoning
  - tool cards with tool name, target/command summary, status, and expandable output
  - live updates as messages and tool calls stream in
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
- **Refresh icon** in the side-panel tab strip refreshes sessions and open subagent tabs.
- **Settings > Plugins > Open subagents in sidebar** toggles the click interception behavior. When disabled, clicking a subagent uses OpenCode's normal navigation.

Each subagent tab is a native instance tab (`<plugin>:<session-id>`), so tabs can be rearranged, closed, and restored with the rest of the side panel.

## How it works

- `plugin.toml` declares a window-half GUI plugin targeting contract `1.22`.
- `init.ts`:
  - subscribes to `Sessions.RoutedChanged` to intercept subagent navigation
  - registers an instance panel (`list` + `render`) so each subagent is its own native side-panel tab
  - registers a `session.panel` menu item for the `+` / New tab launcher
  - registers a `session.panel.end` slot for the refresh icon
  - reads sessions with `/api/session` and messages with `/api/session/:id/message`
  - subscribes to `session.*` and `message.*` server events for live updates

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
