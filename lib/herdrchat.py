"""What herdr-chat's command-line tools share: this machine's name and the engines' HTTP API."""
import base64
import json
import os
import re
import shlex
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

URL = os.environ.get("HERDR_CHAT_URL", "http://127.0.0.1:7777").rstrip("/")
PORT = os.environ.get("HERDR_CHAT_PORT", "7777")
TOKEN = Path("~/.config/herdr-chat/token").expanduser()


def fallback_name():
    """The name this machine goes by when the engine hasn't said: set by install.sh or the setup agent, else the host name."""
    for f in ("~/.config/herdr-chat/machine", "~/.local/state/herdr-chat/machine"):
        p = Path(os.path.expanduser(f))
        name = p.read_text().strip() if p.exists() else ""
        if re.fullmatch(r"[\w.-]{1,64}", name):
            return name
    return re.sub(r"[^\w.-]", "-", os.uname().nodename.split(".")[0].lower())[:64] or "local"


def request(method, path, body=None, timeout=30):
    """This machine's engine: (HTTP status, answer), or (None, error) when it isn't answering."""
    data = json.dumps(body).encode() if body is not None else None
    try:
        req = urllib.request.Request(URL + path, data, {"Content-Type": "application/json", "Authorization": f"Bearer {TOKEN.read_text().strip()}"}, method=method)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (urllib.error.URLError, OSError) as e:
        return None, {"error": f"this machine's herdr-chat engine isn't answering ({e})"}


def remote(machine, method, path, body=None):
    """Another machine's engine, through the Herdr app's connection to it."""
    data = base64.b64encode(json.dumps(body).encode()).decode() if body is not None else ""
    send = f"printf %s {shlex.quote(data)} | base64 -d | " if body is not None else ""
    script = (f"{send}curl -sS -m 30 -X {method} -H 'Content-Type: application/json' "
              f"-H \"Authorization: Bearer $(cat ~/.config/herdr-chat/token)\" "
              + ("--data-binary @- " if body is not None else "") + f"http://127.0.0.1:{PORT}{path}")
    r = subprocess.run(["hc", "exec", "--on", machine, "--timeout", "60", "sh", "-c", script], capture_output=True, text=True)
    try:
        return json.loads(r.stdout)
    except ValueError:
        return {"error": (r.stderr or r.stdout).strip() or f"no answer from {machine}"}


def machines(connected=True):
    """The Herdr app's machines, by name; with connected, only those it's connected to now."""
    out = subprocess.run(["hc", "machine", "ls", "--json"], capture_output=True, text=True, timeout=20).stdout
    return [m["name"] for m in json.loads(out or "{}").get("machines", []) if not connected or m.get("state") == "connected"]
