import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// State management
// ---------------------------------------------------------------------------

const stateByCwd = new Map();

function getState(cwd) {
  let state = stateByCwd.get(cwd);
  if (!state) {
    state = loadState(cwd);
    stateByCwd.set(cwd, state);
  }
  return state;
}

function emptyState() {
  return {
    name: null,
    metricName: "metric",
    metricUnit: "",
    bestDirection: "lower",
    currentSegment: 0,
    results: [],
    secondaryMetrics: [],
    lastRunChecks: null,
    maxExperiments: null,
    confidence: null
  };
}

function loadState(cwd) {
  const workDir = resolveWorkDir(cwd);
  const jsonlPath = path.join(workDir, "autoresearch.jsonl");
  const state = emptyState();

  if (!fs.existsSync(jsonlPath)) {
    state.maxExperiments = readMaxExperiments(cwd);
    return state;
  }

  const lines = fs.readFileSync(jsonlPath, "utf8").split("\n").filter(Boolean);
  let segment = -1;

  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    if (parsed.type === "config") {
      segment += 1;
      state.currentSegment = segment;
      state.name = parsed.name ?? state.name;
      state.metricName = parsed.metricName ?? state.metricName;
      state.metricUnit = parsed.metricUnit ?? state.metricUnit;
      state.bestDirection = parsed.bestDirection === "higher" ? "higher" : "lower";
      continue;
    }

    if (typeof parsed.metric === "number") {
      const result = {
        commit: String(parsed.commit ?? "").slice(0, 7),
        metric: parsed.metric,
        metrics: parsed.metrics && typeof parsed.metrics === "object" ? parsed.metrics : {},
        status: parsed.status ?? "discard",
        description: parsed.description ?? "",
        timestamp: parsed.timestamp ?? Date.now(),
        segment: typeof parsed.segment === "number" ? parsed.segment : Math.max(segment, 0),
        confidence: parsed.confidence ?? null
      };
      state.results.push(result);
      for (const name of Object.keys(result.metrics)) {
        if (!state.secondaryMetrics.find((entry) => entry.name === name)) {
          state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
        }
      }
    }
  }

  if (state.results.length > 0) {
    state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  }
  state.maxExperiments = readMaxExperiments(cwd);

  return state;
}

// ---------------------------------------------------------------------------
// Metric helpers
// ---------------------------------------------------------------------------

function inferMetricUnit(name) {
  if (name.endsWith("_us") || name.includes("us")) return "us";
  if (name.endsWith("_µs") || name.includes("µs")) return "µs";
  if (name.endsWith("_ms") || name.includes("ms")) return "ms";
  if (name.endsWith("_s") || name.includes("sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function parseMetricLines(output) {
  const metrics = new Map();
  const regex = /^METRIC\s+([\w.µ]+)=(\S+)\s*$/gm;
  let match;
  while ((match = regex.exec(output)) !== null) {
    const name = match[1];
    if (DENIED_METRIC_NAMES.has(name)) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) {
      metrics.set(name, value);
    }
  }
  return metrics;
}

function currentResults(results, segment) {
  return results.filter((entry) => entry.segment === segment);
}

function baselineMetric(state) {
  const current = currentResults(state.results, state.currentSegment);
  return current.length > 0 ? current[0].metric : null;
}

function findBaselineSecondary(results, segment, knownMetrics) {
  const cur = currentResults(results, segment);
  const base = cur.length > 0 ? { ...(cur[0].metrics ?? {}) } : {};
  if (knownMetrics) {
    for (const sm of knownMetrics) {
      if (base[sm.name] === undefined) {
        for (const r of cur) {
          const val = (r.metrics ?? {})[sm.name];
          if (val !== undefined) {
            base[sm.name] = val;
            break;
          }
        }
      }
    }
  }
  return base;
}

function formatNum(value, unit) {
  if (value === null || value === undefined) return "\u2014";
  const suffix = unit || "";
  const options = Number.isInteger(value)
    ? { maximumFractionDigits: 0 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return `${new Intl.NumberFormat("en-US", options).format(value)}${suffix}`;
}

function isBetter(current, best, direction) {
  return direction === "lower" ? current < best : current > best;
}

// ---------------------------------------------------------------------------
// Confidence scoring (MAD-based)
// ---------------------------------------------------------------------------

function sortedMedian(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function computeConfidence(results, segment, direction) {
  const cur = currentResults(results, segment).filter((r) => r.metric > 0);
  if (cur.length < 3) return null;

  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const deviations = values.map((v) => Math.abs(v - median));
  const mad = sortedMedian(deviations);

  if (mad === 0) return null;

  const baseline = cur.length > 0 ? cur[0].metric : null;
  if (baseline === null) return null;

  let bestKept = null;
  for (const r of cur) {
    if (r.status === "keep" && r.metric > 0) {
      if (bestKept === null || isBetter(r.metric, bestKept, direction)) {
        bestKept = r.metric;
      }
    }
  }
  if (bestKept === null || bestKept === baseline) return null;

  return Math.abs(bestKept - baseline) / mad;
}

// ---------------------------------------------------------------------------
// Config file support
// ---------------------------------------------------------------------------

function readConfig(cwd) {
  try {
    const configPath = path.join(cwd, "autoresearch.config.json");
    if (!fs.existsSync(configPath)) return {};
    return JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch {
    return {};
  }
}

function readMaxExperiments(cwd) {
  const config = readConfig(cwd);
  return (typeof config.maxIterations === "number" && config.maxIterations > 0)
    ? Math.floor(config.maxIterations)
    : null;
}

function resolveWorkDir(ctxCwd) {
  const config = readConfig(ctxCwd);
  if (!config.workingDir) return ctxCwd;
  return path.isAbsolute(config.workingDir)
    ? config.workingDir
    : path.resolve(ctxCwd, config.workingDir);
}

function validateWorkDir(ctxCwd) {
  const workDir = resolveWorkDir(ctxCwd);
  if (workDir === ctxCwd) return null;
  try {
    const stat = fs.statSync(workDir);
    if (!stat.isDirectory()) {
      return `workingDir "${workDir}" (from autoresearch.config.json) is not a directory.`;
    }
  } catch {
    return `workingDir "${workDir}" (from autoresearch.config.json) does not exist.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// autoresearch.sh guard
// ---------------------------------------------------------------------------

function isAutoresearchShCommand(command) {
  let cmd = command.trim();
  // Strip leading env variable assignments
  cmd = cmd.replace(/^(?:\w+=\S*\s+)+/, "");
  // Strip known harmless command wrappers
  let prev;
  do {
    prev = cmd;
    cmd = cmd.replace(/^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/, "");
  } while (cmd !== prev);
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\.\/|\/[\w/.-]*\/)?autoresearch\.sh(?:\s|$)/.test(cmd);
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

function trimOutput(text, maxLines = 80) {
  return String(text || "").split("\n").slice(-maxLines).join("\n").trim();
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function appendJsonl(cwd, record) {
  const workDir = resolveWorkDir(cwd);
  const jsonlPath = path.join(workDir, "autoresearch.jsonl");
  ensureDir(jsonlPath);
  fs.appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`);
}

function runProcess(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let killed = false;
    let finished = false;

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!finished) child.kill("SIGKILL");
      }, 1000).unref();
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("close", (code, signal) => {
      finished = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        killed,
        stdout,
        stderr
      });
    });
  });
}

async function commitKeep(workDir, description, metricName, metric, metrics) {
  const resultData = { status: "keep", [metricName || "metric"]: metric, ...metrics };
  const commitMessage = `${description}\n\nResult: ${JSON.stringify(resultData)}`;
  const shell = `git add -A && git diff --cached --quiet && echo "NOTHING_TO_COMMIT" || git commit -m ${JSON.stringify(commitMessage)}`;
  const result = await runProcess(shell, workDir, 10000);
  const output = `${result.stdout}\n${result.stderr}`.trim();

  if (output.includes("NOTHING_TO_COMMIT")) {
    return { summary: "Git: nothing to commit", commit: null };
  }

  if (result.code !== 0) {
    return { summary: `Git commit failed: ${trimOutput(output, 20)}`, commit: null };
  }

  const shaResult = await runProcess("git rev-parse --short=7 HEAD", workDir, 5000);
  const commit = trimOutput(shaResult.stdout, 5).split("\n").pop() || null;
  return { summary: `Git: committed${commit ? ` ${commit}` : ""}`, commit };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "autoresearch",
  version: "0.1.0"
});

// ---------------------------------------------------------------------------
// init_experiment
// ---------------------------------------------------------------------------

server.registerTool(
  "init_experiment",
  {
    title: "Init Experiment",
    description: "Initialize an autoresearch session and write a config header to autoresearch.jsonl.",
    inputSchema: {
      cwd: z.string(),
      name: z.string(),
      metric_name: z.string(),
      metric_unit: z.string().optional(),
      direction: z.enum(["lower", "higher"]).optional()
    }
  },
  async ({ cwd, name, metric_name, metric_unit, direction }) => {
    const workDirError = validateWorkDir(cwd);
    if (workDirError) {
      return { content: [{ type: "text", text: workDirError }] };
    }
    const workDir = resolveWorkDir(cwd);
    const state = getState(cwd);
    const isReinit = state.results.length > 0 || fs.existsSync(path.join(workDir, "autoresearch.jsonl"));

    state.name = name;
    state.metricName = metric_name;
    state.metricUnit = metric_unit ?? "";
    state.bestDirection = direction ?? "lower";
    if (isReinit) {
      state.currentSegment += 1;
    }
    state.results = [];
    state.secondaryMetrics = [];
    state.lastRunChecks = null;
    state.confidence = null;
    state.maxExperiments = readMaxExperiments(cwd);

    const configRecord = {
      type: "config",
      name: state.name,
      metricName: state.metricName,
      metricUnit: state.metricUnit,
      bestDirection: state.bestDirection
    };

    const jsonlPath = path.join(workDir, "autoresearch.jsonl");
    ensureDir(jsonlPath);
    if (isReinit) {
      fs.appendFileSync(jsonlPath, JSON.stringify(configRecord) + "\n");
    } else {
      fs.writeFileSync(jsonlPath, JSON.stringify(configRecord) + "\n");
    }

    const reinitNote = isReinit ? " (re-initialized -- previous results archived, new baseline needed)" : "";
    const limitNote = state.maxExperiments !== null ? `\nMax iterations: ${state.maxExperiments} (from autoresearch.config.json)` : "";
    const workDirNote = workDir !== cwd ? `\nWorking directory: ${workDir}` : "";

    return {
      content: [
        {
          type: "text",
          text: `Initialized "${name}"${reinitNote}\nMetric: ${metric_name} (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)${limitNote}${workDirNote}\nConfig written to autoresearch.jsonl. Now run the baseline with run_experiment.`
        }
      ]
    };
  }
);

// ---------------------------------------------------------------------------
// run_experiment
// ---------------------------------------------------------------------------

server.registerTool(
  "run_experiment",
  {
    title: "Run Experiment",
    description: "Run a benchmark command, time it, capture output, parse METRIC lines, and optionally run autoresearch.checks.sh.",
    inputSchema: {
      cwd: z.string(),
      command: z.string(),
      timeout_seconds: z.number().optional(),
      checks_timeout_seconds: z.number().optional()
    }
  },
  async ({ cwd, command, timeout_seconds, checks_timeout_seconds }) => {
    const workDirError = validateWorkDir(cwd);
    if (workDirError) {
      return { content: [{ type: "text", text: workDirError }] };
    }
    const workDir = resolveWorkDir(cwd);
    const state = getState(cwd);

    // Block if max experiments reached
    if (state.maxExperiments !== null) {
      const segCount = currentResults(state.results, state.currentSegment).length;
      if (segCount >= state.maxExperiments) {
        return {
          content: [{ type: "text", text: `Maximum experiments reached (${state.maxExperiments}). Call init_experiment to start a new segment.` }]
        };
      }
    }

    // Guard: if autoresearch.sh exists, only allow running it
    const autoresearchShPath = path.join(workDir, "autoresearch.sh");
    if (fs.existsSync(autoresearchShPath) && !isAutoresearchShCommand(command)) {
      return {
        content: [{
          type: "text",
          text: `autoresearch.sh exists -- you must run it instead of a custom command.\nYour command: ${command}\nUse: run_experiment({ command: "./autoresearch.sh" })`
        }]
      };
    }

    const started = Date.now();
    const result = await runProcess(command, workDir, (timeout_seconds ?? 600) * 1000);
    const durationSeconds = (Date.now() - started) / 1000;
    const benchmarkPassed = result.code === 0 && !result.killed;

    let checksPass = null;
    let checksTimedOut = false;
    let checksDuration = 0;
    let checksOutput = "";
    const checksPath = path.join(workDir, "autoresearch.checks.sh");

    if (benchmarkPassed && fs.existsSync(checksPath)) {
      const checksStarted = Date.now();
      const checks = await runProcess(`bash ${JSON.stringify(checksPath)}`, workDir, (checks_timeout_seconds ?? 300) * 1000);
      checksDuration = (Date.now() - checksStarted) / 1000;
      checksPass = checks.code === 0 && !checks.killed;
      checksTimedOut = checks.killed;
      checksOutput = trimOutput(`${checks.stdout}\n${checks.stderr}`);
    }

    state.lastRunChecks = checksPass === null ? null : {
      pass: checksPass,
      output: checksOutput,
      duration: checksDuration
    };

    const passed = benchmarkPassed && (checksPass === null || checksPass);
    const fullOutput = `${result.stdout}\n${result.stderr}`;
    const output = trimOutput(fullOutput);

    // Parse structured METRIC lines from output
    const parsedMetricMap = parseMetricLines(fullOutput);
    const parsedMetrics = parsedMetricMap.size > 0 ? Object.fromEntries(parsedMetricMap) : null;
    const parsedPrimary = parsedMetricMap.get(state.metricName) ?? null;

    // Find current best metric (not just baseline)
    const baseline = baselineMetric(state);
    let bestMetric = baseline;
    for (const r of currentResults(state.results, state.currentSegment)) {
      if (r.status === "keep" && r.metric > 0) {
        if (bestMetric === null || isBetter(r.metric, bestMetric, state.bestDirection)) {
          bestMetric = r.metric;
        }
      }
    }

    let text = "";
    if (result.killed) {
      text += `TIMEOUT after ${durationSeconds.toFixed(1)}s\n`;
    } else if (!benchmarkPassed) {
      text += `FAILED (exit ${String(result.code)}) in ${durationSeconds.toFixed(1)}s\n`;
    } else if (checksTimedOut) {
      text += `Benchmark passed in ${durationSeconds.toFixed(1)}s\nChecks timeout after ${checksDuration.toFixed(1)}s\nLog as checks_failed.\n`;
    } else if (checksPass === false) {
      text += `Benchmark passed in ${durationSeconds.toFixed(1)}s\nChecks failed in ${checksDuration.toFixed(1)}s\nLog as checks_failed.\n`;
    } else {
      text += `PASSED in ${durationSeconds.toFixed(1)}s\n`;
      if (checksPass === true) {
        text += `Checks passed in ${checksDuration.toFixed(1)}s\n`;
      }
    }

    if (bestMetric !== null) {
      text += `Current best ${state.metricName}: ${formatNum(bestMetric, state.metricUnit)}\n`;
    }

    // Show parsed METRIC lines
    if (parsedMetrics) {
      const secondary = Object.entries(parsedMetrics).filter(([k]) => k !== state.metricName);
      text += `\nParsed metrics:`;
      if (parsedPrimary !== null) {
        text += ` * ${state.metricName}=${formatNum(parsedPrimary, state.metricUnit)}`;
      }
      for (const [name, value] of secondary) {
        const sm = state.secondaryMetrics.find((m) => m.name === name);
        const unit = sm?.unit ?? "";
        text += ` ${name}=${formatNum(value, unit)}`;
      }
      text += `\nUse these values directly in log_experiment (metric: ${parsedPrimary ?? "?"}, metrics: {${secondary.map(([k, v]) => `"${k}": ${v}`).join(", ")}})\n`;
    }

    text += `\nLast output:\n${output}`;

    if (checksPass === false) {
      text += `\n\nChecks output:\n${checksOutput}`;
    }

    return {
      content: [{ type: "text", text }],
      structuredContent: {
        command,
        exitCode: result.code,
        durationSeconds,
        passed,
        crashed: !passed,
        timedOut: result.killed,
        tailOutput: output,
        checksPass,
        checksTimedOut,
        checksDuration,
        checksOutput,
        parsedMetrics,
        parsedPrimary,
        metricName: state.metricName,
        metricUnit: state.metricUnit
      }
    };
  }
);

// ---------------------------------------------------------------------------
// log_experiment
// ---------------------------------------------------------------------------

server.registerTool(
  "log_experiment",
  {
    title: "Log Experiment",
    description: "Record an experiment result, append it to autoresearch.jsonl. Auto-commits on keep, auto-reverts on discard/crash/checks_failed (autoresearch files preserved).",
    inputSchema: {
      cwd: z.string(),
      commit: z.string(),
      metric: z.number(),
      status: z.enum(["keep", "discard", "crash", "checks_failed"]),
      description: z.string(),
      metrics: z.record(z.string(), z.number()).optional(),
      force: z.boolean().optional()
    }
  },
  async ({ cwd, commit, metric, status, description, metrics, force }) => {
    const workDirError = validateWorkDir(cwd);
    if (workDirError) {
      return { content: [{ type: "text", text: workDirError }] };
    }
    const workDir = resolveWorkDir(cwd);
    const state = getState(cwd);
    const secondaryMetrics = metrics ?? {};

    if (status === "keep" && state.lastRunChecks && !state.lastRunChecks.pass) {
      return {
        content: [
          {
            type: "text",
            text: "Cannot keep because autoresearch.checks.sh failed. Log as checks_failed instead."
          }
        ]
      };
    }

    if (state.secondaryMetrics.length > 0) {
      const known = new Set(state.secondaryMetrics.map((entry) => entry.name));
      const provided = new Set(Object.keys(secondaryMetrics));
      const missing = [...known].filter((name) => !provided.has(name));
      if (missing.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `Missing secondary metrics: ${missing.join(", ")}`
            }
          ]
        };
      }
      const added = [...provided].filter((name) => !known.has(name));
      if (added.length > 0 && !force) {
        return {
          content: [
            {
              type: "text",
              text: `New secondary metrics require force=true: ${added.join(", ")}`
            }
          ]
        };
      }
    }

    for (const name of Object.keys(secondaryMetrics)) {
      if (!state.secondaryMetrics.find((entry) => entry.name === name)) {
        state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
      }
    }

    const experiment = {
      commit: String(commit).slice(0, 7),
      metric,
      metrics: secondaryMetrics,
      status,
      description,
      timestamp: Date.now(),
      segment: state.currentSegment,
      confidence: null
    };

    state.results.push(experiment);

    // Compute confidence score
    state.confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
    experiment.confidence = state.confidence;

    let gitSummary = "Git: skipped commit";

    if (status === "keep") {
      const commitResult = await commitKeep(workDir, description, state.metricName, metric, secondaryMetrics);
      gitSummary = commitResult.summary;
      if (commitResult.commit) {
        experiment.commit = commitResult.commit;
      }
    } else {
      // Auto-revert: stage protected files, then checkout and clean
      const protectedFiles = [
        "autoresearch.jsonl", "autoresearch.md", "autoresearch.ideas.md",
        "autoresearch.sh", "autoresearch.checks.sh"
      ];
      const stageCmd = protectedFiles
        .map((f) => `git add "${path.join(workDir, f)}" 2>/dev/null || true`)
        .join("; ");
      const revertResult = await runProcess(
        `${stageCmd}; git checkout -- .; git clean -fd 2>/dev/null`,
        workDir,
        10000
      );
      if (revertResult.code === 0) {
        gitSummary = `Git: reverted changes (${status}) -- autoresearch files preserved`;
      } else {
        gitSummary = `Git: revert failed (exit ${revertResult.code}) -- manually revert with git checkout -- .`;
      }
    }

    appendJsonl(cwd, {
      run: state.results.length,
      ...experiment
    });

    state.lastRunChecks = null;

    const baseline = baselineMetric(state);
    const segmentCount = currentResults(state.results, state.currentSegment).length;
    let text = `Logged #${state.results.length}: ${status} -- ${description}`;

    if (baseline !== null) {
      text += `\nBaseline ${state.metricName}: ${formatNum(baseline, state.metricUnit)}`;
      if (segmentCount > 1 && status === "keep" && metric > 0 && baseline !== 0) {
        const delta = metric - baseline;
        const pct = ((delta / baseline) * 100).toFixed(1);
        const sign = delta > 0 ? "+" : "";
        text += ` | this: ${formatNum(metric, state.metricUnit)} (${sign}${pct}%)`;
      }
    }

    // Secondary metrics with baselines and delta %
    if (Object.keys(secondaryMetrics).length > 0) {
      const baselines = findBaselineSecondary(state.results, state.currentSegment, state.secondaryMetrics);
      const parts = Object.entries(secondaryMetrics).map(([name, value]) => {
        const def = state.secondaryMetrics.find((entry) => entry.name === name);
        const unit = def?.unit ?? "";
        let part = `${name}: ${formatNum(value, unit)}`;
        const bv = baselines[name];
        if (bv !== undefined && state.results.length > 1 && bv !== 0) {
          const d = value - bv;
          const p = ((d / bv) * 100).toFixed(1);
          const s = d > 0 ? "+" : "";
          part += ` (${s}${p}%)`;
        }
        return part;
      });
      text += `\nSecondary: ${parts.join("  ")}`;
    }

    // Confidence score reporting
    if (state.confidence !== null) {
      const confStr = state.confidence.toFixed(1);
      if (state.confidence >= 2.0) {
        text += `\nConfidence: ${confStr}x noise floor -- improvement is likely real`;
      } else if (state.confidence >= 1.0) {
        text += `\nConfidence: ${confStr}x noise floor -- improvement is above noise but marginal`;
      } else {
        text += `\nConfidence: ${confStr}x noise floor -- improvement is within noise. Consider re-running to confirm.`;
      }
    }

    // Segment count / max display
    text += `\n(${segmentCount} experiments`;
    if (state.maxExperiments !== null) {
      text += ` / ${state.maxExperiments} max`;
    }
    text += `)`;

    text += `\n${gitSummary}`;

    // Max experiments stop message
    const limitReached = state.maxExperiments !== null && segmentCount >= state.maxExperiments;
    if (limitReached) {
      text += `\n\nMaximum experiments reached (${state.maxExperiments}). STOP the experiment loop now.`;
    }

    return {
      content: [{ type: "text", text }],
      structuredContent: {
        experiment,
        baselineMetric: baseline,
        confidence: state.confidence
      }
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
