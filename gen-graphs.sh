#!/usr/bin/env bash
#
# Regenerate the GluChron trend graphs in public/graphs/.
#
# On first run this creates a local Python virtualenv, installs matplotlib
# and numpy into it, delegates to bin/render-trend-graphs.py, and finally
# publishes public/graphs/ to the live host with rsync. Any arguments are
# passed straight through to the renderer, so the usual invocations work:
#
#   ./gen-graphs.sh
#   ./gen-graphs.sh glucose.csv --tz-offset 2 --out public/graphs-winter
#
# Override the venv location with GLUCHRON_PLOTS_VENV, or the interpreter
# used to build it with PYTHON.

set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Locate the GluChron root whether this script lives at the repo root or in
# bin/: it is the directory containing bin/render-trend-graphs.py.
repo_root=""
dir="$script_dir"
while [[ "$dir" != "/" ]]; do
    if [[ -f "$dir/bin/render-trend-graphs.py" ]]; then
        repo_root="$dir"
        break
    fi
    dir="$(dirname -- "$dir")"
done

if [[ -z "$repo_root" ]]; then
    echo "error: cannot find bin/render-trend-graphs.py above $script_dir" >&2
    exit 1
fi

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

"$venv/bin/python" "$renderer" "$@"

# Publish the refreshed graphs to the live host.
rsync -aP "$repo_root/public/graphs/"* \
    zpf.io:/var/www/mycgm.bitbasket.co/current/public/graphs/
