#!/usr/bin/env python3
"""Drop null values from the Herdr app's shared.json. Run it while the app is closed: a running app writes its own copy back."""
import json
import os
import shutil
import subprocess
import sys
import time

path = os.path.join(os.environ.get("HERDR_APP_HOME", os.path.expanduser("~/.config/herdr-app")), "shared.json")
if subprocess.run(["pgrep", "-x", "Herdr"], capture_output=True).returncode == 0:
    sys.exit("Herdr is running; quit it first, or it writes the nulls back")
with open(path) as f:
    values = json.load(f)
kept = {k: v for k, v in values.items() if v is not None}
backup = f"{path}.{time.strftime('%Y%m%d-%H%M%S')}.bak"
shutil.copy2(path, backup)
with open(path + ".tmp", "w") as f:
    json.dump(kept, f)
os.replace(path + ".tmp", path)
print(f"shared.json: {len(values)} keys, dropped {len(values) - len(kept)} nulls; backup at {backup}")
