#!/usr/bin/env bash
# Build the immutable package, and optionally the packed runtime.
#
#   scripts/build-release.sh /tmp/gewu-browser-release
#   scripts/build-release.sh /tmp/gewu-browser-release /tmp/gewu-browser-runtime MINIMUM_SYSTEM_VERSION [DISK_BUDGET_BYTES]
#
# The packer rejects generated Python bytecode, so clear it first. The runtime
# must already exist; runtime/build-runtime.sh stages one on the target.
set -euo pipefail
if [[ $# -ne 1 && $# -ne 3 && $# -ne 4 ]]; then
  echo "usage: $0 OUT_DIR [RUNTIME_ROOT MINIMUM_SYSTEM_VERSION [INSTALLED_BYTES_UPPER_BOUND]]" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
: "${GEWU_ROOT:?Set GEWU_ROOT to the GeWu checkout}"
: "${GEWU_MARKETPLACE_ROOT:?Set GEWU_MARKETPLACE_ROOT to the Marketplace checkout}"
out=$(realpath -m "$1")
find "$here/plugin" -name __pycache__ -type d -prune -exec rm -rf {} +
python3 "$GEWU_MARKETPLACE_ROOT/publisher/plugin_release.py" \
  --descriptor "$here/plugin/release.json" \
  --source-root "$here/plugin" \
  --sdk-root "$GEWU_ROOT/sdk/python" \
  --out "$out"
if [[ -n "${2:-}" ]]; then
  runtime_out="$out-runtime"
  budget=()
  if [[ -n "${4:-}" ]]; then budget=(--installed-bytes-upper-bound "$4"); fi
  python3 "$GEWU_MARKETPLACE_ROOT/publisher/plugin_runtime.py" --root "$(realpath "$2")" --out "$runtime_out" \
    --schema-root "$GEWU_ROOT/gewu-protocol/schema" --minimum-system-version "$3" "${budget[@]}"
  echo "runtime metadata: $runtime_out" >&2
fi
