---
name: herdr-browser
description: Open and drive a real browser in the Herdr app, beside the conversation or headless. Use instead of `terminal-browser open` whenever HC_TERMINAL_ID or HERDR_CHAT_KEY is set (Herdr terminals and Herdr chat panes), e.g. to show the user a page, preview local HTML or a dev server, or browse and test a site.
---

`herdr-browser` runs terminal-browser in its own Herdr terminal, which is either shown as a pane or hidden (headless). Plain `terminal-browser open` doesn't work from a Herdr chat pane, so use this.

```
herdr-browser open <url|file.html>              # pane beside you; prints "<terminal> <key>"
herdr-browser open <url> --headless             # no pane; same browser, can be shown later
herdr-browser open <url> --down | --tab | --pane <pane>
herdr-browser ls                                # terminal, key, shown/headless, url
herdr-browser show [t] | hide [t] | peek [t] | close [t]
herdr-browser action [t] -- <agent-browser command>
herdr-browser action [t] done                   # clear the "agent is acting" indicator when finished
```

`[t]` is the terminal (`t35`), its name or the browser key; without it, the newest browser.

- Pick headless for your own browsing, scraping or checks the user doesn't need to watch, and show it when there's something to look at. Pick a pane when the user should see the page.
- `action` takes the agent-browser commands described in the `terminal-browser` skill: `snapshot`, `click @e3`, `fill @e3 "text"`, `open <url>` (opens a new tab), `eval "js"`, `get title`, `screenshot <file>`. Read screenshots with the Read tool.
- Run `action [t] done` after your last action.
- Close browsers you opened for yourself; leave ones the user is using.
- Runs on the computer with the Herdr app. For a site served on another machine, pass terminal-browser's own flag: `herdr-browser open --ssh <machine> localhost:3000`.

## From another machine

`herdr-browser` and terminal-browser only run on the computer with the Herdr app; don't install terminal-browser elsewhere, since rendering there sends every frame over SSH. From a chat on another machine, make the page a URL on that machine's localhost (a dev server already is one; for a file, serve its folder on loopback only, `python3 -m http.server <port> --bind 127.0.0.1 --directory <dir>`, never a LAN or VPN address) and put the link in your reply. Clicking it in the chat opens it on the computer with the Herdr app, reached through that machine. Stop the server when the user is done with the page.
