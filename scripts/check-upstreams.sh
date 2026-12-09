#!/usr/bin/env bash
# 校验每个 submodule 的上游仓库可达，且固定的提交仍可拉取（只取树，不取 blob）
set -u -o pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

fail=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

declare -A url_by_path
while IFS=' ' read -r key path; do
  name="${key#submodule.}"
  name="${name%.path}"
  url_by_path["$path"]="$(git config -f .gitmodules --get "submodule.$name.url")"
done < <(git config -f .gitmodules --get-regexp '^submodule\..*\.path$')

checked=0
while read -r sha path; do
  url="${url_by_path[$path]:-}"
  if [ -z "$url" ]; then
    echo "MISSING .gitmodules url for $path"
    fail=1
    continue
  fi
  if ! git ls-remote --exit-code "$url" HEAD >/dev/null 2>&1; then
    echo "FAIL reach $path -> $url"
    fail=1
    continue
  fi
  dir="$tmp/$(printf '%s' "$path" | tr '/' '_')"
  mkdir -p "$dir"
  if ( cd "$dir" && git init -q && git fetch -q --depth=1 --filter=blob:none --no-tags "$url" "$sha" ); then
    echo "OK $path @ ${sha:0:12}"
    checked=$((checked + 1))
  else
    echo "FAIL fetch $path @ $sha"
    fail=1
  fi
done < <(git ls-files -s | awk '$1 == "160000" { print $2, $4 }')

if [ "$fail" -ne 0 ]; then
  echo "✗ 上游校验失败"
  exit 1
fi
echo "✓ ${checked} 个 submodule 全部可达且固定提交可拉取"
