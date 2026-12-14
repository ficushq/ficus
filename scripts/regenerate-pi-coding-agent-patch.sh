#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PI_MONO_DIR="${PI_MONO_DIR:-$ROOT_DIR/../../pi-mono}"
PACKAGE="@earendil-works/pi-coding-agent"
WRITE_MODE=0

if [[ $# -eq 1 && "$1" == "--write" ]]; then
  WRITE_MODE=1
elif [[ $# -gt 0 ]]; then
  echo "Usage: $0 [--write]" >&2
  exit 2
fi
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
  echo "Pi patch regeneration requires Node.js >=22.19" >&2
  exit 1
fi

# Use the same checked-in release coordinates as the upgrade command and CI checkout.
coordinates="$(node -e '
  const { version, ref, tarballSha1 } = require(process.argv[1]);
  const hashes = [ref, ...["pi-ai", "pi-coding-agent", "pi-agent-core"].map(name => tarballSha1?.[name])];
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || hashes.some(hash => !/^[a-f0-9]{40}$/.test(hash))) {
    throw new Error("Invalid Pi release coordinates in patches/pi-release.json");
  }
  console.log(version, ...hashes);
' "$ROOT_DIR/patches/pi-release.json")"
read -r EXPECTED_VERSION EXPECTED_REF EXPECTED_AI_TARBALL_SHA1 EXPECTED_CODING_AGENT_TARBALL_SHA1 EXPECTED_AGENT_TARBALL_SHA1 <<< "$coordinates"
SOURCE_ROOT="$ROOT_DIR/patches/pi-coding-agent-$EXPECTED_VERSION-source"
PATCH_ARTIFACT="$ROOT_DIR/patches/@earendil-works%2Fpi-coding-agent@$EXPECTED_VERSION.patch"
TEMP_DIR="$(mktemp -d)"
# Keep compiler module identities consistent across macOS /var aliases.
TEMP_DIR="$(cd "$TEMP_DIR" && pwd -P)"
trap 'rm -rf "$TEMP_DIR"' EXIT

AGENT_PATCH_ARTIFACT="$ROOT_DIR/patches/@earendil-works%2Fpi-agent-core@$EXPECTED_VERSION.patch"
AI_PATCH_ARTIFACT="$ROOT_DIR/patches/@earendil-works%2Fpi-ai@$EXPECTED_VERSION.patch"
AGENT_OUTPUT_FILES=(dist/agent.js dist/agent.js.map dist/agent.d.ts dist/agent.d.ts.map)
SOURCE_FILES=(
  packages/agent/src/agent.ts
  packages/coding-agent/src/core/agent-session.ts
  packages/coding-agent/src/core/session-manager.ts
  packages/coding-agent/src/core/extensions/loader.ts
  packages/coding-agent/src/core/index.ts
  packages/coding-agent/src/core/model-runtime.ts
  packages/coding-agent/src/core/sdk.ts
  packages/coding-agent/src/core/tools/bash.ts
  packages/coding-agent/src/core/tools/output-accumulator.ts
  packages/coding-agent/src/core/tools/read.ts
  packages/coding-agent/src/index.ts
)
OUTPUT_FILES=(
  dist/core/agent-session.d.ts
  dist/core/agent-session.d.ts.map
  dist/core/agent-session.js
  dist/core/agent-session.js.map
  dist/core/session-manager.d.ts
  dist/core/session-manager.d.ts.map
  dist/core/session-manager.js
  dist/core/session-manager.js.map
  dist/core/extensions/loader.d.ts.map
  dist/core/extensions/loader.js
  dist/core/extensions/loader.js.map
  dist/core/index.d.ts
  dist/core/index.d.ts.map
  dist/core/index.js
  dist/core/index.js.map
  dist/core/model-runtime.d.ts
  dist/core/model-runtime.d.ts.map
  dist/core/model-runtime.js
  dist/core/model-runtime.js.map
  dist/core/sdk.d.ts
  dist/core/sdk.d.ts.map
  dist/core/sdk.js
  dist/core/sdk.js.map
  dist/core/tools/bash.d.ts
  dist/core/tools/bash.d.ts.map
  dist/core/tools/bash.js
  dist/core/tools/bash.js.map
  dist/core/tools/output-accumulator.d.ts
  dist/core/tools/output-accumulator.d.ts.map
  dist/core/tools/output-accumulator.js
  dist/core/tools/output-accumulator.js.map
  dist/core/tools/read.d.ts
  dist/core/tools/read.d.ts.map
  dist/core/tools/read.js
  dist/core/tools/read.js.map
  dist/index.d.ts
  dist/index.d.ts.map
  dist/index.js
  dist/index.js.map
)

cd "$ROOT_DIR"
if [[ "$(git -C "$PI_MONO_DIR" rev-parse HEAD)" != "$EXPECTED_REF" ]] ||
   [[ -n "$(git -C "$PI_MONO_DIR" status --porcelain --untracked-files=all)" ]]; then
  echo "pi-mono must be clean and pinned to $EXPECTED_REF" >&2
  exit 1
fi
for source_file in "${SOURCE_FILES[@]}"; do
  test -f "$SOURCE_ROOT/$source_file" || { echo "Missing source overlay: $source_file" >&2; exit 1; }
done
if [[ "$WRITE_MODE" -eq 0 ]]; then
  test -f "$PATCH_ARTIFACT" && test -f "$AGENT_PATCH_ARTIFACT" || { echo "Missing committed patch artifact" >&2; exit 1; }
fi

FICUS_VERSION="$(node -p "require('./apps/core/package.json').dependencies['$PACKAGE']")"
test "$FICUS_VERSION" = "$EXPECTED_VERSION" || { echo "Expected Ficus dependency $EXPECTED_VERSION, got $FICUS_VERSION" >&2; exit 1; }

manifest_outputs() {
  local root="$1"
  for file in "${OUTPUT_FILES[@]}"; do
    sha256sum "$root/$file" | sed "s|$root/||"
  done
}

manifest_unmodified() {
  local root="$1"
  (
    cd "$root"
    find . -type f -print0 | sort -z | while IFS= read -r -d '' file; do
      local_path="${file#./}"
      skip=0
      for output in "${OUTPUT_FILES[@]}"; do
        [[ "$local_path" == "$output" ]] && skip=1 && break
      done
      [[ "$skip" -eq 1 ]] || sha256sum "$local_path"
    done
  )
}

verify_tarball() {
  if [[ "$(sha1sum "$1" | cut -d' ' -f1)" != "$2" ]]; then
    echo "Published $3@$FICUS_VERSION tarball does not match its pinned checksum" >&2
    exit 1
  fi
}

build_isolated() {
  local label="$1"
  local dir="$TEMP_DIR/$label" cache="$TEMP_DIR/cache-$label" pack="$TEMP_DIR/pack-$label"
  local pristine_package="$TEMP_DIR/$label-package-pristine"
  git clone --quiet --no-hardlinks "$PI_MONO_DIR" "$dir"
  git -C "$dir" checkout --quiet --detach "$EXPECTED_REF"
  test -z "$(git -C "$dir" status --porcelain --untracked-files=all)"
  test "$(git -C "$dir" hash-object package.json)" = "$(git -C "$dir" rev-parse "$EXPECTED_REF:package.json")"
  test "$(git -C "$dir" hash-object package-lock.json)" = "$(git -C "$dir" rev-parse "$EXPECTED_REF:package-lock.json")"
  test ! -d "$dir/node_modules"
  test -z "$(find "$dir/packages" -type d -name dist -print -quit)"

  # Bun cannot import this upstream npm lock's duplicate workspace entries.
  # Use the committed build-only lock, with the same pinned compiler versions.
  # Pristine output must still match the published tarball byte for byte below.
  cp "$SOURCE_ROOT/bun.lock" "$dir/bun.lock"
  (cd "$dir" && BUN_INSTALL_CACHE_DIR="$cache" bun install --frozen-lockfile --ignore-scripts --linker hoisted >/dev/null)
  # Upstream build scripts invoke npm recursively. Use Bun for those same
  # script commands in this disposable clone; dependency pins stay untouched.
  node --input-type=module - "$dir" <<'NODE'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
function update(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) update(path);
    else if (entry.name === 'package.json') {
      const pkg = JSON.parse(readFileSync(path, 'utf8'));
      if (!pkg.scripts) continue;
      for (const key of Object.keys(pkg.scripts)) pkg.scripts[key] = pkg.scripts[key].replaceAll('npm run ', 'bun run ');
      writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
    }
  }
}
update(root);
NODE
  mkdir -p "$pack/ai" "$pack/coding"
  local ai_tarball="$pack/ai/package.tgz"
  curl --fail --silent --show-error --location "https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-$FICUS_VERSION.tgz" --output "$ai_tarball"
  verify_tarball "$ai_tarball" "$EXPECTED_AI_TARBALL_SHA1" pi-ai
  tar -xzf "$ai_tarball" -C "$pack/ai"
  # pi-ai is a separate package patch; check it against the hash-verified tarball.
  git -C "$pack/ai/package" apply --check "$AI_PATCH_ARTIFACT"
  mkdir -p "$dir/packages/ai/src/providers/data"
  cp "$pack/ai/package/dist/providers/data/"*.json "$dir/packages/ai/src/providers/data/"
  cp "$pack/ai/package/dist/providers/data/.manifest.json" "$dir/packages/ai/src/providers/data/"

  local coding_tarball="$pack/coding/package.tgz"
  curl --fail --silent --show-error --location "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-$FICUS_VERSION.tgz" --output "$coding_tarball"
  verify_tarball "$coding_tarball" "$EXPECTED_CODING_AGENT_TARBALL_SHA1" pi-coding-agent
  tar -xzf "$coding_tarball" -C "$pack/coding"
  mv "$pack/coding/package" "$pristine_package"

  mkdir -p "$pack/agent"
  curl --fail --silent --show-error --location "https://registry.npmjs.org/@earendil-works/pi-agent-core/-/pi-agent-core-$FICUS_VERSION.tgz" --output "$pack/agent/package.tgz"
  verify_tarball "$pack/agent/package.tgz" "$EXPECTED_AGENT_TARBALL_SHA1" pi-agent-core
  tar -xzf "$pack/agent/package.tgz" -C "$pack/agent"
  mv "$pack/agent/package" "$TEMP_DIR/$label-agent-pristine"
  (cd "$dir" && bun run build:offline)
  for output in "${AGENT_OUTPUT_FILES[@]}"; do
    cmp "$dir/packages/agent/$output" "$TEMP_DIR/$label-agent-pristine/$output"
  done
  for output in "${OUTPUT_FILES[@]}"; do
    cmp "$dir/packages/coding-agent/$output" "$pristine_package/$output" || {
      echo "Pristine source build does not reproduce published output: $output" >&2
      exit 1
    }
  done

  for source_file in "${SOURCE_FILES[@]}"; do
    cp "$SOURCE_ROOT/$source_file" "$dir/$source_file"
  done
  (cd "$dir/packages/agent" && bun run build)
  (cd "$dir/packages/coding-agent" && bun run build)
  for output in "${AGENT_OUTPUT_FILES[@]}"; do
    sha256sum "$dir/packages/agent/$output" | sed "s|$dir/packages/agent/||"
  done > "$TEMP_DIR/$label.agent.outputs.manifest"
  bun "$ROOT_DIR/.github/pi-agent-session-dataflow-cli.ts" \
    "$dir/packages/coding-agent/src/core/agent-session.ts" \
    "$dir/packages/coding-agent/dist/core/agent-session.js"
  manifest_outputs "$dir/packages/coding-agent" > "$TEMP_DIR/$label.outputs.manifest"
}

generate_patch() {
  local label="$1"
  local source_package="$TEMP_DIR/$label/packages/coding-agent"
  local pristine_package="$TEMP_DIR/$label-package-pristine"
  local -a OUTPUT_FILES=("${OUTPUT_FILES[@]}")
  if [[ "${2:-}" = agent ]]; then
    source_package="$TEMP_DIR/$label/packages/agent"
    pristine_package="$TEMP_DIR/$label-agent-pristine"
    OUTPUT_FILES=("${AGENT_OUTPUT_FILES[@]}")
    label="$label-agent"
  fi
  local candidate="$TEMP_DIR/$label-candidate" verify="$TEMP_DIR/$label-verify"
  local generated="$TEMP_DIR/$label.patch"
  cp -a "$pristine_package" "$candidate"
  cp -a "$pristine_package" "$verify"

  git -C "$candidate" init --quiet
  git -C "$candidate" config user.name tau-pi-regenerator
  git -C "$candidate" config user.email tau-pi-regenerator.invalid
  git -C "$candidate" add -f .
  git -C "$candidate" -c commit.gpgsign=false -c core.hooksPath=/dev/null commit --quiet -m pristine
  for output in "${OUTPUT_FILES[@]}"; do
    cp "$source_package/$output" "$candidate/$output"
  done
  git -C "$candidate" diff --binary --no-ext-diff --src-prefix=a/ --dst-prefix=b/ HEAD -- "${OUTPUT_FILES[@]}" > "$generated"
  test -s "$generated"

  manifest_unmodified "$verify" > "$TEMP_DIR/$label.before.manifest"
  git -C "$verify" apply "$generated"
  for output in "${OUTPUT_FILES[@]}"; do
    cmp "$verify/$output" "$source_package/$output"
  done
  manifest_unmodified "$verify" > "$TEMP_DIR/$label.after.manifest"
  cmp "$TEMP_DIR/$label.before.manifest" "$TEMP_DIR/$label.after.manifest"
}

echo "Pi regeneration stage: pristine and reviewed-overlay build run-a"
build_isolated run-a
echo "Pi regeneration stage: pristine and reviewed-overlay build run-b"
build_isolated run-b
cmp "$TEMP_DIR/run-a.outputs.manifest" "$TEMP_DIR/run-b.outputs.manifest"
echo "Reviewed overlay outputs are byte-identical; generating portable patch run-a"
generate_patch run-a
echo "Pi regeneration stage: generate portable patch run-b"
generate_patch run-b
GENERATED_PATCH_A="$TEMP_DIR/run-a.patch"
GENERATED_PATCH_B="$TEMP_DIR/run-b.patch"
cmp "$GENERATED_PATCH_A" "$GENERATED_PATCH_B"
echo "Portable generated patches are byte-identical"

cmp "$TEMP_DIR/run-a.agent.outputs.manifest" "$TEMP_DIR/run-b.agent.outputs.manifest"
generate_patch run-a agent
generate_patch run-b agent
cmp "$TEMP_DIR/run-a-agent.patch" "$TEMP_DIR/run-b-agent.patch"
if [[ "$WRITE_MODE" -eq 1 ]]; then
  cp "$GENERATED_PATCH_A" "$PATCH_ARTIFACT"
  cp "$TEMP_DIR/run-a-agent.patch" "$AGENT_PATCH_ARTIFACT"
  echo "Regenerated verified Pi session and queue patches (--write)"
  exit 0
fi
cmp "$PATCH_ARTIFACT" "$GENERATED_PATCH_A"
cmp "$AGENT_PATCH_ARTIFACT" "$TEMP_DIR/run-a-agent.patch"
echo "Regenerated patches are byte-identical to committed artifacts"
