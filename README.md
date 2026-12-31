# Session info for OpenCode Desktop

The active session's header shows token usage, context space, and cost
even when the side panel is closed. Open the panel to follow workers
without leaving the main conversation.

## Install

Use OpenCode Desktop 2.7.0 with the matching OpenCode service.
Session info requires Desktop plugin contract 1.23 or later to start.

Add the following entry to the `plugins` array in your global
`opencode.json` or `opencode.jsonc`:

```json
{
	"plugins": [
		"git+https://github.com/Xilis/opencode-plugin-session-info.git#main"
	]
}
```

Enable Session info when Desktop asks. The plugin needs the `server-write`
permission to archive sessions.

## Use

Click the header metrics or run `/session-info` to open the panel.
Select a worker to read its conversation. Choose **Open session** to switch
to that worker, or **Close** to return to the tree.

While the panel is hidden, Session info stops reading the worker's
transcript. Show the panel again in the same pane without leaving the
session to resume the preview. Closing the panel or leaving the session
clears the selection.

For large session trees, the panel warns you when some sessions,
assignments, or handoff counts may be missing.

Choose **Projects and worktrees** in the sidebar or command palette to
find a session by project and directory. The dialog shows progress as
it loads available sessions. Choose **Cancel** to stop loading.
Type to filter the list and press **Enter** to open a session.

Right-click a session in the sidebar and choose **Archive**. To archive the
open session, choose **Archive session** in the command palette. Archiving
affects every device connected to that session's server. Desktop's **Hide**
option stays local to this device.

If an archived session still appears in **Pinned**, choose **Unpin** on
each device where it remains pinned.

To show the panel when you enter a session on a wide screen, turn on
**Automatically open Session info** in **Settings > Preferences > Session info**.

## Upstream tracking

- [Issue #76334](https://github.com/anomalyco/opencode/issues/76334)
  requests one-click archiving in Desktop.
- [PR #76917](https://github.com/anomalyco/opencode/pull/76917)
  proposes a native Archive action that also unpins the session.
- [Issue #70959](https://github.com/anomalyco/opencode/issues/70959)
  proposes opt-in sync for pins, tabs, and sidebar groups across devices.

Before removing the plugin's Archive action, check that a released version
of Desktop can archive both local and remote sessions from the sidebar and
the command palette. Archive a pinned session to check whether Desktop
also removes the pin.
