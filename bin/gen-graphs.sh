#!/usr/bin/env bash
#
# Regenerate the GluChron trend graphs in public/graphs/.
#
# On first run this creates a local Python virtualenv, installs matplotlib
# and numpy into it, then delegates to bin/render-trend-graphs.py. Any
# arguments are passed straight through, so the usual invocations work:
#
#   bin/gen-graphs.sh
#   bin/gen-graphs.sh glucose.csv --tz-offset 2 --out public/graphs-winter
#
# Override the venv location with GLUCHRON_PLOTS_VENV, or the interpreter
# used to build it with PYTHON.

set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
renderer="$repo_root/bin/render-trend-graphs.py"
venv="${GLUCHRON_PLOTS_VENV:-$repo_root/.venv-plots}"
python_bin="${PYTHON:-python3}"

if [[ ! -x "$venv/bin/python" ]]; then
    echo "Creating Python virtualenv at $venv" >&2
    "$python_bin" -m venv "$venv"
fi

if ! "$venv/bin/python" -c 'import matplotlib, numpy' >/dev/null 2>&1; then
    echo "Installing matplotlib and numpy into $venv" >&2
    "$venv/bin/python" -m pip install --upgrade pip
    "$venv/bin/python" -m pip install matplotlib numpy
fi

exec "$venv/bin/python" "$renderer" "$@"
