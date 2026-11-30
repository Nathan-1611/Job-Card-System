#!/bin/sh
# Installs everything the job tracker's helper tools need (Linux / Mac): Python packages in step3d/venv, ffmpeg (optional), checks Node.
# Needs internet. Safe to run again.   Usage:  sh install-helpers.sh
cd "$(dirname "$0")" || exit 1
SUDO=""; [ "$(id -u)" != "0" ] && command -v sudo >/dev/null 2>&1 && SUDO="sudo"
pkg() {   # pkg <apt name> <brew name>
  if command -v apt-get >/dev/null 2>&1; then $SUDO apt-get install -y "$1"
  elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y "$1"
  elif command -v brew >/dev/null 2>&1; then brew install "$2"
  else echo "  Please install $1 by hand."; return 1; fi
}
echo "[1/4] Node.js"; command -v node >/dev/null 2>&1 && echo "  found $(node --version)" || { echo "  Installing Node.js (needs 22.13 or newer: if the version is older, get it from nodejs.org)"; pkg nodejs node; }
echo "[2/4] Python 3.10 to 3.12"
PY=""; for c in python3.12 python3.11 python3.10 python3; do
  if command -v $c >/dev/null 2>&1 && $c -c 'import sys; sys.exit(0 if (3,10)<=sys.version_info[:2]<=(3,12) else 1)' 2>/dev/null; then PY=$c; break; fi; done
if [ -z "$PY" ]; then echo "  No Python 3.10-3.12 found: installing 3.12"; pkg python3.12 python@3.12; for c in python3.12 python3; do command -v $c >/dev/null 2>&1 && PY=$c && break; done; fi
[ -z "$PY" ] && { echo "  Could not find or install Python 3.10-3.12."; exit 1; }
echo "  using $PY ($($PY --version))"
echo "[3/4] ffmpeg (optional, shrinks uploaded videos)"; command -v ffmpeg >/dev/null 2>&1 && echo "  found" || pkg ffmpeg ffmpeg
echo "[4/4] Python packages (kept outside the job tracker folder, so updating the job tracker never removes them)"
HELPERS="${JOB_HELPERS:-$HOME/.jobtracker-helpers}"; VENV="$HELPERS/venv"
[ -x "$VENV/bin/python" ] || { [ -x step3d/venv/bin/python ] && VENV="$(pwd)/step3d/venv"; }   # an older install in step3d/venv is reused as it is
[ -x "$VENV/bin/python" ] || { mkdir -p "$HELPERS" && "$PY" -m venv "$VENV" || { echo "  Could not create the environment (Debian/Ubuntu: sudo apt install python3-venv)"; exit 1; }; }
MISSING="$("$VENV/bin/python" step3d/check_helpers.py --missing)"
if [ -z "$MISSING" ]; then echo "  All Python packages are already installed: nothing to download."
else echo "  Missing: $MISSING (cadquery-ocp is large: be patient)"; "$VENV/bin/python" -m pip install $MISSING || { echo "  A package failed: see above, then run this again (it only retries what is missing)."; exit 1; }; fi
echo; echo "Checking everything..."; "$VENV/bin/python" step3d/check_helpers.py
echo; echo "Done. The server finds $VENV by itself. Restart it."
