#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";

const [, , cmd, dir = "/tmp/ci-metrics", ...rest] = process.argv;
const read = (file, fallback = "-") =>
  fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), "utf8").trim() : fallback;
const write = (file, value) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), String(value));
};
const disk = () => execSync("df -h / | awk 'NR==2 {print $3 \" used / \" $4 \" free (\" $5 \")\"}'", { encoding: "utf8" }).trim();
const fmtDur = (s) => `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;

const STAGE_LIST = "fe_install:Frontend Install,s1_lint:Stage 1 - Lint,s2_type:Stage 2 - Type Check,be_install:Backend Install,s3_unit:Stage 3 - Unit Tests,s4_int:Stage 4 - Integration Tests,pw_install:Playwright Install,s5_e2e:Stage 5 - Playwright E2E,s6_build:Stage 6 - Production Build";

function initMetrics() {
  fs.mkdirSync(dir, { recursive: true });
  write("job_start.txt", Math.floor(Date.now() / 1000));
  write("disk_start.txt", disk());
  execSync("df -h / && free -m", { stdio: "inherit" });
}

function runStage(key, cwd, command, { timeoutMin = 0, extraEnv = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const memFile = path.resolve(dir, `${key}_mem.txt`);
  const start = Date.now();
  const res = spawnSync("/usr/bin/time", ["-f", "%M", "-o", memFile, "bash", "-c", command], {
    cwd: path.resolve(cwd),
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
    timeout: timeoutMin > 0 ? timeoutMin * 60_000 : undefined,
  });
  write(`${key}_dur.txt`, Math.round((Date.now() - start) / 1000));
  if (res.error) {
    console.error(`Stage ${key} failed to execute:`, res.error.message || res.error);
    return res.error.code === "ETIMEDOUT" ? 124 : 1;
  }
  return res.status ?? 1;
}

function collectFlake(feDir = "frontendnext") {
  const report = ["playwright-report/results.json", "test-results/results.json"]
    .map((p) => path.join(feDir, p))
    .find((p) => fs.existsSync(p));
  if (!report) {
    write("flake_summary.txt", "N/A — Playwright JSON report not found");
    write("test_counts.txt", "not reported");
    return;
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
}

function resolvePlan(mode = "selective") {
  const ALL = ["lint", "typecheck", "unit", "integration", "e2e", "build"];
  const selected = new Set();
  let files = [], reason = "";

  if (mode === "all") ALL.forEach((l) => selected.add(l));
  else if (mode === "job1") ["lint", "typecheck", "unit"].forEach((l) => selected.add(l));
  else if (mode === "job2") selected.add("integration");
  else if (mode === "job3") ["e2e", "build"].forEach((l) => selected.add(l));
  else if (process.env.FORCE_ALL === "true") {
    ALL.forEach((l) => selected.add(l));
    reason = "force_all=true";
  } else {
    const map = JSON.parse(fs.readFileSync("test-selection-map.json", "utf8"));
    const toRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.+/)?").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*")}$`);
    const any = (f, list = []) => list.some((p) => toRe(p).test(f));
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
  const needFe = mode === "all" || mode === "job1" || (mode === "selective" && (has("lint") || has("typecheck") || has("e2e") || has("build")));
  const needBe = mode === "all" || mode === "job1" || (mode === "selective" && (has("unit") || has("integration") || has("e2e")));
  const flags = Object.fromEntries([...ALL.map((l) => [`run_${l}`, has(l)]), ["need_frontend", needFe], ["need_backend", needBe]]);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(flags).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  }
  if (reason) {
    write("selection_reason.txt", reason);
    write("changed_files_count.txt", files.length);
    write("selected_layers.txt", ALL.filter(has).join(", ") || "none");
    console.log("Selection:", reason, "| Layers:", read("selected_layers.txt"));
  }
  return flags;
}

function writeSummary(title, stagesArg = STAGE_LIST) {
  write("disk_before_cleanup.txt", disk());
  execSync("rm -rf /tmp/mongo-mem-* frontendnext/.next-e2e frontendnext/test-results frontendnext/playwright-report", { stdio: "inherit" });
  const diskFinal = disk();
  const now = Math.floor(Date.now() / 1000);
  const jobSec = now - Number(read("job_start.txt", now));
  let stageSec = 0, slowName = "-", slowSec = 0;

  const selReason = read("selection_reason.txt", "");
  const selLayers = new Set(read("selected_layers.txt", "").split(",").map((s) => s.trim()).filter(Boolean));
  const stageLayer = { s1_lint: "lint", s2_type: "typecheck", s3_unit: "unit", s4_int: "integration", pw_install: "e2e", s5_e2e: "e2e", s6_build: "build" };
  const isSkipped = (key) => {
    if (!selReason) return false;
    if (key === "fe_install") return !["lint", "typecheck", "e2e", "build"].some((l) => selLayers.has(l));
    if (key === "be_install") return !["unit", "integration", "e2e"].some((l) => selLayers.has(l));
    return stageLayer[key] ? !selLayers.has(stageLayer[key]) : false;
  };

  const rows = stagesArg.split(",").filter(Boolean).map((item) => {
    const [key, label] = item.split(":");
    const rawDur = read(`${key}_dur.txt`, "");
    const kb = Number(read(`${key}_mem.txt`, "0"));
    if (rawDur) {
      const d = Number(rawDur);
      stageSec += d;
      if (d > slowSec) { slowSec = d; slowName = label; }
    }
    const dur = rawDur ? `${rawDur}s` : (isSkipped(key) ? "SKIPPED" : "-");
    const mem = kb > 0 ? `${(kb / 1024).toFixed(1)} MB` : "-";
    return `| ${label} | ${dur} | ${mem} |`;
  });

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
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

if (cmd === "init") initMetrics();
else if (cmd === "disk") write(`${rest[0]}.txt`, disk());
else if (cmd === "run") process.exit(runStage(rest[0], rest[1], rest.slice(2).join(" "), { timeoutMin: Number(process.env.CI_STAGE_TIMEOUT_MIN || 0) }));
else if (cmd === "flake") collectFlake(rest[0]);
else if (cmd === "select" || cmd === "plan") resolvePlan(rest[0] || "selective");
else if (cmd === "summary") writeSummary(rest[0], rest[1]);
else if (cmd === "pipeline") {
  const mode = rest[0] || "all";
  const dl = process.env.DOWNLOAD_BUNDLE || "";
  const ul = process.env.UPLOAD_BUNDLE || "";
  const title = process.env.SUMMARY_TITLE || "";
  const conc = process.env.UNIT_CONCURRENCY || "1";
  let exitCode = 0;
  const step = (name, key, cwd, command, opts) => {
    if (exitCode !== 0) return;
    console.log(`::group::${name}`);
    exitCode = runStage(key, cwd, command, opts);
    console.log("::endgroup::");
  };

  try {
    if (dl) execSync(`tar -xf "${dl}.tar" && rm -f "${dl}.tar"`, { stdio: "inherit" });
    else initMetrics();

    const flags = resolvePlan(mode);
    if (flags.need_frontend) step("Frontend Install", "fe_install", "frontendnext", "npm ci --no-audit --no-fund");
    if (flags.run_lint) step("Stage 1 - Lint", "s1_lint", "frontendnext", "npm run lint:ci", { timeoutMin: 3 });
    if (flags.run_typecheck) step("Stage 2 - Type Check", "s2_type", "frontendnext", "npx next typegen && npx tsc --noEmit", { timeoutMin: 3, extraEnv: { NEXT_PUBLIC_API_BASE: "http://localhost:5000" } });
    if (flags.need_backend) step("Backend Install", "be_install", "backend", "npm ci --no-audit --no-fund");
    if (flags.run_unit) step("Stage 3 - Unit Tests", "s3_unit", "backend", `node --test --test-concurrency=${conc} --test-skip-pattern=live test/*.test.js`, { timeoutMin: 5, extraEnv: { NODE_ENV: "test" } });

    if (flags.run_integration) {
      try {
        step("Stage 4 - Integration Tests", "s4_int", "backend", "npm run test:integration", { timeoutMin: 8, extraEnv: { NODE_ENV: "test" } });
      } finally {
        write("disk_after_integration.txt", disk());
        execSync("rm -rf /tmp/mongo-mem-* backend/reports", { stdio: "inherit" });
      }
    }

    if (flags.run_e2e) {
      step("Playwright Install", "pw_install", "frontendnext", "npx playwright install --with-deps chromium");
      try {
        step("Stage 5 - Playwright E2E", "s5_e2e", "frontendnext", "npm run test:e2e:ci", {
          timeoutMin: 10,
          extraEnv: { AUTH_LOGIN_ATTEMPT_LIMIT_MAX_PER_EMAIL: "10000", AUTH_LOGIN_ATTEMPT_LIMIT_MAX_PER_IP: "10000" },
        });
      } finally {
        write("disk_after_e2e.txt", disk());
        collectFlake("frontendnext");
        execSync("rm -rf /tmp/mongo-mem-* frontendnext/.next-e2e", { stdio: "inherit" });
      }
    }

    if (flags.run_build) step("Stage 6 - Production Build", "s6_build", "frontendnext", "npm run build", { timeoutMin: 5, extraEnv: { NEXT_PUBLIC_API_BASE: "http://localhost:5000" } });

    if (exitCode === 0 && ul) {
      const paths = ["backend/node_modules", "frontendnext/node_modules", "frontendnext/.next", dir].filter((p) => fs.existsSync(p));
      execSync(`tar -cf "${ul}.tar" ${paths.map((p) => `"${p}"`).join(" ")}`, { stdio: "inherit" });
    }
  } finally {
    if (title) writeSummary(title);
  }
  process.exit(exitCode);
} else {
  console.error(`Unknown ci-helper command: ${cmd}`);
  process.exit(1);
}
