#!/usr/bin/env node
// Subscriber side of the engine event bus: on an ocsi-engine-event whose
// engine_version is newer than this repo's pin, bump the pin everywhere it
// is referenced, verify the bump compiles, open (or refresh) a bump PR, and
// enable GitHub auto-merge. When the PR's required checks pass, GitHub merges
// it, semantic-release cuts a patch for this adapter, and the new engine
// reaches npm users — no human in the loop for routine bumps.
//
// The publisher is fire-and-forget: it dispatches and completes, and never
// waits on this repo. This script still keeps the run green on handled
// outcomes: every handled path exits 0, and failures are tracked as issues —
// the durable record. A red run is reserved for infrastructure failures that
// could not even file an issue; GitHub's default notifications email the
// owner then.
//
// Env:
//   ENGINE_VERSION  the event's engine_version (x.y.z; anything else: no-op)
//   ENGINE_NOTE     the full client_payload as JSON (goes into the PR body)
//   REPO            owner/repo of this checkout (from github.repository)
//   GH_TOKEN        ocsi-triager installation token: contents:write,
//                   pull_requests:write, issues:write
//   DRY_RUN=1       do the bump and verification, print the plan, change no
//                   remote state

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const ENGINE_KEY = "opencode-self-improvement";
const BRANCH = "bump/engine-pin";
const MERGE_WAIT_MS = 8 * 60 * 1000; // bounded wait for checks + auto-merge
const POLL_INTERVAL_MS = 15 * 1000;

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function sleep(ms) {
  try {
    execFileSync("sleep", [String(Math.round(ms / 1000))]);
  } catch {
    // A missing sleep command must not kill the run; the poll loop bounds
    // itself with wall-clock time anyway.
  }
}

// Installation tokens must never reach logs or issue bodies.
function sanitize(text) {
  const token = process.env.GH_TOKEN;
  return String(text ?? "").replaceAll(token || "\u0000-no-token\u0000", "***");
}

function compare(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function fileIssue(title, body) {
  // Replays after a failure should not stack duplicate issues. Note:
  // gh --jq prints NOTHING for an empty result set (not "[]"), so compare
  // raw lines instead of parsing JSON.
  const openTitles = sh("gh", [
    "api",
    `repos/${REPO}/issues?state=open&per_page=100`,
    "--jq", ".[].title",
  ])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (openTitles.includes(title)) {
    console.log(`issue "${title}" already open — not filing a duplicate`);
    return;
  }
  const issue = JSON.parse(
    sh("gh", [
      "api", `repos/${REPO}/issues`,
      "-X", "POST",
      "-f", `title=${title}`,
      "-f", `body=${sanitize(body)}`,
      // Dispatch looper's pr-autofix flow right away: the failure ticket
      // needs no human label first. The flow's triage step still gates on
      // spec completeness. Requires the label to exist in this repo.
      "-F", "labels[]=looper:ready",
    ]),
  );
  console.log(`tracked as ${issue.html_url}`);
}

const version = process.env.ENGINE_VERSION || "";
const REPO = process.env.REPO || "";
const dryRun = process.env.DRY_RUN === "1";

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.log(`engine_version "${version}" is not a plain x.y.z — no-op`);
  process.exit(0);
}
if (!REPO.includes("/")) {
  console.log(`REPO "${REPO}" is not owner/repo — no-op`);
  process.exit(0);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
// The pin can appear in more than one section (dependencies plus
// devDependencies is the common shape here). Bump every occurrence, but only
// when they all agree on the same exact version — a split pin is a human
// decision, not a bot's.
const sections = ["dependencies", "devDependencies", "peerDependencies"].filter(
  (s) => typeof pkg[s]?.[ENGINE_KEY] === "string",
);
if (sections.length === 0) {
  console.log("no engine pin in this package — no-op");
  process.exit(0);
}
const pins = sections.map((s) => pkg[s][ENGINE_KEY]);
if (pins.some((p) => !/^\d+\.\d+\.\d+$/.test(p))) {
  console.log(`a pin is not a plain x.y.z (${pins.join(", ")}) — refusing`);
  process.exit(0);
}
if (new Set(pins).size > 1) {
  console.log(
    `engine pinned at differing versions (${sections.map((s) => `${s}=${pkg[s][ENGINE_KEY]}`).join(", ")}) — refusing to guess`,
  );
  process.exit(0);
}
const pinned = pins[0];
if (compare(version, pinned) <= 0) {
  console.log(`pin ${pinned} is not older than event ${version} — no bump`);
  process.exit(0);
}

console.log(`bumping ${ENGINE_KEY} ${pinned} -> ${version} (${sections.join(", ")})`);

// From here on the run can fail (bad bump, broken verification, push or PR
// trouble). Failures become issues; the run stays green.
try {
  // 1. package.json: string replace keeps formatting and key order intact.
  const raw = readFileSync("package.json", "utf8");
  const pinRe = new RegExp(`("${ENGINE_KEY}"\\s*:\\s*")${pinned}(")`, "g");
  const occurrences = raw.match(pinRe)?.length ?? 0;
  if (occurrences !== sections.length) {
    throw new Error(
      `found ${occurrences} pin occurrences for ${sections.length} sections — refusing`,
    );
  }
  writeFileSync("package.json", raw.replaceAll(pinRe, `$1${version}$2`));

  // 2. Docs: tracked markdown carries the pin as `ENGINE@X.Y.Z`. Update
  //    every tracked file that mentions it (manifests are excluded — the
  //    lockfile is regenerated below, package.json just handled).
  const docFiles = sh("git", [
    "grep", "-l", `${ENGINE_KEY}@${pinned}`, "--", "*.md",
  ])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const f of docFiles) {
    const text = readFileSync(f, "utf8");
    writeFileSync(
      f,
      text.replaceAll(`${ENGINE_KEY}@${pinned}`, `${ENGINE_KEY}@${version}`),
    );
    console.log(`updated version ref in ${f}`);
  }

  // 3. Lockfile + compile-level verification. The PR's own CI runs the full
  //    required checks on the pushed head — that is the merge gate.
  sh("npm", ["install", "--package-lock-only"], { stdio: "inherit" });
  sh("npm", ["ci"], { stdio: "inherit" });
  const checkScript = pkg.scripts?.build
    ? "build"
    : pkg.scripts?.typecheck
      ? "typecheck"
      : null;
  let verifyOutput = "";
  if (checkScript) {
    verifyOutput = sh("npm", ["run", checkScript]);
    console.log(verifyOutput.slice(-2000));
  } else {
    console.log("no build/typecheck script — verification limited to npm ci");
  }

  if (dryRun) {
    console.log(
      `DRY_RUN: would push ${BRANCH}, open/refresh the bump PR, and enable auto-merge for ${pinned} -> ${version}`,
    );
    console.log(`DRY_RUN: intended commit: fix: bump engine to ${version}`);
    process.exit(0);
  }

  // 4. Push and open (or refresh) the PR.
  sh("git", ["config", "user.name", "ocsi-triager[bot]"]);
  sh("git", [
    "config",
    "user.email",
    "5502428+ocsi-triager[bot]@users.noreply.github.com",
  ]);
  sh("git", ["checkout", "-B", BRANCH]);
  sh("git", [
    "add",
    "package.json",
    "package-lock.json",
    ...(docFiles.length ? docFiles : []),
  ]);
  sh("git", ["commit", "-m", `fix: bump engine to ${version}`]);
  // The runner preconfigures http.https://github.com/.extraheader with a
  // Bearer header carrying the read-only GITHUB_TOKEN, and that extraheader
  // OUTRANKS credentials embedded in the push URL — a URL-authenticated push
  // still arrives as github-actions[bot] and gets denied. Clear the header
  // first, then authenticate against an explicit URL so the triager token is
  // what GitHub sees.
  try {
    sh("git", [
      "config",
      "--unset-all",
      "http.https://github.com/.extraheader",
    ]);
  } catch {
    // Not set (e.g. local runs) — nothing to clear.
  }
  sh("git", [
    "push",
    "--force",
    `https://x-access-token:${process.env.GH_TOKEN}@github.com/${REPO}.git`,
    BRANCH,
  ]);

  const title = `fix: bump engine to ${version}`;
  let note = "";
  try {
    note = `\n\nEvent payload:\n\`\`\`json\n${JSON.stringify(JSON.parse(process.env.ENGINE_NOTE || "{}"), null, 2)}\n\`\`\``;
  } catch {
    note = `\n\nEvent payload (raw): ${sanitize(process.env.ENGINE_NOTE || "(none)")}`;
  }
  const body =
    `## Engine bump: ${ENGINE_KEY} ${pinned} -> ${version}\n\n` +
    `The core fan-out reported engine ${version}. This PR bumps every version ref and verifies it.\n\n` +
    `- Pin: \`${ENGINE_KEY}\` ${pinned} -> ${version} in ${sections.join(", ")}\n` +
    (docFiles.length
      ? `- Version refs updated in: ${docFiles.map((f) => `\`${f}\``).join(", ")}\n`
      : "") +
    `- Lockfile regenerated (\`npm install --package-lock-only\`)\n` +
    `- Verified: \`npm ci\` + \`npm run ${checkScript ?? "ci"}\` on the runner\n\n` +
    `Auto-merge is enabled: when the required checks pass, GitHub merges this PR ` +
    `and semantic-release cuts a patch for this adapter, so npm users pick up the new engine. ` +
    `A failing check leaves this PR open and the receiver files an issue.\n` +
    `Supersedes any earlier open engine-pin bump on this branch.` +
    note;

  let prNumber;
  const open = JSON.parse(
    sh("gh", ["api", `repos/${REPO}/pulls?state=open&per_page=100`]),
  ).find((p) => p.head?.ref === BRANCH);
  if (open) {
    prNumber = open.number;
    sh("gh", [
      "api",
      `repos/${REPO}/pulls/${open.number}`,
      "-X", "PATCH",
      "-f", `title=${title}`,
      "-f", `body=${body}`,
    ]);
    console.log(`refreshed open PR #${prNumber} for ${BRANCH}`);
  } else {
    const pr = JSON.parse(
      sh("gh", [
        "api",
        `repos/${REPO}/pulls`,
        "-X", "POST",
        "-f", `title=${title}`,
        "-f", `head=${BRANCH}`,
        "-f", "base=main",
        "-f", `body=${body}`,
      ]),
    );
    prNumber = pr.number;
    console.log(`opened PR #${prNumber}: ${pr.html_url}`);
  }

  // 5. Enable auto-merge. GitHub merges as soon as the required checks pass;
  //    on an already-green PR this merges immediately. The repo rulesets
  //    allow merge commits only, so that is the method.
  sh("gh", [
    "pr", "merge", String(prNumber),
    "--repo", REPO,
    "--merge", "--auto",
  ]);
  console.log(`auto-merge enabled for PR #${prNumber} (merge commit, gated on required checks)`);

  // 6. Bounded wait for the outcome so the run's log (and any issue) records
  //    how the bump ended. Best-effort: a polling hiccup must not fail the
  //    run or file a misleading issue — the PR merges on its own anyway.
  try {
    const headSha = JSON.parse(
      sh("gh", ["api", `repos/${REPO}/pulls/${prNumber}`]),
    ).head.sha;
    const deadline = Date.now() + MERGE_WAIT_MS;
    for (;;) {
      const prInfo = JSON.parse(
        sh("gh", [
          "api",
          `repos/${REPO}/pulls/${prNumber}`,
          "--jq", "{state: .state, merged: .merged}",
        ]),
      );
      if (prInfo.merged) {
        console.log(`PR #${prNumber} merged — semantic-release will cut the adapter patch`);
        break;
      }
      if (prInfo.state === "closed") {
        console.log(`PR #${prNumber} closed without merging — needs a human`);
        fileIssue(
          `engine bump to ${version} was closed without merging — needs attention`,
          `The bump PR #${prNumber} was closed without merging.\n\n` +
            `Event payload:\n\`\`\`json\n${sanitize(process.env.ENGINE_NOTE || "{}")}\n\`\`\``,
        );
        break;
      }
      const failedChecks = sh("gh", [
        "api",
        `repos/${REPO}/commits/${headSha}/check-runs?per_page=100`,
        "--jq",
        '[.check_runs[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "neutral" and .conclusion != "skipped" and .name != "Auto-merge") | .name]',
      ]);
      if (failedChecks.trim() !== "[]") {
        console.log(`checks failed on PR #${prNumber}: ${failedChecks}`);
        fileIssue(
          `engine bump to ${version} failed — needs attention`,
          `The fan-out receiver bumped the engine pin to ${version} and opened PR #${prNumber}, ` +
            `but CI failed on the bump head, so auto-merge will not fire.\n\n` +
            `Failing checks: ${failedChecks}\n\n` +
            `The next core release will retry the bump on the same branch.\n\n` +
            `Event payload:\n\`\`\`json\n${sanitize(process.env.ENGINE_NOTE || "{}")}\n\`\`\``,
        );
        break;
      }
      if (Date.now() > deadline) {
        console.log(`PR #${prNumber} still pending at the ${Math.round(MERGE_WAIT_MS / 60000)}m cap — leaving auto-merge in place`);
        break;
      }
      sleep(POLL_INTERVAL_MS);
    }
  } catch (pollErr) {
    console.log(`poll stopped early (${sanitize(pollErr?.message ?? pollErr)}) — PR #${prNumber} keeps its auto-merge`);
  }
} catch (err) {
  const detail = sanitize(err?.message ?? err);
  console.error(`bump failed: ${detail.slice(0, 600)}`);
  try {
    fileIssue(
      `engine bump to ${version} failed — needs attention`,
      `The fan-out receiver tried to bump the engine pin to ${version} and failed. ` +
        `The run stayed green, so this issue is the record.\n\n` +
        `Error:\n\`\`\`\n${detail.slice(-4000)}\n\`\`\`\n\n` +
        `Event payload:\n\`\`\`json\n${sanitize(process.env.ENGINE_NOTE || "{}")}\n\`\`\``,
    );
  } catch (issueErr) {
    // Cannot file the issue either — surface it and let the run go red.
    console.error(`also failed to file the issue: ${sanitize(issueErr?.message ?? issueErr)}`);
    process.exit(1);
  }
  process.exit(0);
}