#!/usr/bin/env bash
# Publishes packages/builder, packages/cli and packages/mcp of alxwlw/cannon as @alxwlw/cannon-{builder,cli,mcp}.
# The version is the one in their manifests (`pnpm run release:version` writes it). The published manifest is
# renamed, cli's builder dependency and mcp's cli dependency turned into npm: aliases,
# scripts/devDependencies stripped, repo URLs on the fork.
# Usage: [TAG=latest] [DRY_RUN=1 [VERSION=<version>] [PACK_OUT=<dir>]] scripts/publish-fork.sh
# VERSION (dry run): packs under another version, so that the result cannot be taken for a release.
# PACK_OUT (dry run): <dir>/<builder|cli|mcp>.package.json is the manifest that would be published and
# <dir>/<builder|cli|mcp>.pack.json the `npm pack --dry-run --json` output; scripts/check-pack.mjs reads them.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -n "${VERSION:-}" ] && [ -z "${DRY_RUN:-}" ]; then
  echo "VERSION is for a dry run only: a release takes the version of the manifests" >&2
  exit 2
fi
if [ -z "${VERSION:-}" ]; then
  VERSION="$(jq -r .version "$ROOT/packages/builder/package.json")"
  for dir in cli mcp; do
    other="$(jq -r .version "$ROOT/packages/$dir/package.json")"
    if [ "$other" != "$VERSION" ]; then
      echo "versions differ: builder $VERSION, $dir $other" >&2
      exit 2
    fi
  done
fi
TAG="${TAG:-latest}"
if [ -n "${DRY_RUN:-}" ] && [ -n "${PACK_OUT:-}" ]; then mkdir -p "$PACK_OUT" && PACK_OUT="$(cd "$PACK_OUT" && pwd)"; fi
REPO='{"type":"git","url":"git+https://github.com/alxwlw/cannon.git"}'

publish() {
  local dir="$1" filter="$2"
  cd "$ROOT/packages/$dir"
  cp package.json package.json.orig
  trap 'mv -f "$ROOT/packages/'"$dir"'/package.json.orig" "$ROOT/packages/'"$dir"'/package.json"' EXIT
  jq --arg v "$VERSION" --argjson repo "$REPO" "$filter"' | .version=$v | .repository=$repo
      | .bugs={url:"https://github.com/alxwlw/cannon/issues"} | .homepage="https://github.com/alxwlw/cannon#readme"
      | .publishConfig={access:"public"} | del(.scripts, .devDependencies)' package.json.orig > package.json
  if [ -n "${DRY_RUN:-}" ]; then
    jq -c '{name, version, types, builder: .dependencies["@usecannon/builder"]}' package.json
    local packed
    packed="$(npm pack --dry-run --json)"
    if [ -n "${PACK_OUT:-}" ]; then
      printf '%s\n' "$packed" > "$PACK_OUT/$dir.pack.json"
      cp package.json "$PACK_OUT/$dir.package.json"
    fi
    printf '%s\n' "$packed" | jq -r '.[] | "  \(.filename): \(.entryCount) files, \(.unpackedSize) bytes unpacked"'
  else
    npm publish --tag "$TAG" --access public
  fi
  mv -f package.json.orig package.json; trap - EXIT
}

cd "$ROOT" && pnpm -r --filter @usecannon/builder --filter @usecannon/cli --filter @usecannon/mcp run build
publish builder '.name="@alxwlw/cannon-builder"'
publish cli '.name="@alxwlw/cannon-cli" | .types="./dist/src/index.d.ts"
  | .dependencies["@usecannon/builder"]="npm:@alxwlw/cannon-builder@"+$v'
publish mcp '.name="@alxwlw/cannon-mcp" | .dependencies["@usecannon/cli"]="npm:@alxwlw/cannon-cli@"+$v'
if [ -n "${DRY_RUN:-}" ]; then
  echo "dry run: packed @alxwlw/cannon-{builder,cli,mcp}@$VERSION, nothing published"
else
  echo "published @alxwlw/cannon-{builder,cli,mcp}@$VERSION under dist-tag $TAG"
fi
