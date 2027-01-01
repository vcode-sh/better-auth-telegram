// Type-checks the TypeScript samples in README.md and docs/ against dist/, so
// an API change that breaks a documented sample fails here. Run `npm run build`
// first. Errors name the Markdown file and line.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

const project = "test-d/docs";
const samples = `${project}/samples`;
// The API reference shows signatures, not programs.
const pages = [
  "README.md",
  ...readdirSync("docs").map((page) => `docs/${page}`),
].filter((page) => page.endsWith(".md") && page !== "docs/api-reference.md");

const origins = new Map();
rmSync(samples, { recursive: true, force: true });
mkdirSync(samples);
try {
  for (const page of pages) {
    const markdown = readFileSync(page, "utf8");
    for (const { groups, index } of markdown.matchAll(
      /^```(?<language>tsx?)\n(?<code>[\s\S]*?)^```$/gmu
    )) {
      const file = `sample-${origins.size + 1}.${groups.language}`;
      origins.set(file, {
        page,
        line: markdown.slice(0, index).split("\n").length,
      });
      // `export {}` keeps samples without imports from sharing one scope.
      writeFileSync(`${samples}/${file}`, `${groups.code}\nexport {};\n`);
    }
  }
  const { status, stdout } = spawnSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "-p", project, "--pretty", "false"],
    { encoding: "utf8" }
  );
  process.stdout.write(
    stdout.replaceAll(
      /^.*?(?<file>sample-\d+\.tsx?)\((?<line>\d+),/gmu,
      (_match, file, line) => {
        const origin = origins.get(file);
        return `${origin.page}:${origin.line + Number(line)} (`;
      }
    )
  );
  if (status === 0) {
    console.log(`Checked ${origins.size} samples on ${pages.length} pages.`);
  }
  process.exitCode = status ?? 1;
} finally {
  rmSync(samples, { recursive: true, force: true });
}
