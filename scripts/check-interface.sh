#!/usr/bin/env bash
# OPS-18/OPS-47: Contract ABI/interface diff check.
#
# Generates a JSON interface spec from compiled contract WASM and diffs it
# against committed baselines. Fails with a clear diff when a public interface
# (function signatures or event schemas) changes.
#
# Usage:
#   scripts/check-interface.sh                  # verify interfaces + stream bindings
#   scripts/check-interface.sh --update         # regenerate committed baselines
#   scripts/check-interface.sh --check-bindings # verify SDK bindings only
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPDATE=0
CHECK_BINDINGS_ONLY=0
if [[ "${1:-}" == "--update" ]]; then
  UPDATE=1
elif [[ "${1:-}" == "--check-bindings" ]]; then
  CHECK_BINDINGS_ONLY=1
fi

if ! command -v stellar >/dev/null 2>&1; then
  echo "error: 'stellar' CLI not found; install the Stellar CLI to run the interface check" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

check_bindings() {
  local contract="$1"
  local baseline="$2"
  local bindings_dir="$3"
  local out_dir="${TMP_DIR}/${contract}-bindings"

  if [[ ! -d "${bindings_dir}" ]]; then
    echo "note: no committed bindings for ${contract} at ${bindings_dir}; skipping bindings drift check"
    return 0
  fi

  mkdir -p "${out_dir}"
  stellar contract bindings typescript \
    --output-dir "${out_dir}/bindings" \
    --overwrite \
    < "${baseline}" >/dev/null

  if diff -ru "${bindings_dir}" "${out_dir}/bindings" >"${out_dir}/bindings-diff.txt"; then
    echo "SDK bindings match committed ${contract} interface.json."
    return 0
  fi

  echo "" >&2
  echo "========================================================================" >&2
  echo " SDK BINDINGS DRIFT DETECTED (${contract})" >&2
  echo "========================================================================" >&2
  echo "The committed SDK bindings at ${bindings_dir} do not match ${baseline}." >&2
  echo "" >&2
  cat "${out_dir}/bindings-diff.txt" >&2
  echo "" >&2
  echo "Regenerate bindings from the committed interface.json and commit the result." >&2
  exit 1
}

check_contract() {
  local contract="$1"
  local wasm="$2"
  local contract_dir="${ROOT_DIR}/contracts/${contract}"
  local baseline="${contract_dir}/interface.json"
  local bindings_dir="${contract_dir}/bindings"
  local generated="${TMP_DIR}/${contract}.interface.json"

  if [[ "${CHECK_BINDINGS_ONLY}" -eq 1 ]]; then
    if [[ -f "${baseline}" ]]; then
      check_bindings "${contract}" "${baseline}" "${bindings_dir}"
    else
      echo "note: no ${contract} interface baseline; skipping bindings check"
    fi
    return 0
  fi

  if [[ ! -f "${wasm}" ]]; then
    echo "error: compiled WASM not found at ${wasm}" >&2
    echo "       build contracts first (e.g. 'stellar contract build')" >&2
    exit 1
  fi

  stellar contract bindings json --wasm "${wasm}" --output "${generated}" >/dev/null

  if [[ "${UPDATE}" -eq 1 ]]; then
    cp "${generated}" "${baseline}"
    echo "Updated interface baseline: ${baseline}"
    return 0
  fi

  if [[ ! -f "${baseline}" ]]; then
    echo "error: interface baseline not found at ${baseline}" >&2
    echo "       run 'scripts/check-interface.sh --update' to create it" >&2
    exit 1
  fi

  if diff -u "${baseline}" "${generated}" >"${TMP_DIR}/${contract}-diff.txt"; then
    echo "Contract interface matches committed baseline (${contract})."
    check_bindings "${contract}" "${baseline}" "${bindings_dir}"
    return 0
  fi

  echo "" >&2
  echo "========================================================================" >&2
  echo " CONTRACT INTERFACE CHANGED (${contract})" >&2
  echo "========================================================================" >&2
  echo "The public interface of ${contract} differs from ${baseline}." >&2
  echo "This is a breaking change for clients unless intentional." >&2
  echo "" >&2
  cat "${TMP_DIR}/${contract}-diff.txt" >&2
  echo "" >&2
  echo "If intentional, update the baseline and commit it:" >&2
  echo "    scripts/check-interface.sh --update" >&2
  echo "    git add contracts/${contract}/interface.json" >&2
  echo "" >&2
  exit 1
}

check_contract "stream" "${ROOT_DIR}/target/wasm32-unknown-unknown/release/paystream_stream.wasm"

TOKEN_WASM="${ROOT_DIR}/target/wasm32-unknown-unknown/release/paystream_token.wasm"
TOKEN_BASELINE="${ROOT_DIR}/contracts/token/interface.json"
if [[ "${CHECK_BINDINGS_ONLY}" -eq 1 ]]; then
  if [[ -f "${TOKEN_BASELINE}" ]]; then
    check_bindings "token" "${TOKEN_BASELINE}" "${ROOT_DIR}/contracts/token/bindings"
  else
    echo "note: no token interface baseline; skipping token bindings check"
  fi
elif [[ "${UPDATE}" -eq 1 ]]; then
  if [[ -f "${TOKEN_WASM}" ]]; then
    check_contract "token" "${TOKEN_WASM}"
  else
    echo "note: no token WASM found; skipping token baseline update"
  fi
elif [[ -f "${TOKEN_BASELINE}" ]]; then
  if [[ -f "${TOKEN_WASM}" ]]; then
    check_contract "token" "${TOKEN_WASM}"
  else
    echo "note: token baseline exists but token WASM not built; skipping token interface check"
  fi
else
  echo "note: no token interface baseline committed; skipping token interface check"
fi