#!/usr/bin/env bash
set -euo pipefail

# Keep the old entry point on the same verified generator and model cleanup.
cd "$(dirname "${BASH_SOURCE[0]}")"
exec ../../bin/6529 run generate
