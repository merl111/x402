#!/usr/bin/env bash
# Copy this tool into an x402 checkout: scripts/pr-checks plus the two
# workflows. Re-run it to sync a newer version; it only writes inside the
# given checkout and never commits.
#
#   scripts/vendor.sh <path-to-x402-checkout>
#
# It also removes what the label workflow replaces: the actions/labeler
# workflow, its .github/labeler.yml and the script that generated the
# network part of it (.github/labeler-networks.json stays: the label
# workflow reads it).
set -euo pipefail
src="$(cd "$(dirname "$0")/.." && pwd)"
dst="${1:?usage: vendor.sh <x402 checkout>}"
dst="$(cd "$dst" && pwd)"
test -f "$dst/.github/labeler-networks.json" || { echo "$dst does not look like an x402 checkout" >&2; exit 1; }

rsync -a --delete \
  --exclude /node_modules --exclude /repo --exclude /.work --exclude /.tools --exclude /out --exclude /ci \
  "$src/" "$dst/scripts/pr-checks/"

# Workflows live in .github/workflows when vendored; ci/ is the source copy.
cp "$src/ci/x402-pr-checks.yml" "$dst/.github/workflows/pr-checks.yml"
cp "$src/ci/x402-pr-checks-label.yml" "$dst/.github/workflows/pr-checks-label.yml"
sed -i \
  -e 's#`ci/` has the two workflows, to be copied to the x402 repo.s `.github/workflows/`:#The two workflows are `.github/workflows/pr-checks.yml` and `pr-checks-label.yml` (in the standalone tool: `ci/`):#' \
  -e 's#^ci/x402-pr-checks.yml           #../../.github/workflows/pr-checks.yml      #' \
  -e 's#^ci/x402-pr-checks-label.yml     #../../.github/workflows/pr-checks-label.yml#' \
  "$dst/scripts/pr-checks/README.md"

rm -f "$dst/.github/workflows/labeler.yml" "$dst/.github/labeler.yml" "$dst/scripts/generate-labeler-networks.py"
python3 - "$dst/.github/labeler-networks.json" <<'EOF'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["_comment"] = "Network labels: edit the list below. Read by scripts/pr-checks (labels.networksFile); a mechanism directory also counts as a network."
json.dump(d, open(p, "w"), indent=2)
open(p, "a").write("\n")
EOF
echo "vendored into $dst (not committed)"
