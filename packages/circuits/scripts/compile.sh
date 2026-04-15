#!/usr/bin/env bash
set -euo pipefail
export PATH="${HOME}/.nargo/bin:${PATH}"
cd "$(dirname "$0")/.."
( cd invipay_circuits && nargo compile )
( cd credit_batch && nargo compile )
