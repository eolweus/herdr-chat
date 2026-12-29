---
name: machine-handoff
description: Hand a task from this session to an agent on another machine with herdr-chat's handoff tool. Use when the user asks to hand off, delegate or send work to another machine, or to continue a handoff.
argument-hint: <machine>[/<agent-or-workspace>] <what to hand off>
---

Hand a task from this session to an agent on another machine with `handoff` from herdr-chat (if it isn't on PATH,
it's `~/.config/herdr-chat/bin/handoff`). Messages are signed by each machine's engine and travel through the hub.
Handoffs to the machine running the Herdr app wait for the user's approval there; elsewhere a screening model may hold
one for approval. A chat started by a handoff can only post handoffs two deep before they wait for approval.

Arguments: $ARGUMENTS — the target machine (a name from `handoff paths` or the Herdr app), optionally
`machine/<agent-or-workspace>`, plus what to hand off. If the task is unclear, infer it from what we just discussed
and confirm it in one line.

## Steps

1. **Target and name.** `--to <machine>` starts a new session in that machine's herdr-chat engine; it shows in the
   Herdr app's sidebar under this session, and opens as a chat pane when clicked. Every handoff this chat posts joins
   this chat's board as a worker: give it a short `--name` (`parser`, `verifier`), or it is named from `--title`.
   `--to <machine>/chat:<key>` sends into a live chat that isn't on your board; only use it when the user named one.

2. **Where it runs.** `--project ~/path/to/repo` as it exists on the *target* machine; use `~/` paths, homes differ
   between machines. `handoff paths` lists where repos live on each machine, as each machine shares them. The post
   carries the repo's owner/repo and first commit, and the receiver finds its own clone by those, so your local path
   works for any repo the target has. Not in a checkout of the repo? Pass `--repo owner/repo` (or its URL) instead.
   Add `--worktree <branch>` when the task should work on a branch in its own worktree, and `--base <ref>` when a new
   branch should start somewhere other than the project's HEAD. No project or repo → the target's start folder
   (`handoff paths --start`, `~/projects` by default); fine for tasks that don't touch a repo.

   **Receiving one that names a repo this machine has no checkout of:** find it (`handoff paths --scan`), or clone
   it beside the owner's other checkouts, then run `handoff relocate <path>` and stop. It records the path, which
   the other machines then see, and starts the handoff over in a new chat in that folder.

3. **Code in progress.** If the target needs commits that only exist here: commit, then add `--bundle` (needs
   `--worktree <branch>`; ships the branch as a git bundle). If `handoff` says the bundle failed, stop and ask the
   user to push the branch; never push yourself.

4. **Files.** `--attach <path>` (repeatable, up to 200 MB each) sends files with the handoff; the receiving agent is
   told where they landed. Replies can attach files the same way.

5. **Kind.** Pick how long the work lives and who it answers to:
   - `--kind once` (default): a self-contained task that replies once, `done` or `failed`.
   - `--kind review`: a one-off code review; it behaves like `once` and shows as a review in the app.
   - `--kind orchestrated`: long-lived work this session steers. It reports to this chat whenever something changes
     (a part finished, a PR opened or updated, CI or review needing action) and with `blocked` when it needs a
     decision; each report arrives here as a message.
   - `--kind standalone`: long-lived work the user owns, such as building a feature. It works alone:
     it has no coordinator and no board, asks the user in its own chat, and never reports to this session. Don't
     write "report back", "ask me" or "the coordinator" in its brief.

   For long-lived kinds with `--worktree`, add `--may-push` when the chat should push that branch and open a draft
   PR itself. It never merges.

   `--backend claude|codex|agy` picks the agent on the receiving machine and `--model <id>` its model, when the user
   asks for them. `handoff agents` lists what each machine can run. A model the agent doesn't offer there runs on its
   default instead, with a note in the chat.

   If the user gave a space reference (`Herdr space "…" (machine · folder), machine/space:sp…`), add
   `--space <the sp… id>`: the handoff's chat opens as a tab in that space. The space must be on the receiving machine.

6. **The brief.** The receiving agent has none of this conversation. Write it standalone: the goal, what we already
   found or decided, relevant paths and commands, constraints, and what "done" looks like and what the reply should
   contain. The receiver is told how to reply; don't repeat that. For `standalone`, "done" is a state of the
   work, not a report to you.

7. **Post:**

   ```bash
   handoff post --to <target> --name <name> --title "<short title>" [--kind ...] [--may-push] [--project ...] [--worktree ...] [--bundle] [--attach ...] [--self-close] [--space sp…] - <<'EOF'
   <brief>
   EOF
   ```

   Add `--self-close` (one-off only) when the task is self-contained and you won't need to follow up: the new
   session closes after it replies `done`. Leave it off when you may want to ask follow-ups; see step 9.

8. **The board** (every kind but `standalone`). You are `@coordinator` on this chat's board; workers post to it, and a post that names you
   arrives here as a message starting "Board #N". Don't wait or poll: report the handoff in one line and end the turn.
   - `handoff post "@parser <message>"` (no `--to`) posts to the board. It wakes only the members named at its
     start, so name whoever must act next, `@all` for every worker, and nobody for a note. Workers can mention each
     other directly; you don't have to relay.
   - Cite earlier posts as `#12` instead of repeating them; `@parser #12 …` answers #12 and threads under it. `handoff board` shows the members and recent posts,
     `--since N` what's new, `--seq N` one post in full.
   - Workers end with `[done]` or `[failed]`, and start a post with `[blocked]` when they need a decision. A
     `[stall]` post from `@board` means everyone has gone quiet with something unanswered: read the board and act.
   - When the whole job is finished, post `[done] <summary>` without naming anyone.

9. **Messages.** To tell another chat something without handing it work, `handoff send <machine/chat:key> "<text>"`
   puts it straight into that chat; a copied reference works as the address. It needs no board and no reply, and
   the chat answers the same way if it wants to.

10. **Closing.** When you need nothing more from a worker, run `handoff close @name`, or `handoff close --all` for
   every worker. Only sessions a handoff launched get closed, never an existing agent you sent into. Unclosed one-off
   sessions get closed after 3 days if idle; long-lived ones stay until closed. `handoff ls` shows open handoffs.
   `handoff chats` lists the chats running on every machine: status, folder, handoff and board name (`--all` adds idle
   ones with no pane, `--here` only this machine).
