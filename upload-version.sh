#!/usr/bin/env bash
set -euo pipefail
: "${SKRAMDA_TOKEN:?Set SKRAMDA_TOKEN}"
API="${SKRAMDA_API:-https://skramda.dev/api/deploy/v1}"
UPLOAD_SHA="${GITHUB_SHA:-$(git rev-parse HEAD)}"
UPLOAD_TEMP=$(mktemp -d)
trap 'rm -rf "$UPLOAD_TEMP"' EXIT
# Never persist registry credentials on a developer machine or shared runner.
export BUILDX_CONFIG="${BUILDX_CONFIG:-${DOCKER_CONFIG:-$HOME/.docker}/buildx}"
export DOCKER_CONFIG="$UPLOAD_TEMP/docker"
mkdir -p "$DOCKER_CONFIG"
STARTED=$SECONDS
printf 'Calling upload preflight…\n'
jq -n --arg sha "$UPLOAD_SHA" --arg repository "${GITHUB_REPOSITORY:-}" --arg workflowRunId "${GITHUB_RUN_ID:-}" --arg workflowRunNumber "${GITHUB_RUN_NUMBER:-}" --rawfile manifest skramda.yaml \
  '{commitSha:$sha,manifest:$manifest,transport:"registry"} + (if $repository != "" then {repository:$repository} else {} end) + (if $workflowRunId != "" then {workflowRunId:$workflowRunId,workflowRunNumber:$workflowRunNumber} else {} end)' \
  | curl --fail-with-body -sS -H "Authorization: Bearer $SKRAMDA_TOKEN" -H 'Content-Type: application/json' --data-binary @- "$API/versions" > "$UPLOAD_TEMP/version.json"
ID=$(jq -er .version.id "$UPLOAD_TEMP/version.json")
REGISTRY=$(jq -r '.registry // ""' "$UPLOAD_TEMP/version.json")
printf 'Preflight OK: versionId=%s, project=%s, commit=%s\n' "$ID" "$(jq -r '.project // "unknown"' "$UPLOAD_TEMP/version.json")" "${UPLOAD_SHA:0:7}"
# Old backends can accept the first release of this uploader through the archive protocol.
if jq -e '.bake' "$UPLOAD_TEMP/version.json" >/dev/null; then
  jq .bake "$UPLOAD_TEMP/version.json" > "$UPLOAD_TEMP/bake.json"
else
  docker run --rm -v "$PWD:/work:ro" mikefarah/yq:4.45.1 -o=json /work/skramda.yaml > "$UPLOAD_TEMP/manifest.json"
  jq -n --slurpfile m "$UPLOAD_TEMP/manifest.json" --slurpfile v "$UPLOAD_TEMP/version.json" '{group:{default:{targets:[$m[0].build[].name]}},target:([$m[0].build[] | . as $b | {key:.name,value:({context:(.context // "."),dockerfile:(.dockerfile // "Dockerfile"),tags:[$v[0].images[.name]],"cache-from":[("type=gha,scope=skramda-"+.name)],"cache-to":[("type=gha,scope=skramda-"+.name+",mode=max,ignore-error=true")]} + (if .target then {target:.target} else {} end) + (if .args then {args:.args} else {} end))}]|from_entries)}' > "$UPLOAD_TEMP/bake.json"
fi
# Bake resolves relative contexts against its definition file. Put the definition in the workspace.
BAKE_FILE=".skramda-bake-${ID}.json"
cp "$UPLOAD_TEMP/bake.json" "$BAKE_FILE"
trap 'rm -f "$BAKE_FILE"; rm -rf "$UPLOAD_TEMP"' EXIT
if [ "${GITHUB_ACTIONS:-}" != "true" ]; then
  jq '.target |= with_entries(.value |= del(."cache-from", ."cache-to"))' "$BAKE_FILE" > "$UPLOAD_TEMP/local-bake.json"
  cp "$UPLOAD_TEMP/local-bake.json" "$BAKE_FILE"
fi
TARGETS=$(jq '.target | length' "$BAKE_FILE")
if [ -n "$REGISTRY" ]; then
  printf 'Logging in to registry %s…\n' "$REGISTRY"
  printf '%s' "$SKRAMDA_TOKEN" | docker login "$REGISTRY" --username project --password-stdin >/dev/null
  if [ "$TARGETS" -gt 0 ]; then
    docker buildx bake -f "$BAKE_FILE" --push --metadata-file "$UPLOAD_TEMP/metadata.json"
    jq 'with_entries(.value = .value["containerimage.digest"]) | {images:.}' "$UPLOAD_TEMP/metadata.json" > "$UPLOAD_TEMP/complete.json"
  else
    printf '{"images":{}}' > "$UPLOAD_TEMP/complete.json"
  fi
  BUILD_SECONDS=$((SECONDS - STARTED))
  printf 'Build and push: %ss\n' "$BUILD_SECONDS"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf 'Build and push: %s s\n\n' "$BUILD_SECONDS" >> "$GITHUB_STEP_SUMMARY"; fi
  printf 'Completing upload and preparing images…\n'
  curl --fail-with-body -sS -X POST -H "Authorization: Bearer $SKRAMDA_TOKEN" -H 'Content-Type: application/json' --data-binary @"$UPLOAD_TEMP/complete.json" "$API/versions/$ID/complete"
  printf '\nUpload complete: version ready to deploy.\n'
else
  printf 'Registry unavailable; using image archive upload.\n'
  if [ "$TARGETS" -gt 0 ]; then
    docker buildx bake -f "$BAKE_FILE" --load
    IMAGES=()
    while IFS= read -r IMAGE; do IMAGES+=("$IMAGE"); done < <(jq -r '.images[]' "$UPLOAD_TEMP/version.json")
    docker save "${IMAGES[@]}" | gzip -1 > "$UPLOAD_TEMP/images.tar.gz"
    CURL_ORIGIN=()
    if [ -n "${SKRAMDA_ORIGIN_IP:-}" ]; then CURL_ORIGIN=(--noproxy '*' --resolve "skramda.dev:443:$SKRAMDA_ORIGIN_IP"); fi
    curl "${CURL_ORIGIN[@]}" --fail-with-body -sS -X PUT -H "Authorization: Bearer $SKRAMDA_TOKEN" -H 'Content-Type: application/gzip' --data-binary @"$UPLOAD_TEMP/images.tar.gz" "$API/versions/$ID/image"
  fi
fi
printf '\nVersion prepared in %ss\n' "$((SECONDS - STARTED))"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf "Version ready after: %s s\n" "$((SECONDS - STARTED))" >> "$GITHUB_STEP_SUMMARY"; fi
