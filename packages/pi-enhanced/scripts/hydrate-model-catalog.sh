#!/usr/bin/env bash
set -euo pipefail

# Pi v1.6.0 catalog used by the Pi Enhanced demo and CI.
revision=sha256-48c17cd79668cd3c3ff43626fddbc1318f5473ebf9a8bf250c5dc8d9cfbc22f5
catalog=$(mktemp)
trap 'rm -f "$catalog"' EXIT
curl --fail --silent --show-error --location --retry 2 \
  "https://pi.dev/api/models/revisions/$revision?types=chat,image,classifier" -o "$catalog"
echo "${revision#sha256-}  $catalog" | sha256sum --check
node packages/ai/scripts/hydrate-model-catalog.ts "$catalog"
