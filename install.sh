#!/bin/sh
# Copyright (c) 2026 John Anthony Mariquit <john@mariquit.com>
# SPDX-License-Identifier: Apache-2.0

set -eu

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
  printf '%s\n' 'Installing Truss requires Node.js 24 or later on PATH.' >&2
  exit 1
fi

root=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
exec node "$root/install.ts" "$@"
