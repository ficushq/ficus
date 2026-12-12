#!/usr/bin/env bash
# Build and push ficus-core and ficus-sandbox images to ECR.
#
# Usage: ./scripts/ecr-push-images.sh [--core-only | --sandbox-only] [--tag TAG] [--print-core-image]
# --print-core-image writes the pushed Core image's digest reference to stdout and logs to stderr.
#
# Environment:
#   AWS_REGION       - AWS region (default: us-east-2)
#   ECR_REGISTRY     - ECR registry URL (auto-detected if not set)
#   IMAGE_TAG        - Image tag (default: latest)
#   SKIP_BUILD       - Set to 1 to push without rebuilding

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Parse args
CORE=true
SANDBOX=true
PRINT_CORE_IMAGE=false
TAG="${IMAGE_TAG:-latest}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --core-only)        SANDBOX=false; shift ;;
    --sandbox-only)     CORE=false; shift ;;
    --print-core-image) PRINT_CORE_IMAGE=true; shift ;;
    --tag)              TAG="$2"; shift 2 ;;
    *)                  echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done
if [[ "$PRINT_CORE_IMAGE" == true ]]; then
  if [[ "$CORE" != true ]]; then
    echo 'Error: --print-core-image requires a Core push.' >&2
    exit 1
  fi
  exec 3>&1 1>&2
fi

# Detect registry
REGION="${AWS_REGION:-us-east-2}"
if [[ -z "${ECR_REGISTRY:-}" ]]; then
  ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
  ECR_REGISTRY="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
fi

echo "Registry: $ECR_REGISTRY"
echo "Tag:      $TAG"
echo ""

cd "$REPO_ROOT"

if [[ "$CORE" == "true" ]]; then
  IMAGE="$ECR_REGISTRY/ficus-core:$TAG"
  echo "=== ficus-core ==="
  if [[ "${SKIP_BUILD:-}" != "1" ]]; then
    echo "Building..."
    build_args=(--platform linux/amd64 -t "$IMAGE" -f Dockerfile)
    if [[ "$PRINT_CORE_IMAGE" == true ]]; then
      core_id_file=$(mktemp)
      trap 'rm -f -- "$core_id_file"' EXIT
      build_args+=(--iidfile "$core_id_file")
    fi
    docker build "${build_args[@]}" .
  fi
  if [[ "$PRINT_CORE_IMAGE" == true ]]; then
    if [[ "${SKIP_BUILD:-}" == 1 ]]; then
      selected_id=$(docker image inspect --format '{{.Id}}' "$IMAGE")
    else
      selected_id=$(<"$core_id_file")
    fi
    if [[ ! "$selected_id" =~ ^sha256:[a-f0-9]{64}$ ]]; then
      echo 'Error: the selected Core image does not have a valid local image ID.' >&2
      exit 1
    fi
  fi
  echo "Pushing $IMAGE"
  if [[ "$PRINT_CORE_IMAGE" == true ]]; then
    # Read the digest from this push, not by resolving the mutable tag later.
    # Another publisher could move the tag between the push and a lookup.
    push_output=$(docker push "$IMAGE")
    printf '%s\n' "$push_output"
    core_digest=$(awk -v tag="$TAG:" '$1 == tag && $2 == "digest:" && $4 == "size:" {print $3}' <<< "$push_output")
    if [[ ! "$core_digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
      echo 'Error: the push did not return a unique Core manifest digest for the requested tag.' >&2
      exit 1
    fi
    core_image="$ECR_REGISTRY/ficus-core@$core_digest"
    # Check the image config addressed by the registry manifest (including all
    # Core and migration layers), not the mutable local tag used for the push.
    docker pull --platform linux/amd64 "$core_image"
    if [[ $(docker image inspect --format '{{.Id}}' "$core_image") != "$selected_id" ]]; then
      echo 'Error: the pushed Core manifest does not match the selected build.' >&2
      exit 1
    fi
  else
    docker push "$IMAGE"
  fi
  echo ""
fi

if [[ "$SANDBOX" == "true" ]]; then
  # Both images come from one multi-stage Dockerfile (--target). BuildKit builds
  # and caches the shared `base` stage once, reused across both targets.
  IMAGE="$ECR_REGISTRY/ficus-sandbox:$TAG"
  echo "=== ficus-sandbox (squad) ==="
  if [[ "${SKIP_BUILD:-}" != "1" ]]; then
    echo "Building..."
    docker build --platform linux/amd64 --target squad -t "$IMAGE" -f packages/sandbox-server/Dockerfile .
  fi
  echo "Pushing $IMAGE"
  docker push "$IMAGE"
  echo ""

  AGENT_IMAGE="$ECR_REGISTRY/ficus-sandbox-agent:$TAG"
  echo "=== ficus-sandbox-agent (light) ==="
  if [[ "${SKIP_BUILD:-}" != "1" ]]; then
    echo "Building..."
    docker build --platform linux/amd64 --target agent -t "$AGENT_IMAGE" -f packages/sandbox-server/Dockerfile .
  fi
  echo "Pushing $AGENT_IMAGE"
  docker push "$AGENT_IMAGE"
  echo ""
fi

echo "Done."
if [[ "$PRINT_CORE_IMAGE" == true ]]; then
  printf '%s\n' "$core_image" >&3
fi
