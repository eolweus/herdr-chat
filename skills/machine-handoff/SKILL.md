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

1. **Target.** `--to <machine>` starts a new session in that machine's herdr-chat engine; it shows in the Herdr app's
   sidebar under this session, and opens as a chat pane when clicked. `--to <machine>/chat:<key>` sends into that
   live chat session (an earlier handoff is `chat:handoff:<id>`). Only use a specific session when the user named one
   or you are following up on a handoff.

2. **Where it runs.** `--project ~/path/to/repo` as it exists on the *target* machine; use `~/` paths, homes differ
   between machines. `handoff paths` lists where common repos live on each machine; the receiver maps those itself,
   and falls back to a clone with the same remote, so your local path works for any repo the target has. Add
   `--worktree <branch>` when the task should work on a branch in its own worktree, and `--base <ref>` when a new
   branch should start somewhere other than the project's HEAD. No project → a scratch dir; fine for tasks that
   don't touch a repo.

3. **Code in progress.** If the target needs commits that only exist here: commit, then add `--bundle` (needs
   `--worktree <branch>`; ships the branch as a git bundle). If `handoff` says the bundle failed, stop and ask the
   user to push the branch; never push yourself.

4. **Files.** `--attach <path>` (repeatable, up to 200 MB each) sends files with the handoff; the receiving agent is
   told where they landed. Replies can attach files the same way.

5. **Kind.** Pick how long the work lives and who it answers to:
   - `--kind once` (default): a self-contained task that replies once, `done` or `failed`.
   - `--kind orchestrated`: long-lived work this session steers. It reports to this chat whenever something changes
     (a part finished, a PR opened or updated, CI or review needing action) and with `blocked` when it needs a
     decision; each report arrives here as a message.
   - `--kind standalone`: long-lived work the user owns, such as building a feature. It asks the user rather than
     this session, and only notifies here of milestones.

   For long-lived kinds with `--worktree`, add `--may-push` when the chat should push that branch and open a draft
   PR itself. It never merges.

   `--backend claude|codex|agy` picks the agent on the receiving machine and `--model <id>` its model, when the user
   asks for them. `handoff agents` lists what each machine can run. A model the agent doesn't offer there runs on its
   default instead, with a note in the chat.

   If the user gave a space reference (`Herdr space "…" (machine · folder · sp…)`), add `--space <the sp… id>`: the
   handoff's chat opens as a tab in that space. The space must be on the receiving machine.

6. **The brief.** The receiving agent has none of this conversation. Write it standalone: the goal, what we already
   found or decided, relevant paths and commands, constraints, and what "done" looks like and what the reply should
   contain. The receiver is told how to reply; don't repeat that.

7. **Post:**

   ```bash
   handoff post --to <target> --title "<short title>" [--kind ...] [--may-push] [--project ...] [--worktree ...] [--bundle] [--attach ...] [--self-close] [--space sp…] - <<'EOF'
   <brief>
   EOF
   ```

   Add `--self-close` (one-off only) when the task is self-contained and you won't need to follow up: the new
   session closes after it replies `done`. Leave it off when you may want to ask follow-ups; see step 9.

8. **Wait for the reply** (one-off only; orchestrated reports arrive in this chat by themselves, and standalone ones
   as notifications): run `handoff wait <id>` in the background, then report the id in one line and end the turn.
   When the reply arrives the command exits and you are re-invoked with it; act on it then. Without a waiter the
   reply is prompted into this chat if it's still open, and otherwise comes as a Herdr notification. `handoff ls`
   shows open messages.

9. **Follow-ups and closing** (handoffs posted without `--self-close`): the reply's `from` is the receiving agent's
   session, so `handoff post --to <that machine/session> ...` continues in the same session. When you need nothing
   more from it, run `handoff close <handoff id>`. Only sessions a handoff launched get closed, never an existing
   agent you sent into. Unclosed one-off sessions get closed after 3 days if idle; long-lived ones stay until closed.
