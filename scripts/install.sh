#!/usr/bin/env zsh
# Install or update herdr-chat on this machine. Safe to run again.
#   scripts/install.sh [--name <machine>] [--hosts <addr,...>] [--bin <dir>] [--mods <dir> | --no-mods]
#   --name   what this machine is called to the others (saved in ~/.config/herdr-chat/machine). Only the machine
#            running the Herdr app needs one; remote machines take their Herdr remote name.
#   --hosts  addresses the engine listens on (default 127.0.0.1); add a VPN address for other machines to reach it.
#   --bin    where the CLI tools are linked (default ~/.local/bin)
#   --mods   where herdr-mods is, or is cloned to (default: the checkout the app already uses, else next to this repo)
#   --no-mods  don't install herdr-mods (the launcher, the sidebar that lists handoffs, the Machines page)
# Extra environment for the engine, such as NODE_EXTRA_CA_CERTS, goes in ~/.config/herdr-chat/env as KEY=value lines
# (or a systemd drop-in on Linux; the unit is rewritten on every run, drop-ins are kept).
set -euo pipefail

root=${0:A:h:h}
engine=$root/engine
cfg=~/.config/herdr-chat
name=
hosts=${HERDR_CHAT_HOSTS:-127.0.0.1}
bin=${HERDR_CHAT_BIN:-$HOME/.local/bin}
herdr_mods=
with_mods=1
while (( $# )); do
  case $1 in
    --name) name=$2; shift 2 ;;
    --hosts) hosts=$2; shift 2 ;;
    --bin) bin=${2:a}; shift 2 ;;
    --mods) herdr_mods=${2:a}; shift 2 ;;
    --no-mods) with_mods=; shift ;;
    -h|--help) sed -n '2,11p' $0 | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
done

mac=$([[ $(uname) == Darwin ]] && echo 1 || echo)
# Without a systemd user session (a container, WSL without systemd) the engine and listener are started by hand.
systemd=$([[ -z $mac ]] && systemctl --user show-environment >/dev/null 2>&1 && echo 1 || echo)
mkdir -p $cfg/bin $bin

# What's here. Bun runs the engine; each agent CLI is optional, but chats need at least one.
command -v bun >/dev/null || { echo "needs Bun: https://bun.sh (curl -fsSL https://bun.sh/install | bash)" >&2; exit 1; }
command -v uv >/dev/null || { echo "needs uv, which runs handoff: https://docs.astral.sh/uv (curl -LsSf https://astral.sh/uv/install.sh | sh)" >&2; exit 1; }
command -v python3 >/dev/null || { echo "needs python3 for herdr-ref, herdr-members and herdr-hub" >&2; exit 1; }
agents=()
command -v claude >/dev/null && agents+=claude || echo "agents: no claude (Claude Code: https://claude.com/claude-code)"
command -v codex >/dev/null && agents+=codex || echo "agents: no codex (optional, ChatGPT through Codex)"
command -v agy >/dev/null && agents+=agy || echo "agents: no agy (optional, Gemini through Antigravity)"
(( ${#agents} )) || echo "agents: none found; install Claude Code at least, then run this again" >&2
(( ${#agents} )) && echo "agents: ${(j:, :)agents}"

if [[ -n $name ]]; then
  [[ $name =~ '^[A-Za-z0-9_.-]{1,64}$' ]] || { echo "--name: letters, digits, . _ - only" >&2; exit 2; }
  print -r -- $name > $cfg/machine
fi
if [[ -s $cfg/machine ]]; then
  echo "name: $(<$cfg/machine)"
elif [[ -n $mac && -d ~/.config/herdr-app ]]; then
  echo "name: none set; the app calls this computer $(hostname -s | tr A-Z a-z). Change it with --name <machine>"
fi

cd $engine
bun install >/dev/null

# Hardware machine keys: the Secure Enclave helper on a Mac (built next to its source), the TPM one on Linux.
if [[ -n $mac ]]; then
  se=$root/helpers/herdr-se/herdr-se
  if command -v swiftc >/dev/null && [[ ! -x $se || $root/helpers/herdr-se/main.swift -nt $se ]]; then
    swiftc -O -o $se.new $root/helpers/herdr-se/main.swift && mv $se.new $se && echo "keys: built $se"
  fi
fi

# bootout returns before the job is gone, and bootstrapping it again too soon fails with "Input/output error".
relaunch() {
  launchctl bootout gui/$(id -u)/$1 2>/dev/null || true
  for _ in {1..50}; do launchctl print gui/$(id -u)/$1 >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap gui/$(id -u) $2
}

zsh=$(command -v zsh)
run="export PATH='$cfg/bin:$bin:$HOME/.local/bin':\$PATH; [ -f '$cfg/env' ] && set -a && . '$cfg/env' && set +a; cd '$engine' && HERDR_CHAT_HOSTS='$hosts' exec '$(command -v bun)' run index.ts"

if [[ -n $mac ]]; then
  plist=~/Library/LaunchAgents/com.herdr-chat.engine.plist
  mkdir -p ~/Library/LaunchAgents ~/Library/Logs
  cat > $plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.herdr-chat.engine</string>
  <key>ProgramArguments</key>
  <array><string>$zsh</string><string>-lc</string><string>${run//&/&amp;}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/herdr-chat.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/herdr-chat.log</string>
</dict>
</plist>
EOF
  relaunch com.herdr-chat.engine $plist
  echo "engine: launchd com.herdr-chat.engine, log ~/Library/Logs/herdr-chat.log"
elif [[ -n $systemd ]]; then
  unit=~/.config/systemd/user/herdr-chat.service
  mkdir -p ${unit:h}
  # systemd expands variables in ExecStart itself, so the shell's PATH variable is written with a doubled dollar.
  cat > $unit <<EOF
[Unit]
Description=herdr-chat engine

[Service]
ExecStart=$zsh -lc "${run//\$PATH/\$\$PATH}"
Restart=always
RestartSec=2
# Chats' agent and MCP processes run in here too; the engine starts fresh ones, so don't wait on them.
KillMode=mixed
TimeoutStopSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable herdr-chat.service >/dev/null 2>&1
  systemctl --user restart herdr-chat.service
  echo "engine: systemd herdr-chat.service, log: journalctl --user -u herdr-chat"
fi

# The handoff listener starts handoffs that arrive for this machine.
listen="export PATH='$cfg/bin:$bin:$HOME/.local/bin':\$PATH; [ -f '$cfg/env' ] && set -a && . '$cfg/env' && set +a; exec '$root/bin/handoff' listen"
if [[ -n $mac ]]; then
  plist=~/Library/LaunchAgents/com.herdr-chat.handoffs.plist
  cat > $plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.herdr-chat.handoffs</string>
  <key>ProgramArguments</key>
  <array><string>$zsh</string><string>-lc</string><string>${listen//&/&amp;}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/herdr-chat-handoffs.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/herdr-chat-handoffs.log</string>
</dict>
</plist>
EOF
  relaunch com.herdr-chat.handoffs $plist
  echo "handoffs: launchd com.herdr-chat.handoffs, log ~/Library/Logs/herdr-chat-handoffs.log"
elif [[ -n $systemd ]]; then
  cat > ~/.config/systemd/user/herdr-chat-handoffs.service <<EOF
[Unit]
Description=herdr-chat handoff listener
After=herdr-chat.service

[Service]
ExecStart=$zsh -lc "${listen//\$PATH/\$\$PATH}"
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable herdr-chat-handoffs.service >/dev/null 2>&1
  systemctl --user restart herdr-chat-handoffs.service
  loginctl enable-linger $USER 2>/dev/null || true
  echo "handoffs: systemd herdr-chat-handoffs.service, log: journalctl --user -u herdr-chat-handoffs"
else
  echo "no systemd user session, so nothing starts on its own. Run these two, each in its own terminal or under your own supervisor:"
  echo "  cd ${engine/#$HOME/~} && HERDR_CHAT_HOSTS=$hosts bun run index.ts"
  echo "  handoff listen"
fi

# Herdr app terminals say they're Ghostty, so terminal-browser reaches Herdr through this bridge instead (herdr-browser).
if [[ -n $mac && -d ~/.config/herdr-app ]]; then
  bridge="export PATH='$cfg/bin:$bin:$HOME/.local/bin':\$PATH; exec '$(command -v bun)' '$root/browser/bridge.ts'"
  plist=~/Library/LaunchAgents/com.herdr-chat.browser-bridge.plist
  cat > $plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.herdr-chat.browser-bridge</string>
  <key>ProgramArguments</key>
  <array><string>$zsh</string><string>-lc</string><string>${bridge//&/&amp;}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/herdr-chat-browser.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/herdr-chat-browser.log</string>
</dict>
</plist>
EOF
  relaunch com.herdr-chat.browser-bridge $plist
  echo "browser: launchd com.herdr-chat.browser-bridge, log ~/Library/Logs/herdr-chat-browser.log"
  command -v terminal-browser >/dev/null || echo "browser: no terminal-browser, so herdr-browser can't open pages (https://terminal-browser.com)"
fi

# The tools: always in ~/.config/herdr-chat/bin, where the app and other machines look, and in --bin for your shell.
for tool in $root/bin/*(N); do
  ln -sfn $tool $cfg/bin/${tool:t}
  ln -sfn $tool $bin/${tool:t}
done
echo "tools: linked $root/bin/* into $bin"
[[ :$PATH: == *:$bin:* ]] || echo "tools: $bin isn't on PATH; add it to use handoff and herdr-ref in your own shell (chats get them from the engine)"

# The handoff skill, for Claude Code. An existing skill of the same name that isn't ours is left alone.
if [[ -d ~/.claude ]]; then
  mkdir -p ~/.claude/skills
  for skill in $root/skills/*(N/); do
    dest=~/.claude/skills/${skill:t}
    if [[ -e $dest && ! -L $dest ]]; then echo "skills: $dest exists and isn't a link; left it"; continue; fi
    ln -sfn $skill $dest
  done
  echo "skills: linked $root/skills/* into ~/.claude/skills"
fi

mods=~/.config/herdr-app/mods
if [[ -d $mods ]]; then
  # Replacing a link that already points here would stop Herdr noticing saves to the mod until it restarts.
  [[ $(readlink $mods/herdr-chat) == $root/mod ]] || ln -sfn $root/mod $mods/herdr-chat
  [[ $(readlink $mods/chat-history) == $root/history ]] || ln -sfn $root/history $mods/chat-history
  echo "mods: linked $mods/herdr-chat and $mods/chat-history"
  if [[ -n $with_mods ]]; then
    [[ -z $herdr_mods && -L $mods/spaces-tree ]] && herdr_mods=$(readlink $mods/spaces-tree) && herdr_mods=${herdr_mods:h:h}
    herdr_mods=${herdr_mods:-${root:h}/herdr-mods}
    if [[ ! -d $herdr_mods ]]; then
      git clone -q https://github.com/eolweus/herdr-mods $herdr_mods && echo "mods: cloned herdr-mods into $herdr_mods"
    fi
    "$herdr_mods/install.sh" | { grep -v "^linked " || true; } | sed '/^$/d; s/^/mods: /'
    echo "mods: linked herdr-mods from $herdr_mods (git pull there to update)"
  fi
fi

if [[ -n $mac || -n $systemd ]]; then
  for _ in {1..20}; do [[ -s $cfg/token ]] && break; sleep 0.25; done
  [[ -s $cfg/token ]] && echo "token: $cfg/token" || echo "token: not written yet, check the log"
fi
