#!/usr/bin/env bash
# Moves the whole Better Auth family to one version, for compatibility checks
# in a disposable checkout: it edits package.json and package-lock.json.
#   scripts/use-better-auth.sh 1.7.17
set -euo pipefail
version=${1:?Usage: scripts/use-better-auth.sh <version>}

VERSION=$version node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
for (const name of Object.keys(pkg.devDependencies)) {
  if (name === "better-auth" || name === "auth" || name.startsWith("@better-auth/")) {
    pkg.devDependencies[name] = process.env.VERSION;
  }
}
writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
NODE

# npm needs --force to replace the locked peer graph. npm ls then fails if the
# result still mixes versions.
npm install --ignore-scripts --force --no-audit --no-fund
npm ls better-auth @better-auth/core auth
