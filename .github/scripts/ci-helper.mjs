#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";

const [, , cmd, dir = "/tmp/ci-metrics", ...rest] = process.argv;
const read = (file, fallback = "-") =>
  fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), "utf8").trim() : fallback;
const write = (file, value) => fs.writeFileSync(path.join(dir, file), String(value));
const disk = () => execSync("df -h / | awk 'NR==2 {print $3 \" used / \" $4 \" free (\" $5 \")\"}'", { encoding: "utf8" }).trim();
const fmtDur = (s) => `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;

if (cmd === "init") {
  fs.mkdirSync(dir, { recursive: true });
  write("job_start.txt", Math.floor(Date.now() / 1000));
  write("disk_start.txt", disk());
  execSync("df -h / && free -m", { stdio: "inherit" });
} else if (cmd === "disk") {
  write(`${rest[0]}.txt`, disk());
} else if (cmd === "run") {
  const [key, cwd, ...commandParts] = rest;
  fs.mkdirSync(dir, { recursive: true });
  const memFile = path.resolve(dir, `${key}_mem.txt`);
  const start = Date.now();
  const res = spawnSync("/usr/bin/time", ["-f", "%M", "-o", memFile, "bash", "-c", commandParts.join(" ")], {
    cwd: path.resolve(cwd),
    stdio: "inherit",
  });
  write(`${key}_dur.txt`, Math.round((Date.now() - start) / 1000));
  process.exit(res.status ?? 1);
} else if (cmd === "flake") {
  const feDir = rest[0] || "frontendnext";
  const report = ["playwright-report/results.json", "test-results/results.json"]
    .map((p) => path.join(feDir, p))
    .find((p) => fs.existsSync(p));
  if (!report) {
    write("flake_summary.txt", "N/A — Playwright JSON report not found");
    write("test_counts.txt", "not reported");
    process.exit(0);
  }
  const data = JSON.parse(fs.readFileSync(report, "utf8"));
  let passed = 0, flaky = 0, failed = 0, skipped = 0;
  const walk = (suites = []) => {
    for (const s of suites) {
      for (const spec of s.specs || []) {
        for (const t of spec.tests || []) {
          const r = t.results || [];
          if (r.some((x) => x.status === "unexpected")) failed++;
          else if (r.length > 1 && r[r.length - 1].status === "passed") flaky++;
          else if (t.status === "expected") passed++;
          else if (t.status === "skipped") skipped++;
        }
      }
      walk(s.suites);
    }
  };
  walk(data.suites);
  const total = passed + flaky + failed + skipped;
  const rate = total > 0 ? ((flaky / total) * 100).toFixed(2) : "0.00";
  write("flake_summary.txt", `${rate}% (${flaky} flaky / ${total} test executions)`);
  write("test_counts.txt", `${passed} passed · ${failed} failed · ${skipped} skipped · ${flaky} flaky`);
} else if (cmd === "select") {
  const ALL = ["lint", "typecheck", "unit", "integration", "e2e", "build"];
  const map = JSON.parse(fs.readFileSync("test-selection-map.json", "utf8"));
  const toRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.+/)?").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*")}$`);
  const any = (f, list = []) => list.some((p) => toRe(p).test(f));
  const selected = new Set();
  let files = [], reason = "";

  if (process.env.FORCE_ALL === "true") {
    ALL.forEach((l) => selected.add(l));
    reason = "force_all=true";
  } else {
    const ref = (process.env.DIFF_REF || "HEAD~1").trim();
    try {
      const out = execSync(`git diff --name-only ${ref}...HEAD`, { encoding: "utf8" }).trim();
      files = out ? out.split(/\r?\n/).filter(Boolean) : [];
    } catch {
      try {
        const out = execSync("git diff --name-only HEAD~1..HEAD", { encoding: "utf8" }).trim();
        files = out ? out.split(/\r?\n/).filter(Boolean) : [];
      } catch {
        ALL.forEach((l) => selected.add(l));
        reason = "Unable to compute git diff; running all layers safely";
      }
    }
    if (!reason && files.length === 0) reason = `No changed files vs ${ref}; skipping layers`;
    else if (!reason) {
      for (const f of files) {
        if (any(f, map.fullRunTriggers)) { ALL.forEach((l) => selected.add(l)); reason = `Full-run trigger: ${f}`; break; }
        if (any(f, map.ignorePatterns)) continue;
        const rule = (map.graph || []).find((n) => any(f, n.paths));
        if (rule) rule.layers.forEach((l) => selected.add(l));
        else { ALL.forEach((l) => selected.add(l)); reason = `Unmapped file: ${f}; running all layers`; break; }
      }
      if (!reason) reason = `Mapped ${files.length} changed file(s) via test-selection-map.json`;
    }
  }

  const has = (l) => selected.has(l);
  const out = [
    ...ALL.map((l) => `run_${l}=${has(l)}`),
    `need_frontend=${has("lint") || has("typecheck") || has("e2e") || has("build")}`,
    `need_backend=${has("unit") || has("integration") || has("e2e")}`,
  ].join("\n") + "\n";
  fs.appendFileSync(process.env.GITHUB_OUTPUT, out);
  write("selection_reason.txt", reason);
  write("changed_files_count.txt", files.length);
  write("selected_layers.txt", ALL.filter(has).join(", ") || "none");
  console.log("Selection:", reason, "| Layers:", read("selected_layers.txt"));
} else if (cmd === "summary") {
  const [title, stagesArg = ""] = rest;
  write("disk_before_cleanup.txt", disk());
  execSync("rm -rf /tmp/mongo-mem-* frontendnext/.next-e2e frontendnext/test-results frontendnext/playwright-report", { stdio: "inherit" });
  const diskFinal = disk();
  const now = Math.floor(Date.now() / 1000);
  const jobSec = now - Number(read("job_start.txt", now));
  let stageSec = 0, slowName = "-", slowSec = 0;

  const rows = stagesArg.split(",").filter(Boolean).map((item) => {
    const [key, label] = item.split(":");
    const rawDur = read(`${key}_dur.txt`, "");
    const kb = Number(read(`${key}_mem.txt`, "0"));
    if (rawDur) {
      const d = Number(rawDur);
      stageSec += d;
      if (d > slowSec) { slowSec = d; slowName = label; }
    }
    const dur = rawDur ? `${rawDur}s` : (read("selection_reason.txt", "") ? "SKIPPED" : "-");
    const mem = kb > 0 ? `${(kb / 1024).toFixed(1)} MB` : "-";
    return `| ${label} | ${dur} | ${mem} |`;
  });

  const selReason = read("selection_reason.txt", "");
  const lines = [
    `## ${title}`,
    `* **Benchmark Run:** \`${process.env.BENCHMARK_RUN || "run-1"}\` | **Run Attempt:** \`#${process.env.GITHUB_RUN_ATTEMPT || "1"}\``,
    ...(selReason ? [`* **Selection:** ${selReason} (\`${read("selected_layers.txt")}\`, ${read("changed_files_count.txt", "0")} files)`] : []),
    `* **Measured time:** ${fmtDur(jobSec)} | **Stage sum:** ${fmtDur(stageSec)} | **Slowest:** ${slowName} (${slowSec}s)`,
    "", "| Stage | Duration | Peak RSS |", "| :--- | :--- | :--- |", ...rows, "",
    "### Disk Snapshots (14 GB Limit)",
    `* **Initial:** ${read("disk_start.txt")} | **After Integration:** ${read("disk_after_integration.txt")} | **After E2E:** ${read("disk_after_e2e.txt")} | **Pre-Cleanup:** ${read("disk_before_cleanup.txt")} | **Final:** ${diskFinal}`,
    "", "### Test Reliability",
    `* **Playwright E2E counts:** ${read("test_counts.txt", "Not reached")}`,
    `* **Playwright flake rate:** ${read("flake_summary.txt", "Not reached")}`,
    "",
  ];
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  fs.rmSync(dir, { recursive: true, force: true });
} else {
  console.error(`Unknown ci-helper command: ${cmd}`);
  process.exit(1);
}
