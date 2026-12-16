#!/usr/bin/env bash
docker rm -f usage-data-mysql >/dev/null 2>&1 || true
rm -rf "$(cd "$(dirname "$0")" && pwd)/.certs"
