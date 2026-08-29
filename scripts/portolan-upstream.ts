/**
 * Drift check for the portolan port.
 *
 * `src/app/examples/_components/portolan/` follows the algorithm documented in
 * alexwohlbruck/portolan rather than transliterating its Go, so nothing here
 * updates on its own. This reports what has moved upstream since the port was
 * made — on the documents the port follows, on the constants it copied, and on
 * the output contract a future consumer of portolan's own builds would speak —
 * so the drift is visible rather than silent.
 *
 *   npx tsx scripts/portolan-upstream.ts
 *   npx tsx scripts/portolan-upstream.ts --ci     # non-zero exit if anything moved
 *
 * Set PORTOLAN_REPO to an existing checkout to skip the fetch.
 */

import { execFileSync } from "child_process";
import { existsSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/** Keep in step with `UPSTREAM.md`. */
const PIN = {
  sha: "2ba8b357f1dc4347b1dc46307139089e98b0d73b",
  version: "0.3.2",
  plnbLayout: 1,
};

const REMOTE = "https://github.com/alexwohlbruck/portolan";
const NPM_PACKAGE = "@alexwohlbruck/portolan";

/** What each part of the port was followed from. */
const WATCH: Array<{ area: string; ours: string; paths: string[] }> = [
  {
    area: "algorithm the port follows",
    ours: "engine/*.ts",
    paths: [
      "docs/ALGORITHM.md",
      "docs/CENTERLINE.md",
      "docs/BUNDLING.md",
      "docs/LESSONS.md",
      "docs/MODES.md",
    ],
  },
  {
    area: "bundling + centreline constants",
    ours: "engine/support.ts, engine/refine.ts",
    paths: ["internal/bundle", "internal/stages/graph.go", "internal/stages/split.go"],
  },
  {
    area: "line ordering",
    ours: "engine/order.ts",
    paths: ["internal/stages/order.go", "internal/mode"],
  },
  {
    area: "junction fairing + dials",
    ours: "engine/fair.ts",
    paths: ["internal/stages/fair.go", "internal/stages/tuning.go"],
  },
  {
    area: "output contract",
    ours: "engine/network.ts, network-layer.tsx",
    paths: [
      "internal/pipeline/pipeline.go",
      "internal/pipeline/binary.go",
      "clients/npm/src/plnb.ts",
      "clients/npm/src/types.ts",
    ],
  },
];

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function checkout(): string {
  const existing = process.env.PORTOLAN_REPO;
  if (existing && existsSync(join(existing, ".git"))) {
    process.stderr.write(`using PORTOLAN_REPO=${existing}\n`);
    git(existing, ["fetch", "--quiet", "origin", "HEAD"]);
    return existing;
  }
  const dir = join(mkdtempSync(join(tmpdir(), "portolan-")), "repo");
  process.stderr.write(`fetching ${REMOTE} …\n`);
  // enough history to reach the pin without pulling the whole repo
  execFileSync("git", ["clone", "--quiet", "--filter=blob:none", REMOTE, dir], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  return dir;
}

async function publishedVersion(): Promise<string | null> {
  try {
    const response = await fetch(
      `https://registry.npmjs.org/${NPM_PACKAGE.replace("/", "%2F")}`,
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { "dist-tags"?: { latest?: string } };
    return body["dist-tags"]?.latest ?? null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const ci = process.argv.includes("--ci");
  const repo = checkout();

  let head: string;
  try {
    head = git(repo, ["rev-parse", "origin/HEAD"]);
  } catch {
    head = git(repo, ["rev-parse", "HEAD"]);
  }

  if (head === PIN.sha) {
    process.stdout.write(`portolan: up to date at ${PIN.sha.slice(0, 7)}\n`);
  } else {
    process.stdout.write(
      `portolan: pinned ${PIN.sha.slice(0, 7)} → upstream ${head.slice(0, 7)}\n\n`,
    );
  }

  let moved = 0;
  for (const watch of WATCH) {
    const log = git(repo, [
      "log",
      "--oneline",
      "--no-decorate",
      `${PIN.sha}..${head}`,
      "--",
      ...watch.paths,
    ]);
    if (!log) continue;
    moved += log.split("\n").length;
    process.stdout.write(`## ${watch.area}\n   ours: ${watch.ours}\n`);
    for (const line of log.split("\n")) process.stdout.write(`   ${line}\n`);
    process.stdout.write("\n");
  }

  const latest = await publishedVersion();
  if (latest && latest !== PIN.version) {
    moved++;
    process.stdout.write(
      `## published client\n   ${NPM_PACKAGE} ${PIN.version} → ${latest}\n` +
        `   check SUPPORTED_PLNB against the pinned layout version ${PIN.plnbLayout}\n\n`,
    );
  }

  if (moved === 0) {
    process.stdout.write("nothing the port follows has moved.\n");
    return;
  }
  process.stdout.write(
    `${moved} upstream change(s) touch what this port follows.\n` +
      "See src/app/examples/_components/portolan/UPSTREAM.md for how to bring one forward.\n",
  );
  if (ci) process.exitCode = 1;
}

void main();
