# Session info for OpenCode Desktop

Check token usage, context space, and cost in the session header. Open the
side panel to follow workers without leaving the main conversation.

## Install

Use OpenCode Desktop 2.6.7 or later with a matching OpenCode service.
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

Choose **Projects and worktrees** in the sidebar or command palette to
find a session by project and directory. Type to filter the list and press
**Enter** to open a session.

Right-click a session in the sidebar and choose **Archive**. To archive the
open session, choose **Archive session** in the command palette. Archiving
affects every device connected to that session's server. Desktop's **Hide**
option stays local to this device.

To show the panel whenever you enter a session, turn on **Automatically
open Session info** in **Settings > Preferences > Session info**.
