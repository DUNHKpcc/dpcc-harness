#!/usr/bin/env bash
set -euo pipefail
root="${1:?missing downloaded artifacts}"
version="$(node -p "require('./package.json').version")"
tag="v$version"
[[ "$GITHUB_REF_NAME" == "$tag" ]] || { echo "Tag/version mismatch" >&2; exit 1; }
mac=()
win=()
images=()
debs=()
manifests=()
while IFS= read -r -d '' file; do
  case "$file" in
    "$root"/PccAgent-mac/*.dmg|"$root"/PccAgent-mac/*.zip) mac+=("$file") ;;
    "$root"/PccAgent-win/*.exe) win+=("$file") ;;
    "$root"/PccAgent-linux/*.AppImage) images+=("$file") ;;
    "$root"/PccAgent-linux/*.deb) debs+=("$file") ;;
    "$root"/PccAgent-mac/*latest-mac.yml|"$root"/PccAgent-win/*latest.yml|"$root"/PccAgent-linux/*latest-linux.yml)
      manifests+=("$file") ;;
  esac
done < <(find "$root" -type f -print0)
[[ ${#mac[@]} == 4 && ${#win[@]} == 1 && ${#images[@]} == 2 && ${#debs[@]} == 2 && ${#manifests[@]} == 3 ]] ||
  { echo "Incomplete platform artifacts" >&2; exit 1; }
linux=("${images[@]}" "${debs[@]}")
assets=("${mac[@]}" "${win[@]}" "${linux[@]}" "${manifests[@]}")
for file in "${assets[@]}"; do
  [[ -s "$file" ]] || { echo "Empty artifact: $file" >&2; exit 1; }
done
for manifest in "${manifests[@]}"; do
  [[ "$(yq '.version' "$manifest")" == "$version" ]] || { echo "Invalid manifest $manifest" >&2; exit 1; }
done
if ! gh release view "$tag" >/dev/null; then
  gh release create "$tag" --verify-tag --draft --title "$tag" --generate-notes
fi
# Keep unrelated assets and existing release notes. Publish updater metadata last.
gh release upload "$tag" "${mac[@]}" "${win[@]}" "${linux[@]}" --clobber
gh release upload "$tag" "${manifests[@]}" --clobber
uploaded="$(gh release view "$tag" --json assets -q '.assets[].name')"
for file in "${assets[@]}"; do
  grep -Fxq -- "$(basename "$file")" <<<"$uploaded" || { echo "Missing upload: $file" >&2; exit 1; }
done
gh release edit "$tag" --draft=false
