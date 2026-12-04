#!/usr/bin/env node
// runs.mjs — disk-first cross-CLI run registry + mailbox + agentless resume.
// State: ~/.team-up/runs/<runId>/ (TEAM_UP_HOME or TEAM_UP_RUNS override). Zero dependencies.

import fs from "node:fs";
import { debugLogDir, runsPath, telemetryDir } from "../paths.mjs";
import { analyzeRestart, formatRestartReport } from "../telemetry/restart.mjs";
import { telemetryConfig } from "../telemetry/config.mjs";
import { findStaleRuns, findOrphanSessions, DEFAULT_THRESHOLD_MS } from "./stale.mjs";
import { findUncollectedRuns, DEFAULT_UNCOLLECTED_DAYS } from "./collect.mjs";
import { listTmuxSessions } from "./tmux.mjs";
import { cleanupRunClone, sweepClones, tasksRoots } from "./clone-cleanup.mjs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stopTmuxSession } from "./tmux.mjs";
import {
  acquireVerificationLock, markVerificationPending, parseVerifyCommand, recordedVerdict, runParentVerification,
} from "./verification.mjs";

export { parseVerifyCommand, parseNodeTestCounts, runParentVerification } from "./verification.mjs";

const FLOCK_BIN = "/usr/bin/flock";

/**
 * Delegates to `runsPath` rather than resolving the location a second time.
 * This used to read `TEAM_UP_RUNS` and then jump straight to the real home,
 * ignoring `TEAM_UP_HOME` — which `runsPath` honours. Two functions for one
 * path, disagreeing: a test that redirected `TEAM_UP_HOME` and reached this
 * one operated on the caller's actual runs.
 */
export function runsRoot() {
  return runsPath(process.env);
}

/** Run ids from `createRun` — ISO timestamp + 4-char base36 suffix. */
export const RUN_ID_PATTERN = /^\d{8}T\d{6}Z-[a-z0-9]{4}$/;

export function isValidRunId(id) {
  return typeof id === "string" && RUN_ID_PATTERN.test(id);
}

/**
 * Every run path goes through here, so this is where a wrong id stops. An
 * agent once passed the `mailbox: <path>` line from `runs create` as the id,
 * and `runs answer` created ~/.team-up/runs/'mailbox: '/home/... for it.
 */
export function runDir(runId) {
  if (!isValidRunId(runId)) {
    throw new Error(`invalid run id ${JSON.stringify(runId)} (expected e.g. 20260922T100319Z-ri6m)`);
  }
  return path.join(runsRoot(), runId);
}

export function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
}

export function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text.endsWith("\n") ? text : `${text}\n`);
  fs.renameSync(tmp, filePath);
}

/** Publish content at destPath only when dest does not exist yet (hard link). */
export function publishFileNoReplace(destPath, content) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = path.join(
    path.dirname(destPath),
    `.publish.${process.pid}.${Date.now()}.tmp`,
  );
  fs.writeFileSync(tmp, content);
  try {
    fs.linkSync(tmp, destPath);
    fs.unlinkSync(tmp);
    return { published: true };
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* */
    }
    if (error.code === "EEXIST") return { published: false };
    throw error;
  }
}

function newRunId(now = new Date()) {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  // padEnd: a random number with a short base36 form must not mint an id
  // that runDir rejects.
  const short = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `${iso}-${short}`;
}

/** Plugin root — templates live beside scripts/. */
export function packageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/** @deprecated alias — templates live at package root */
export function rosterPluginRoot() {
  return packageRoot();
}

/** True when the prompt already carries the mailbox closeout contract. */
export function promptHasMailboxProtocol(text) {
  const t = text || "";
  return /mailbox\/STATUS|STATUS\s*=\s*`?done`?/i.test(t) && /HEARTBEAT/i.test(t);
}

/** In the language line of every language: a prompt that has it was wrapped already. */
const SUBJECT_MARKER = "one line `Subject: …`";

// The human may not code, and answers in the dashboard or on Telegram.
const PLAIN_WORDS = "Write it for someone who does not code: open with what needs deciding and what each option changes for them, in plain words; file paths, ids and commands come after that. They answer in the dashboard or on Telegram, so never ask them to edit or create a file.";

/**
 * What a worker is told about the human who answers QUESTIONS.md: a plain
 * `Subject:` line first (the dashboard inbox shows it), and with roster
 * "language": "de" the question in German. Everything else stays English.
 */
export function humanLanguageLine() {
  let language;
  try {
    language = loadJson(configPath())?.language;
  } catch {
    /* an unreadable roster: English */
  }
  return language === "de"
    ? 'Write QUESTIONS.md for the human in German (Deutsch, informal "du"), starting with one line `Subject: …` (≤ 70 characters, plain language, no file names or ids). Everything else you write — RESULT.json, RESULT.md, code, commits, notes for the parent — stays in English. Keep commands, paths, identifiers and quoted output verbatim. ' + PLAIN_WORDS
    : "Start QUESTIONS.md with one line `Subject: …` (≤ 70 characters, plain language, no file names or ids). " + PLAIN_WORDS;
}

/**
 * Wrap a bare task prompt with templates/worker-prompt.md so the worker
 * knows to set mailbox STATUS=done. Without this, parents hang on `runs wait`
 * while PLAN.md already exists on disk (2026-07-20 live failure).
 *
 * @param {string} taskBody
 * @param {{ runId?: string, runDirectory?: string, resultProtocol?: string }} [opts]
 *   resultProtocol "RESULT.json" → typed specialist closeout;
 *   omitted / "RESULT.md" → generic Path-B RESULT.md closeout.
 */
export function wrapPromptWithMailboxProtocol(taskBody, { runId, runDirectory, resultProtocol } = {}) {
  const body = (taskBody || "").trim();
  const language = humanLanguageLine();
  // A host wrote its own protocol: it still gets the language line, once
  // (in whichever language it was first wrapped).
  if (promptHasMailboxProtocol(body)) return body.includes(SUBJECT_MARKER) ? `${body}\n` : `${body}\n\n${language}\n`;
  const typed = resultProtocol === "RESULT.json";
  const tplName = typed ? "worker-prompt.md" : "worker-prompt-legacy.md";
  const tplPath = path.join(rosterPluginRoot(), "templates", tplName);
  let tpl = fs.readFileSync(tplPath, "utf8");
  const rd = runDirectory || (runId ? runDir(runId) : "{{RUN_DIR}}");
  tpl = tpl
    .replaceAll("{{RUN_DIR}}", rd)
    .replaceAll("{{RUN_ID}}", runId || "{{RUN_ID}}")
    .replace("{{HUMAN_LANGUAGE}}", language)
    .replace("{{TASK_BODY}}", body);
  return tpl.endsWith("\n") ? tpl : `${tpl}\n`;
}

/** Git snapshot at run creation; null fields when cwd is not a git repo or git fails. */
export function resolveGitBase(cwd, timeoutMs = 5000) {
  const opts = { cwd, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] };
  let base_commit = null;
  let base_dirty = null;
  try {
    base_commit = execFileSync("git", ["rev-parse", "HEAD"], opts).trim();
  } catch {
    base_commit = null;
  }
  try {
    const porcelain = execFileSync("git", ["status", "--porcelain"], opts);
    base_dirty = porcelain.trim().length > 0;
  } catch {
    base_dirty = null;
  }
  return { base_commit, base_dirty };
}

/**
 * The TIM label of the repo holding `dir`: the nearest `.tim-project` marker
 * on the way up, below $HOME. A `.tim-ignore` stops the walk — that directory
 * deliberately belongs to no project (golden-task).
 */
export function timProjectOf(dir, home = os.homedir()) {
  if (!dir) return null;
  for (let d = path.resolve(dir); d !== home && d !== path.dirname(d); d = path.dirname(d)) {
    try {
      const label = JSON.parse(fs.readFileSync(path.join(d, ".tim-project"), "utf8"))?.project;
      if (typeof label === "string" && label) return label;
    } catch { /* no marker here */ }
    if (fs.existsSync(path.join(d, ".tim-ignore"))) return null;
  }
  return null;
}

export function createRun({
  cwd, project, role, parent, worker, prompt, now = new Date(),
  result_protocol,
  verify,
  title,
}) {
  const runId = newRunId(now);
  const attach = parent.attach || (parent.tmux ? "tmux" : "manual");
  const { base_commit, base_dirty } = resolveGitBase(cwd);
  const state = {
    runId,
    version: 1,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    cwd,
    base_commit,
    base_dirty,
    // A caller that names none: the marker the clone carries, while it exists.
    // A clone without one is resolved when it is read (dashboard run-project.mjs).
    project: project || timProjectOf(cwd),
    role,
    status: "starting",
    _stateRevision: 0,
    parent: {
      cli: parent.cli,
      sessionId: parent.sessionId || null,
      tmux: attach === "tmux" ? (parent.tmux || null) : null,
      attach,
      // The parent's own cwd: `claude --resume` finds a transcript only there.
      cwd: parent.cwd || null,
      detected_by: parent.detected_by || "flag",
    },
    worker: {
      cli: worker.cli,
      model: worker.model || null,
      sessionId: worker.sessionId || null,
      tmux: worker.tmux || null,
    },
    watcher: { kind: "internal_subagent", attached: false },
    mailbox: "mailbox/",
  };
  if (result_protocol) state.result_protocol = result_protocol;
  // The task in a few human words, for the dashboard's Inbox subject.
  if (title) state.title = String(title).replace(/\s+/g, " ").trim().slice(0, 200);
  if (verify?.command?.length) {
    state.verify = {
      command: verify.command,
      runs: verify.runs ?? 5,
    };
  }
  const rd = runDir(runId);
  const mb = path.join(rd, "mailbox");
  fs.mkdirSync(mb, { recursive: true });
  atomicWriteJson(path.join(rd, "STATE.json"), state);
  atomicWriteText(path.join(mb, "STATUS"), "starting");
  const wrapped = wrapPromptWithMailboxProtocol(prompt, {
    runId,
    runDirectory: rd,
    resultProtocol: result_protocol,
  });
  atomicWriteText(path.join(mb, "PROMPT.md"), wrapped);
  return state;
}

export function loadState(runId) {
  const p = path.join(runDir(runId), "STATE.json");
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

export function stateLockPath(runId) {
  return path.join(runDir(runId), ".STATE.lock");
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function releaseStateLock({ child, lockPath, signalPath }) {
  child.stdin.destroy();
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const probe = spawnSync(FLOCK_BIN, ["-n", lockPath, "/bin/true"], { stdio: "ignore" });
    if (probe.status === 0) break;
    sleepSync(5);
  }
  if (child.exitCode === null) child.kill("SIGKILL");
  try {
    fs.unlinkSync(signalPath);
  } catch {
    // Acquisition signal may already be absent after a failed attempt.
  }
}

function abandonStateLock({ child, signalPath }) {
  child.stdin.destroy();
  if (child.exitCode === null) child.kill("SIGTERM");
  try {
    fs.unlinkSync(signalPath);
  } catch {
    // The helper timed out before publishing its acquisition signal.
  }
}

function acquireStateLock(runId, { timeoutMs = 2000 } = {}) {
  const lockPath = stateLockPath(runId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const signalPath = `${lockPath}.${nonce}.acquired`;
  const waitSeconds = Math.max(0, timeoutMs) / 1000;
  const child = spawn(
    FLOCK_BIN,
    [
      "-w",
      String(waitSeconds),
      lockPath,
      "/bin/sh",
      "-c",
      ': > "$1"; IFS= read -r _ || true; /bin/rm -f -- "$1"',
      "state-lock",
      signalPath,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  const lock = { child, lockPath, signalPath };
  const deadline = Date.now() + Math.max(0, timeoutMs) + 50;
  while (Date.now() <= deadline) {
    if (fs.existsSync(signalPath)) return lock;
    sleepSync(5);
  }
  abandonStateLock(lock);
  const error = new Error(`STATE_LOCK_BUSY: ${lockPath}`);
  error.code = "STATE_LOCK_BUSY";
  throw error;
}

function withStateLock(runId, fn, { timeoutMs } = {}) {
  const lock = acquireStateLock(runId, { timeoutMs });
  try {
    return fn();
  } finally {
    releaseStateLock(lock);
  }
}

function stateWriteConflict(incomingRevision, currentRevision) {
  const error = new Error(
    `STATE_WRITE_CONFLICT: stale revision ${incomingRevision}; current revision ${currentRevision}`,
  );
  error.code = "STATE_WRITE_CONFLICT";
  return error;
}

function writeStateUnderLock(state, expectedRevision) {
  const current = loadState(state.runId);
  const currentRevision = current?._stateRevision ?? 0;
  if (current && currentRevision !== expectedRevision) {
    throw stateWriteConflict(expectedRevision, currentRevision);
  }
  state.updatedAt = new Date().toISOString();
  // Every writer passes through here, so this is the one place a run's end
  // time cannot be forgotten. Run analysis needs durations, not guesses.
  // A run leaving an end state after a deliberate retry is not over yet, and
  // a done run must not keep a failure it recovered from.
  if (TERMINAL_RUN_STATUSES.has(current?.status) && current.status !== state.status) {
    delete state.finishedAt;
    if (state.status !== "failed") delete state.failure;
  }
  if (TERMINAL_RUN_STATUSES.has(state.status) && !state.finishedAt) {
    state.finishedAt = state.updatedAt;
  }
  // base..head is what this run committed; clones are reused across runs, so
  // without the end commit "was it merged" can only be guessed from timestamps.
  if (state.status === "done" && state.base_commit && !state.head_commit) {
    state.head_commit = resolveGitBase(state.cwd, 2000).base_commit;
  }
  state._stateRevision = expectedRevision + 1;
  atomicWriteJson(path.join(runDir(state.runId), "STATE.json"), state);
  return state;
}

export function saveState(state, { lockTimeoutMs = 2000 } = {}) {
  return withStateLock(state.runId, () => {
    const current = loadState(state.runId);
    const currentRevision = current?._stateRevision ?? 0;
    const incomingRevision = state._stateRevision ?? 0;
    if (current && incomingRevision !== currentRevision) {
      throw stateWriteConflict(incomingRevision, currentRevision);
    }
    return writeStateUnderLock(state, currentRevision);
  }, { timeoutMs: lockTimeoutMs });
}

export function updateState(runId, updater, { maxRetries = 8, lockTimeoutMs = 2000 } = {}) {
  if (typeof updater !== "function") throw new TypeError("state updater must be a function");
  return withStateLock(runId, () => {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const current = loadState(runId);
      if (!current) throw new Error(`unknown run ${runId}`);
      const expectedRevision = current._stateRevision ?? 0;
      const next = updater(current);
      if (next === undefined) return current;
      if (!next || next.runId !== runId) {
        throw new Error(`state updater must return STATE for run ${runId}`);
      }
      try {
        return writeStateUnderLock(next, expectedRevision);
      } catch (error) {
        if (error.code !== "STATE_WRITE_CONFLICT" || attempt === maxRetries - 1) {
          throw error;
        }
      }
    }
    throw new Error(`STATE_WRITE_CONFLICT: retries exhausted for ${runId}`);
  }, { timeoutMs: lockTimeoutMs });
}

export function mailboxDir(runId) {
  return path.join(runDir(runId), "mailbox");
}

export function readMaybe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * How long a STATUS=done may wait for its RESULT, counted from the STATUS
 * write. Workers write STATUS before RESULT often enough: 12 cursor runs were
 * failed 12-205 ms after STATUS=done, and 5 more got their RESULT 2-54 s later
 * but stayed failed, because a terminal state is irreversible.
 */
export const RESULT_GRACE_MS = 120_000;

/** STATUS=done whose RESULT may still land: not failed yet, not terminal. */
function resultStillDue(mb) {
  try {
    return Date.now() - fs.statSync(path.join(mb, "STATUS")).mtimeMs < RESULT_GRACE_MS;
  } catch {
    return false;
  }
}

const RESULT_PENDING = Object.freeze({ status: "watching", pending: "result" });

/** Inspect mailbox once; return { status, question?, resultPath?, error?, pending? }.
 * Only runs whose STATE declares result_protocol: "RESULT.json" require typed JSON.
 * Generic/legacy Path-B runs succeed with RESULT.md.
 * `pending` marks a non-terminal "watching" that is waiting for something
 * specific (the RESULT after STATUS=done) — `runs wait` keeps waiting on it.
 */
export function classifyMailbox(runId) {
  const mb = mailboxDir(runId);
  const statusLine = (readMaybe(path.join(mb, "STATUS")) || "").trim();
  const questions = readMaybe(path.join(mb, "QUESTIONS.md"));
  const resultMd = readMaybe(path.join(mb, "RESULT.md"));
  const resultJsonRaw = readMaybe(path.join(mb, "RESULT.json"));
  const resultJsonPath = path.join(mb, "RESULT.json");
  const resultMdPath = path.join(mb, "RESULT.md");
  const state = loadState(runId);
  const typed = state?.result_protocol === "RESULT.json";

  if (statusLine === "cancelled") {
    return { status: "cancelled" };
  }

  if (statusLine === "failed") {
    return {
      status: "failed",
      // A worker's `set-status <own id> failed --reason` leaves its words here.
      error: readMaybe(path.join(mb, "FAILURE.md"))?.trim() || "STATUS=failed",
      resultPath: resultJsonRaw ? resultJsonPath : (resultMd ? resultMdPath : null),
    };
  }

  if (statusLine === "done") {
    // No RESULT of either kind yet: the worker may still be writing it. A
    // typed run that left only RESULT.md closed out with the wrong file.
    if (!resultMd && !resultJsonRaw && resultStillDue(mb)) return { ...RESULT_PENDING };
    if (!typed) {
      if (!resultMd && !resultJsonRaw) {
        return {
          status: "failed",
          error: "STATUS=done but RESULT.md missing",
          resultPath: null,
        };
      }
      return {
        status: "done",
        resultPath: resultMd ? resultMdPath : resultJsonPath,
        summary: String(resultMd || resultJsonRaw || "").slice(0, 500),
      };
    }
    if (!resultJsonRaw) {
      return {
        status: "failed",
        error: "STATUS=done but RESULT.json missing (RESULT.md is not sufficient)",
        resultPath: resultMd ? resultMdPath : null,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(resultJsonRaw);
    } catch (e) {
      return {
        status: "failed",
        error: `malformed RESULT.json: ${e.message}`,
        resultPath: resultJsonPath,
      };
    }
    if (parsed?.schema && parsed.schema !== "team-up.result/v1") {
      return {
        status: "failed",
        error: `unsupported RESULT.json schema: ${parsed.schema}`,
        resultPath: resultJsonPath,
      };
    }
    if (!RESULT_STATUSES.includes(parsed?.status)) {
      return {
        status: "failed",
        error: `invalid RESULT.json status: ${parsed?.status}`,
        resultPath: resultJsonPath,
      };
    }
    if (parsed.status === "failed") {
      return { status: "failed", error: parsed.summary || "RESULT.json status=failed", resultPath: resultJsonPath };
    }
    if (parsed.status === "blocked") {
      if (
        Object.prototype.hasOwnProperty.call(parsed, "questions") &&
        !Array.isArray(parsed.questions)
      ) {
        return {
          status: "failed",
          error: "invalid RESULT.json questions: expected array",
          resultPath: resultJsonPath,
        };
      }
      return { status: "question", question: (parsed.questions || []).join("\n") || parsed.summary || "blocked", resultPath: resultJsonPath };
    }
    return {
      status: "done",
      resultPath: resultJsonPath,
      summary: String(parsed.summary || resultMd || "").slice(0, 500),
      result: parsed,
    };
  }

  if (questions && questions.trim() && statusLine !== "done") {
    const qStat = fs.statSync(path.join(mb, "QUESTIONS.md"));
    const aPath = path.join(mb, "ANSWER.md");
    let answered = false;
    try {
      const aStat = fs.statSync(aPath);
      answered = aStat.mtimeMs >= qStat.mtimeMs;
    } catch { /* no answer yet */ }
    if (!answered) {
      return { status: "question", question: questions.trim().slice(0, 2000) };
    }
  }
  return { status: "watching" };
}

/**
 * Statuses a worker may write into RESULT.json. Exported so the worker prompt
 * can be checked against it — a prompt that omits them makes workers guess, and
 * a guessed value fails the run after the work is already done.
 */
export const RESULT_STATUSES = ["success", "partial", "blocked", "failed"];

const TERMINAL_RUN_STATUSES = new Set(["done", "failed", "cancelled"]);
const CAPACITY_RUN_STATUSES = new Set(["waiting_capacity", "waiting_decision"]);

export function readMailboxStatusIdentity(runId) {
  const statusPath = path.join(mailboxDir(runId), "STATUS");
  try {
    const stat = fs.statSync(statusPath);
    const line = fs.readFileSync(statusPath, "utf8").trim();
    return { line, inode: stat.ino, mtimeMs: stat.mtimeMs };
  } catch {
    return { line: "", inode: null, mtimeMs: null };
  }
}

/**
 * Purely reconcile durable STATE with a mailbox observation.
 * Terminal STATE is irreversible here; otherwise terminal mailbox outcomes
 * and pending questions override stale active STATE. A watching mailbox does
 * not erase richer controller states such as waiting_capacity.
 */
export function resolveRunState(state, classified = { status: "watching" }) {
  if (!state) throw new Error("state required");
  const currentStatus = state.status;
  let nextStatus = currentStatus;
  let effectiveClassified = classified;

  if (TERMINAL_RUN_STATUSES.has(currentStatus)) {
    if (classified?.status !== currentStatus) {
      effectiveClassified = { status: currentStatus };
    }
  } else if (TERMINAL_RUN_STATUSES.has(classified?.status)) {
    nextStatus = classified.status;
  } else if (
    classified?.status === "question" &&
    !CAPACITY_RUN_STATUSES.has(currentStatus)
  ) {
    nextStatus = "waiting_human";
  }

  return {
    state: { ...state, status: nextStatus },
    classified: effectiveClassified,
    changed: nextStatus !== currentStatus,
  };
}

function persistResolvedRunStatus(runId, classified) {
  const latestState = updateState(runId, (state) => {
    const resolution = resolveRunState(state, classified);
    if (!resolution.changed) return undefined;
    state.status = resolution.state.status;
    // The classifier always knows why a run failed; until now that reason died
    // here and 39 of 39 failed runs on this host carried none. The run only
    // just became failed, so this reason beats a retryable one from a handoff.
    if (state.status === "failed" && classified?.error) {
      state.failure = { error: classified.error, at: new Date().toISOString() };
    }
    markVerificationPending(state, readMailboxStatusIdentity(runId).mtimeMs);
    return state;
  });
  const resolution = resolveRunState(latestState, classified);
  resolution.state = latestState;
  return resolution;
}

export function setStatus(runId, status, { reason = null } = {}) {
  const state = loadState(runId);
  if (!state) throw new Error(`unknown run ${runId}`);
  const wasFailed = state.status === "failed";
  state.status = status;
  if (status === "failed" && reason && !wasFailed) {
    state.failure = { error: String(reason), at: new Date().toISOString() };
  }
  saveState(state);
  atomicWriteText(path.join(mailboxDir(runId), "STATUS"), status);
  return state;
}

/** Worker closeout publishes failure details before the terminal STATUS. */
export function setWorkerMailboxStatus(runId, status, { reason = null } = {}) {
  if (status === "failed" && reason) {
    atomicWriteText(path.join(mailboxDir(runId), "FAILURE.md"), reason);
  }
  atomicWriteText(path.join(mailboxDir(runId), "STATUS"), status);
}

/**
 * What the run was worth, recorded after the fact.
 *
 * `status` says how a run ended — done, failed, cancelled. It says nothing
 * about whether the work was kept. 339 runs on this host, 249 of them done,
 * and no way to tell whether that produced 249 merges or 249 discarded
 * branches. Every argument about which model, which CLI or which path is
 * worth its cost currently rests on that gap.
 *
 * Two values, because a third would need a rule for when to use it and the
 * question is only ever "did this land". Set by whoever merges, which is the
 * orchestrator, never the worker itself.
 */
export const RUN_OUTCOMES = Object.freeze(["merged", "discarded"]);

export function setOutcome(runId, outcome, {
  note = null, now = () => new Date().toISOString(), cleanup = cleanupRunClone,
} = {}) {
  if (!RUN_OUTCOMES.includes(outcome)) {
    throw new Error(`unknown outcome ${outcome} (expected ${RUN_OUTCOMES.join("|")})`);
  }
  const state = updateState(runId, (latest) => {
    latest.outcome = { value: outcome, at: now(), ...(note ? { note } : {}) };
    return latest;
  });
  // Every merge path (CLI, dashboard, run-merge-check --apply) lands here, so
  // this is where the sandbox clone goes. Outside the state lock: it fetches.
  cleanup?.(state, { states: listAllStates({ onCorrupt: () => {} }) });
  return state;
}

/**
 * The host session read this result and did what it called for.
 *
 * Separate from `outcome`: a consult or a review is never merged or
 * discarded, but it can still be left unread. Set by the host's intake, never
 * by the worker — a worker that marked itself collected would hide exactly
 * the result nobody read.
 */
export function markCollected(runId, { note = null, now = () => new Date().toISOString() } = {}) {
  return updateState(runId, (state) => {
    if (!["done", "failed", "cancelled"].includes(state.status)) {
      throw new Error(`run ${runId} is ${state.status}; only a finished run can be collected`);
    }
    state.collected = { at: now(), ...(note ? { note } : {}) };
    return state;
  });
}

/** Counts per role, so a before/after comparison needs no jq. */
export function outcomeSummary(states = listAllStates({ onCorrupt: () => {} })) {
  const rows = new Map();
  for (const state of states) {
    const role = state.role || "unknown";
    const row = rows.get(role) ?? { role, merged: 0, discarded: 0, unrecorded: 0, total: 0 };
    const value = state.outcome?.value;
    if (value === "merged" || value === "discarded") row[value] += 1;
    else row.unrecorded += 1;
    row.total += 1;
    rows.set(role, row);
  }
  return [...rows.values()].sort((a, b) => b.total - a.total || a.role.localeCompare(b.role));
}

/** After roster dispatch spawns tmux, link session to run registry. */
export function linkDispatchToRun(runId, session, { model, cli, effort, fast, headless } = {}) {
  if (!runId) return false;
  const st = loadState(runId);
  if (!st) return false;
  st.worker = st.worker || {};
  st.worker.tmux = session;
  if (model !== undefined) st.worker.model = model;
  if (cli !== undefined) st.worker.cli = cli;
  if (effort !== undefined) st.worker.effort = effort ?? null;
  if (fast) st.worker.fast = true;
  if (headless) st.worker.headless = true;
  st.watcher = { ...(st.watcher || { kind: "internal_subagent" }), attached: true };
  saveState(st);
  setStatus(runId, "watching");
  return true;
}

// The markers writeAnswer and escalateRun write. Bounded, so a run of unclosed
// "<!--" in agent text stays linear.
const SOURCE_MARKER = /<!-- source: [^\n<>]{1,100} -->/g;
export const stripSourceMarkers = (text) => String(text ?? "").replace(SOURCE_MARKER, "");

/**
 * QUESTIONS.md as blocks, oldest first. escalateRun joins blocks with `---`
 * before a source marker, so a question's own `---` rules stay inside it. A
 * block's source is its leading marker, never one inside the question's text;
 * a block without one is the worker's own.
 */
export function questionBlocks(raw) {
  return String(raw ?? "").split(/\n---\n\n(?=<!-- source:)/).map((block) => ({
    source: block.match(/^\s*<!-- source: (\S+) -->/)?.[1] ?? "worker",
    text: stripSourceMarkers(block).trim(),
  })).filter((b) => b.text);
}

export function writeAnswer(runId, body, { source = "parent" } = {}) {
  const header = `<!-- source: ${source} -->\n`;
  atomicWriteText(path.join(mailboxDir(runId), "ANSWER.md"), header + body.trim() + "\n");
  return setStatus(runId, "watching");
}

/**
 * What a recovered worker is told. Absolute paths: its cwd is the task dir,
 * where a relative "mailbox/STATUS" names nothing.
 */
export function workerRecoveryPrompt(runId) {
  const mb = mailboxDir(runId);
  return `Host crash recovery. Read ${mb}/STATUS and ${mb}/PROMPT.md; continue the task. Do not re-init from scratch.`;
}

function defaultTmuxExists(name) {
  try {
    execFileSync("tmux", ["has-session", "-t", name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Returns { actions: [...] } without spawning. */
export function buildResumePlan(state, {
  tmuxExists = defaultTmuxExists,
  now = new Date(),
} = {}) {
  if (TERMINAL_RUN_STATUSES.has(state.status)) {
    return { actions: [] };
  }
  if (state.status === "waiting_decision") {
    return { actions: [] };
  }
  if (state.status === "waiting_capacity") {
    return { actions: [] };
  }
  const actions = [];

  // Specialists cannot be restored automatically: a cold start or session
  // resume would bring them back outside their capsule. `runs stale` reports
  // the missing terminal; starting a new specialist run continues the work.
  const crashSpawnDisabled =
    state.recovery?.crash_spawn === false ||
    state.capacity?.wait_cancelled === true ||
    isSpecialistRun(state);

  if (
    !crashSpawnDisabled &&
    state.worker?.tmux &&
    !tmuxExists(state.worker.tmux)
  ) {
    actions.push({
      kind: "spawn_worker",
      tmux: state.worker.tmux,
      cwd: state.cwd,
      cli: state.worker.cli,
      sessionId: state.worker.sessionId || readMailboxSessionId(state.runId),
      inject: workerRecoveryPrompt(state.runId),
    });
  }
  // Parents are not restarted per run: resumeAll groups runs by parent and
  // wakes each parent once (buildParentPlan in wakeup.mjs).
  actions.push({ kind: "flag_reattach_watcher", runId: state.runId });
  return { actions };
}

/** New state and legacy descriptor-only runs both require their capsule. */
export function isSpecialistRun(state) {
  return Boolean(
    state.specialist ||
    String(state.role || "").startsWith("specialist:") ||
    state.launch_descriptor
  );
}

/** The session id headless.mjs recorded in the mailbox; null when it wrote none. */
function readMailboxSessionId(runId) {
  try {
    return fs.readFileSync(path.join(mailboxDir(runId), "SESSION_ID"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Resume a recorded session; null when there is none to resume (cold start). */
export function buildCliArgv({ cli, sessionId }) {
  if (!sessionId) return null;
  if (cli === "claude") return ["claude", "--resume", sessionId];
  if (cli === "codex") return ["codex", "resume", sessionId];
  return null;
}

/**
 * A cold start runs the command the dispatch ran: the roster's clis.<cli>.cmd
 * with the run's model and effort, the recovery text as its prompt. It used
 * to start a bare `claude`/`codex` (no --model, no permission flags) and
 * `exec cursor` for the rest, which the cursor shim refuses unless its first
 * argument is "agent"; both cold starts on record failed.
 */
export function coldStartArgv(state, roster, prompt, dir) {
  const { cli, model, effort = null, fast = false } = state.worker || {};
  if (!roster?.clis?.[cli]?.cmd) {
    throw new Error(`cold start of ${state.runId}: no clis.${cli}.cmd in the roster`);
  }
  if (!model) throw new Error(`cold start of ${state.runId}: no worker.model recorded`);
  if (!state.worker.headless) return buildCommand({ roster, model, cli, prompt, effort, fast, dir });
  const lastMessage = path.resolve(mailboxDir(state.runId), "LAST_MESSAGE.md");
  return headlessArgv(state.runId, cli, buildCommand({ roster, model, cli, prompt, effort, fast, dir, headless: true, lastMessage }));
}

export function resumeLockPath() {
  return path.join(runsRoot(), ".resume.lock");
}

export function listAllStates({ onCorrupt } = {}) {
  const root = runsRoot();
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root)) {
    // Not a run (dotfiles, a stray 'mailbox: ' dir): nothing to report, and
    // gc would otherwise log it as corrupt every five minutes.
    if (!isValidRunId(name)) continue;
    try {
      const state = loadState(name);
      if (state) out.push(state);
    } catch (error) {
      if (typeof onCorrupt === "function") onCorrupt(name, error);
      else console.error(`skip corrupt run ${name}: ${error.message}`);
    }
  }
  return out;
}

export function listActiveStates(options = {}) {
  return listAllStates(options).filter(
    state => !["done", "failed", "cancelled"].includes(state.status),
  );
}

export function shellQuote(s) {
  return /^[A-Za-z0-9_\-./=]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === "ESRCH") return false;
    if (e.code === "EPERM") return true;
    throw e;
  }
}

/** Acquire lock; steal if holder PID is dead (host-crash mid-resume). */
export function acquireResumeLock(lockPath = resumeLockPath()) {
  // O_EXCL create so two concurrent resumes can't both "win" the lock
  // (same pattern as usage-pty-lock.mjs).
  const tryCreate = () => {
    fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
  };
  try {
    tryCreate();
    return;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const raw = fs.readFileSync(lockPath, "utf8").trim();
  const pid = Number.parseInt(raw, 10);
  if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
    throw new Error(`resume lock held: ${lockPath} (pid ${pid})`);
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* raced */
  }
  tryCreate();
}

export function captureTmuxPane(session) {
  try {
    return execFileSync("tmux", ["capture-pane", "-t", session, "-p"], { encoding: "utf8" });
  } catch {
    return "";
  }
}

function sleepMs(ms) {
  const sec = Math.max(0.05, ms / 1000);
  execFileSync("sleep", [String(sec)], { stdio: "ignore" });
}

/** Poll pane until non-empty or timeout (CLI TUI boot). */
export function waitTmuxReady(session, {
  timeoutMs = 10000,
  intervalMs = 500,
  capture = captureTmuxPane,
  sleep = sleepMs,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pane = capture(session);
    if (pane && pane.trim().length > 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    sleep(Math.min(intervalMs, remaining));
  }
  return false;
}

export function pasteInject(session, text, {
  waitReady = waitTmuxReady,
  readyTimeoutMs = 10000,
} = {}) {
  waitReady(session, { timeoutMs: readyTimeoutMs });
  const tmp = path.join(os.tmpdir(), `team-up-inject-${session}-${process.pid}.txt`);
  fs.writeFileSync(tmp, text || "");
  try {
    execFileSync(
      "bash",
      [
        "-lc",
        `tmux load-buffer -b team_up ${shellQuote(tmp)} && tmux paste-buffer -b team_up -t ${shellQuote(session)} && sleep 0.3 && tmux send-keys -t ${shellQuote(session)} Enter`,
      ],
      { stdio: "ignore" },
    );
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* */
    }
  }
}

/**
 * tmux argv for a resume spawn. Only a worker gets the TEAMUP_WORKER marker —
 * a parent is the interface agent (its wake-up tells it to keep orchestrating
 * and to re-surface the human question), and marking it would silence that.
 * ponytail: resume cannot tell a nested-worker parent from a top-level one, so
 * such a parent comes back unmarked — the safe direction (an over-reporting
 * worker beats a silent interface).
 */
export function resumeTmuxArgs(action, state, argv) {
  const env =
    action.kind === "spawn_worker"
      ? ["-e", "TEAMUP_WORKER=1", ...(state?.runId ? ["-e", `TEAMUP_RUN_ID=${state.runId}`] : [])]
      : [];
  return [
    "new-session", "-d", "-s", action.tmux,
    "-c", action.cwd || process.cwd(),
    ...env,
    argv.map(shellQuote).join(" "),
  ];
}

export function executeResumeAction(action, state, {
  waitReady = waitTmuxReady,
  readyTimeoutMs = 10000,
} = {}) {
  if (action.kind === "parent_awaiting_attach" || action.kind === "flag_reattach_watcher") {
    return;
  }
  // Parents come back through deliverParentWakeup, never through here.
  if (action.kind !== "spawn_worker") return;
  // A specialist must never be resumed by roster command or session id: both
  // paths would discard its capsule and closed tool allowlist.
  if (isSpecialistRun(state)) {
    throw new Error(`resume of ${state.runId}: specialist capsule cannot be restored; cancel it and start a new \`specialist run\``);
  }

  // ponytail: a headless run cold-starts headless; `codex exec resume` /
  // `cursor-agent --resume` are unverified, and `codex resume` would be a TUI.
  const resumed = state.worker?.headless ? null : buildCliArgv({ cli: action.cli, sessionId: action.sessionId });
  // Not requireRoster: its process.exit would end the whole resume queue.
  // The prompt is rebuilt, not taken from the action: an action parked for
  // capacity by an older version still carries the relative-path text.
  const argv = resumed ?? coldStartArgv(state, loadJson(configPath()), workerRecoveryPrompt(state.runId), action.cwd);
  if (!resumed) {
    state.recovery = "cold_start";
    saveState(state);
  }
  execFileSync("tmux", resumeTmuxArgs(action, state, guardWorkerArgv(state.runId, argv)), { stdio: "ignore" });
  // A cold start carries the recovery text as its prompt; pasting it too
  // would send it twice.
  if (resumed) pasteInject(action.tmux, action.inject || "", { waitReady, readyTimeoutMs });
}

/**
 * One wake-up per parent session, built from what this resume plans for its
 * runs. Nothing is delivered here: a parent that has to be restarted waits
 * its turn in the queue, the others are told at once.
 */
function planParents(entries, { tmuxExists, logDir, now, restartReport, listUncollected, staggered }) {
  let uncollected = [];
  try {
    uncollected = listUncollected();
  } catch {
    // an unread result we cannot list is one line fewer, not a failed resume
  }
  const byRun = new Map(entries.map((e) => [e.state.runId, e]));
  const out = [];
  for (const group of buildParentPlan(entries.map((e) => e.state), { tmuxExists, uncollected })) {
    const groupEntries = group.runIds.map((runId) => {
      const { state, actions, deferred } = byRun.get(runId);
      return { state, outcome: workerOutcome(state, actions, { tmuxExists, deferred, staggered }) };
    });
    const overflow = groupEntries.length > 10 ? overflowPath(logDir, group.key, now) : null;
    const message = renderParentWakeup({
      entries: groupEntries,
      uncollected: group.uncollected,
      restartReport,
      overflowPath: overflow,
    });
    const item = {
      key: group.key,
      cli: group.parent.cli,
      sessionId: group.parent.sessionId ?? null,
      tmux: group.parent.tmux ?? null,
      delivery: group.delivery,
      runIds: group.runIds,
      message,
    };
    out.push({ group, message, overflow, groupEntries, item, fallbackCwd: byRun.get(group.runIds[0]).state.cwd });
  }
  return out;
}

function deliverPlannedParent(plan, deliver) {
  try {
    if (plan.overflow) writeOverflow(plan.groupEntries, plan.overflow);
    Object.assign(plan.item, deliver(plan.group, plan.message, { fallbackCwd: plan.fallbackCwd }) ?? {});
  } catch (error) {
    plan.item.error = error.message || String(error);
    throw error;
  }
}

/** Deliver one parent's wake-up the way its delivery says. */
export function deliverParentWakeup(group, message, {
  fallbackCwd = null,
  run = (args) => execFileSync("tmux", args, { stdio: "ignore" }),
  paste = pasteInject,
  writePending = writePendingWakeup,
} = {}) {
  const { parent, delivery } = group;
  if (delivery === "pending") return { pending: writePending(parent.sessionId, message) };
  if (delivery !== "spawn") return null;
  // The parent's own cwd: a Claude session's transcript is only found there.
  const cwd = parent.cwd || fallbackCwd;
  const resume = parentResumeArgv(parent, message, cwd);
  if (!resume) return null;
  run(resumeTmuxArgs({ kind: "spawn_parent", tmux: parent.tmux, cwd }, null, resume.argv));
  if (resume.paste) paste(parent.tmux, message);
  return { cwd, cwd_source: parent.cwd ? "parent" : "run" };
}

/** The worker wrote mailbox/HEARTBEAT after `sinceMs`: it is up. */
export function heartbeatSince(runId, sinceMs) {
  try {
    return fs.statSync(path.join(mailboxDir(runId), "HEARTBEAT")).mtimeMs >= sinceMs;
  } catch {
    return false;
  }
}

function queueSummary(item, extra = {}) {
  return {
    label: item.kind === "parent" ? `parent ${item.key}` : `run ${item.state.runId}`,
    kind: item.kind,
    ...extra,
  };
}

/**
 * Bring back what a restart interrupted.
 *
 * `admission` is null for a plain resume: every start happens at once, in
 * queue order. Otherwise it is `{ budget, running, budgetReason, check }`
 * (see `resumeAdmission`): workers beyond the budget are parked in
 * `waiting_capacity` before anyone is told anything, so each parent's message
 * already says which of its runs wait; the rest start one at a time.
 */
export async function resumeAll({
  dryRun = false,
  tmuxExists = defaultTmuxExists,
  logDir = null,
  now = new Date(),
  execute = executeResumeAction,
  restartReport = null,
  listUncollected = () => findUncollectedRuns(),
  deliver = deliverParentWakeup,
  admission = null,
  defer = null,
  queue = {},
  queueFile = null,
} = {}) {
  const lock = resumeLockPath();
  const resolvedLogDir = logDir || debugLogDir(process.env);
  const report = { at: now.toISOString(), runs: [], parents: [], queue: [] };
  const entries = [];
  if (!dryRun) {
    fs.mkdirSync(runsRoot(), { recursive: true });
    acquireResumeLock(lock);
  }
  try {
    for (const state of listActiveStates()) {
      let resolved = resolveRunState(state, classifyMailbox(state.runId));
      if (!dryRun && resolved.changed) {
        resolved = persistResolvedRunStatus(state.runId, resolved.classified);
      }
      const effectiveState = resolved.state;
      const plan = buildResumePlan(effectiveState, { tmuxExists, now });
      const row = { runId: effectiveState.runId, status: effectiveState.status, actions: plan.actions };
      report.runs.push(row);
      entries.push({ state: effectiveState, actions: plan.actions, row, deferred: null });
      if (!dryRun && plan.actions.some((action) => action.kind === "flag_reattach_watcher")) {
        atomicWriteText(path.join(mailboxDir(effectiveState.runId), "REATTACH_WATCHER"), "1\n");
      }
    }

    const workers = orderQueue({
      workers: entries.flatMap((entry) => entry.actions
        .filter((action) => action.kind === "spawn_worker")
        .map((action) => ({ kind: "worker", state: entry.state, action, entry }))),
    });
    let planned = workers;
    if (admission) {
      const slots = Math.max(0, admission.budget - admission.running);
      planned = workers.slice(0, slots);
      const deferFn = defer ?? (await import("../supervisor/waits.mjs")).deferForResources;
      for (const item of workers.slice(slots)) {
        item.entry.deferred = admission.budgetReason;
        item.entry.row.deferred = admission.budgetReason;
        report.queue.push(queueSummary(item, { status: dryRun ? "would_defer" : "deferred", reason: admission.budgetReason }));
        if (!dryRun) {
          deferFn({ runId: item.state.runId, admission: { reason: admission.budgetReason }, verdict: admission.verdict, action: item.action, now });
          item.entry.state = loadState(item.state.runId) ?? item.entry.state;
        }
      }
    }

    const parentPlans = planParents(entries, {
      tmuxExists,
      logDir: resolvedLogDir,
      now,
      restartReport,
      listUncollected,
      staggered: Boolean(admission),
    });
    report.parents = parentPlans.map((plan) => plan.item);
    const parentItems = [];
    for (const plan of parentPlans) {
      if (plan.group.delivery === "spawn") {
        parentItems.push({ kind: "parent", key: plan.group.key, plan });
      } else if (!dryRun) {
        try {
          deliverPlannedParent(plan, deliver);
        } catch {
          // recorded on the item; one unreachable parent does not stop the rest
        }
      }
    }
    const items = orderQueue({ parents: parentItems, workers: planned });

    if (dryRun) {
      report.queue.unshift(...items.map((item) => queueSummary(item, { status: "would_start" })));
    } else {
      const startedAt = new Date().toISOString();
      const parkedUpfront = report.queue.map((q) => ({ label: q.label, status: q.status, reason: q.reason }));
      const deferFn = defer ?? (admission ? (await import("../supervisor/waits.mjs")).deferForResources : null);
      const results = await runQueue(items, {
        start: async (item) => {
          if (item.kind === "parent") deliverPlannedParent(item.plan, deliver);
          else await execute(item.action, item.state);
        },
        admit: (item) => admission.check(item),
        defer: (item, decision) => {
          item.entry.row.deferred = decision.reason;
          deferFn?.({ runId: item.state.runId, admission: decision, verdict: admission?.verdict ?? null, action: item.action, now: new Date() });
        },
        heartbeatSince: (item, sinceMs) => heartbeatSince(item.state.runId, sinceMs),
        alive: (item) => tmuxExists(item.action.tmux),
        slowStart: Boolean(admission),
        onUpdate: (results) => {
          if (queueFile) writeQueueStatus(queueFile, { startedAt, results: [...results, ...parkedUpfront] });
        },
        ...queue,
      });
      report.queue.unshift(...results.map((r) => queueSummary(r.item, {
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.error ? { error: r.error } : {}),
        ...(r.settle ? { settle: r.settle } : {}),
      })));
      if (queueFile) writeQueueStatus(queueFile, { startedAt, results: [...results, ...parkedUpfront], done: true });
    }
  } finally {
    if (!dryRun) {
      try {
        fs.unlinkSync(lock);
      } catch {
        /* */
      }
    }
  }
  if (dryRun) {
    report.logFile = null;
    return report;
  }
  fs.mkdirSync(resolvedLogDir, { recursive: true });
  const logFile = path.join(resolvedLogDir, `resume-${now.toISOString().replace(/[:.]/g, "-")}.log`);
  fs.writeFileSync(logFile, `${JSON.stringify(report, null, 2)}\n`);
  report.logFile = logFile;
  return report;
}

/**
 * Parent verification, at most once per done. It ran on every reconcile,
 * unlocked: on runs s4ji and 0pwq a second verifier overlapped the first, so
 * VERIFICATION.json said pass on runs STATE had failed, and side-effecting
 * commands (npm ci) ran again.
 */
function verifyDoneOnce(runId, classified) {
  const mb = mailboxDir(runId);
  const statusMtimeMs = readMailboxStatusIdentity(runId).mtimeMs;
  const seen = loadState(runId);
  let report = recordedVerdict(seen, statusMtimeMs);
  if (!report) {
    const release = acquireVerificationLock(mb, seen?.verify);
    if (!release) return { status: "watching", pending: "verification" };
    try {
      // Under the lock: another verifier may just have finished, or the run
      // been decided. A decided run's evidence is never rewritten.
      const state = loadState(runId);
      report = recordedVerdict(state, statusMtimeMs);
      if (!report) {
        // A done adopted unverified (gc, runs resume) carries a pending stamp
        // and is verified once, for the record only: its STATE stays done,
        // since terminal is final. A done without the stamp is left alone, and
        // a gone cwd keeps the stamp rather than record a fail it never earned.
        const decided = TERMINAL_RUN_STATUSES.has(state?.status);
        const recordOnly = state?.status === "done" && state.verification?.pending && fs.existsSync(state.cwd || "");
        if (decided && !recordOnly) return classified;
        report = runParentVerification(runId, state, { mailboxDir, atomicWriteJson, statusMtimeMs });
        // The verdict that counts goes where only the parent writes, before the
        // lock is released; mailbox/VERIFICATION.json is the evidence copy.
        updateState(runId, (s) => {
          // started_at, not at, is what a later STATUS write is ordered against:
          // a STATUS rewritten while the command ran is not what it judged.
          s.verification = { verdict: report.verdict, status_mtime_ms: statusMtimeMs, started_at: report.startedAt, at: report.finishedAt };
          return s;
        });
      }
    } finally {
      release();
    }
  }
  if (report.verdict !== "fail") return classified;
  return { status: "failed", error: "parent verification failed", resultPath: classified.resultPath };
}

function reconcileMailbox(runId) {
  const state = loadState(runId);
  let classified = classifyMailbox(runId);

  if (classified.status === "done" && state?.verify?.command?.length) {
    classified = verifyDoneOnce(runId, classified);
  }

  let resolved = resolveRunState(state, classified);
  if (resolved.changed) {
    resolved = persistResolvedRunStatus(runId, resolved.classified);
  }
  return resolved;
}

function cleanupTerminalWorker(state, classified, stopTmux) {
  const status = classified?.status || state?.status;
  if (!TERMINAL_RUN_STATUSES.has(status)) return false;
  const session = state?.worker?.tmux;
  if (!session) return false;
  stopTmux(session);
  return true;
}

export function waitMailbox(runId, {
  ceilingSec = 3600,
  stopTmux = stopTmuxSession,
  observe = true,
  pollSec,
  silenceSec,
  spawnObserver: spawnObserverFn,
} = {}) {
  let resolved = reconcileMailbox(runId);
  if (
    TERMINAL_RUN_STATUSES.has(resolved.state.status) ||
    ["done", "failed", "cancelled", "question"].includes(resolved.classified?.status)
  ) {
    cleanupTerminalWorker(resolved.state, resolved.classified, stopTmux);
    return { waitExit: 0, classified: resolved.classified };
  }

  // A watcher is attached again: the resume's marker has done its job.
  try {
    fs.unlinkSync(path.join(mailboxDir(runId), "REATTACH_WATCHER"));
  } catch {
    // none set
  }

  let observerChild = null;
  try {
    if (observe) {
      if (spawnObserverFn) {
        observerChild = spawnObserverFn(runId);
      } else {
        // Lazy import avoided — spawn node child directly to keep waitMailbox sync.
        const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "observe.mjs");
        const observerEnv = { ...process.env };
        if (pollSec != null && Number(pollSec) > 0) {
          observerEnv.TEAM_UP_OBSERVER_POLL_SEC = String(pollSec);
        }
        if (silenceSec != null && Number(silenceSec) > 0) {
          observerEnv.TEAM_UP_OBSERVER_SILENCE_SEC = String(silenceSec);
        }
        observerChild = spawn(process.execPath, [script, runId], {
          stdio: "ignore",
          detached: false,
          env: observerEnv,
        });
      }
    }

    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/wait-mailbox.sh");
    // Same grace as classifyMailbox: the script sleeps through a done whose
    // RESULT is still due instead of waking at once, over and over.
    const resultArgs = ["--result-grace-sec", String(RESULT_GRACE_MS / 1000)];
    const deadline = Date.now() + ceilingSec * 1000;
    let waitExit;
    for (;;) {
      const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const r = spawnSync(script, [mailboxDir(runId), "--ceiling-sec", String(left), ...resultArgs], { encoding: "utf8" });
      waitExit = r.status ?? 1;
      resolved = reconcileMailbox(runId);
      if (waitExit !== 0 || !resolved.classified?.pending || Date.now() >= deadline) break;
      // Woke while still pending — the script rounds the grace to whole
      // seconds, or another watcher is verifying this done: a short pause,
      // not a hot loop.
      sleepMs(1000);
    }
    // Still pending at the ceiling: the parent waits again, nothing is decided.
    if (resolved.classified?.pending && waitExit === 0) waitExit = 2;
    cleanupTerminalWorker(resolved.state, resolved.classified, stopTmux);
    return { waitExit, classified: resolved.classified };
  } finally {
    if (observerChild && observerChild.exitCode === null) {
      observerChild.kill("SIGTERM");
    }
  }
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  if (i === -1 || i + 1 >= args.length) return undefined;
  return args[i + 1];
}

function printClassified(c) {
  console.log(`status: ${c.status}`);
  if (c.question) console.log(`question: ${c.question}`);
}

function cmdCreate(args) {
  const promptFile = argValue(args, "--prompt-file");
  const cwd = argValue(args, "--cwd");
  const role = argValue(args, "--role");
  const parentCli = argValue(args, "--parent-cli");
  const parentAttach = argValue(args, "--parent-attach");
  const workerCli = argValue(args, "--worker-cli");
  // Either both parent flags or neither: half a parent is a typo, not a choice.
  if (!cwd || !role || !parentCli !== !parentAttach || !workerCli || !promptFile) {
    console.error(
      "usage: runs.mjs create --cwd <dir> --role <role> [--parent-cli <cli> --parent-attach <mode>]"
      + " [--parent-session <id>] [--parent-tmux <name>] --worker-cli <cli>"
      + " [--worker-model <model>] [--worker-tmux <name>] --prompt-file <file> [--project <id>]"
      + " [--title <text>] [--verify-command <shell words>] [--verify-runs N]",
    );
    process.exit(1);
  }
  const prompt = fs.readFileSync(promptFile, "utf8");
  const verifyCommandRaw = argValue(args, "--verify-command");
  const verifyRunsRaw = argValue(args, "--verify-runs");
  let verify;
  if (verifyCommandRaw) {
    verify = { command: parseVerifyCommand(verifyCommandRaw) };
    if (verifyRunsRaw) {
      verify.runs = Number(verifyRunsRaw);
      if (!Number.isInteger(verify.runs) || verify.runs < 1) {
        throw new Error(`--verify-runs must be a whole number of at least 1, got ${verifyRunsRaw}`);
      }
    }
  }
  const state = createRun({
    cwd,
    project: argValue(args, "--project"),
    role,
    // No flags: the session that runs this command, if it registered.
    parent: parentCli
      ? {
          cli: parentCli,
          sessionId: argValue(args, "--parent-session"),
          tmux: argValue(args, "--parent-tmux"),
          attach: parentAttach,
          detected_by: "flag",
        }
      : detectParent(),
    worker: {
      cli: workerCli,
      model: argValue(args, "--worker-model"),
      tmux: argValue(args, "--worker-tmux"),
    },
    prompt,
    verify,
    title: argValue(args, "--title"),
  });
  console.log(`runId: ${state.runId}`);
  console.log(`dir: ${runDir(state.runId)}`);
  console.log(`mailbox: ${mailboxDir(state.runId)}`);
}

function cmdClassify(args) {
  const runId = args[0];
  if (!runId) {
    console.error("usage: runs.mjs classify <runId>");
    process.exit(1);
  }
  printClassified(classifyMailbox(runId));
}

function cmdAnswer(args) {
  const runId = args[0];
  const text = argValue(args, "--text");
  const file = argValue(args, "--file");
  if (!runId || (!text && !file)) {
    console.error("usage: runs.mjs answer <runId> --text <text> | --file <path>");
    process.exit(1);
  }
  const body = text ?? fs.readFileSync(file, "utf8");
  writeAnswer(runId, body);
}

function cmdSetStatus(args) {
  const [runId, status] = args;
  if (!runId || !status) {
    console.error("usage: runs.mjs set-status <runId> <status> [--reason <text>]");
    process.exit(1);
  }
  // A worker closing its own run writes the mailbox only, like the STATUS
  // write its prompt names: STATE is the reconciler's, which applies the
  // RESULT grace window and parent verification first. Parents and humans
  // (no marker, or another run's id) still decide STATE directly.
  if (process.env.TEAMUP_WORKER && process.env.TEAMUP_RUN_ID === runId) {
    const reason = argValue(args, "--reason");
    setWorkerMailboxStatus(runId, status, { reason });
    return;
  }
  setStatus(runId, status, { reason: argValue(args, "--reason") });
}

function cmdOutcome(args) {
  if (args[0] === "--summary") {
    for (const row of outcomeSummary()) {
      console.log(
        `${row.role}: merged ${row.merged}, discarded ${row.discarded}, `
        + `unrecorded ${row.unrecorded} (of ${row.total})`
      );
    }
    return;
  }
  const [runId, outcome] = args;
  const note = argValue(args, "--note");
  if (!runId || !outcome) {
    console.error(
      `usage: runs.mjs outcome <runId> <${RUN_OUTCOMES.join("|")}> [--note <text>] | outcome --summary`
    );
    process.exit(1);
  }
  const state = setOutcome(runId, outcome, { note });
  console.log(`${runId}: ${state.outcome.value}`);
}

/** Backlog of clones under the tasks roots whose runs are merged/discarded. Dry run unless --apply. */
function cmdSweepClones(args) {
  const apply = args.includes("--apply");
  const rows = sweepClones({ states: listAllStates({ onCorrupt: () => {} }), apply });
  const gb = (b) => (b / 1e9).toFixed(2);
  const sum = (kind) => rows.filter((r) => r.kind === kind).reduce((n, r) => n + r.bytes, 0);
  const count = (kind) => rows.filter((r) => r.kind === kind).length;
  if (args.includes("--json")) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  for (const r of rows.filter((x) => x.kind !== "no_outcome")) {
    console.log(`${r.kind.padEnd(12)} ${gb(r.bytes).padStart(6)} GB  ${r.dir}${r.reason ? `  (${r.reason})` : ""}`);
  }
  const done = apply ? "removed" : "would_remove";
  console.log(`${tasksRoots().join(" + ")}: ${done} ${count(done)} clones, ${gb(sum(done))} GB · kept ${count("kept")} (${gb(sum("kept"))} GB)`
    + ` · no outcome recorded ${count("no_outcome")} (${gb(sum("no_outcome"))} GB)${apply ? "" : " · dry run, --apply deletes"}`);
}

function cmdCollect(args) {
  const runId = args[0];
  if (!runId || runId.startsWith("--")) {
    console.error("usage: runs.mjs collect <runId> [--note <text>]");
    process.exitCode = 1;
    return;
  }
  const state = markCollected(runId, { note: argValue(args, "--note") });
  console.log(`${runId}: collected ${state.collected.at}`);
}

function cmdUncollected(args) {
  const daysRaw = argValue(args, "--days");
  const days = args.includes("--all") ? null
    : daysRaw === undefined ? DEFAULT_UNCOLLECTED_DAYS : Number(daysRaw);
  if (days !== null && (!Number.isFinite(days) || days <= 0)) {
    console.error("usage: runs.mjs uncollected [--days N | --all] [--json]");
    process.exitCode = 1;
    return;
  }
  const runs = findUncollectedRuns({ days });
  if (args.includes("--json")) {
    console.log(JSON.stringify({ days, runs }, null, 2));
  } else {
    for (const r of runs) {
      console.log(`${r.runId}  ${r.status}  ${r.role ?? "-"}  finished=${r.finishedAt}  ${r.result ?? "(no result file)"}`);
    }
  }
  // Exit 1 when something waits, so a session-start hook can branch on it.
  process.exitCode = runs.length ? 1 : 0;
}

function cmdWait(args) {
  const runId = args[0];
  const ceilingRaw = argValue(args, "--ceiling-sec");
  if (!runId) {
    console.error("usage: runs.mjs wait <runId> [--ceiling-sec N]");
    process.exit(1);
  }
  const ceilingSec = ceilingRaw ? Number(ceilingRaw) : 3600;
  const { waitExit, classified } = waitMailbox(runId, { ceilingSec });
  printClassified(classified);
  process.exitCode = waitExit;
}

/**
 * Judge the restart before anything comes back up. Never blocks the resume: a
 * report that cannot be made is a line on stderr, and the runs still resume.
 */
function reportRestart({ dryRun }) {
  try {
    const restart = analyzeRestart({
      telemetryDir: telemetryDir(process.env),
      logDir: debugLogDir(process.env),
      thresholds: telemetryConfig(process.env).verdict,
      write: !dryRun,
    });
    if (restart) for (const line of formatRestartReport(restart)) console.log(line);
    return restart;
  } catch (error) {
    console.error(`restart report failed: ${error.message || error}`);
    return null;
  }
}

/**
 * What a resume may start: the verdict's budget over what the machine holds,
 * and the live admission check each start goes through. A team_up_suspected
 * restart also leaves its budget behind as a cap on normal launches, once per
 * restart, until `team-up admission reset` or 24 h without a refusal.
 */
export async function resumeAdmission(restartReport, { env = process.env, dryRun = false, now = new Date() } = {}) {
  const {
    admissionConfig, applyRestartCap, checkAdmission, currentCap, deriveLimits,
  } = await import("../admission/admission.mjs");
  const { resumeBudget } = await import("../admission/scheduler.mjs");
  const { workerFootprint } = await import("../telemetry/stats.mjs");
  const { takeSample } = await import("../telemetry/sample.mjs");
  const config = admissionConfig(env);
  const footprint = workerFootprint({ dir: telemetryDir(env), now });
  const sample = await takeSample();
  const limits = deriveLimits({ footprint, memTotalKb: sample.mem?.MemTotal, config, cap: currentCap({ env, now }) });
  const verdict = restartReport?.verdict ?? null;
  const workersLast = restartReport?.window?.workers_last ?? null;
  const budget = resumeBudget({ verdict, maxWorkers: limits.max_workers, workersLast });
  if (verdict === "team_up_suspected" && !dryRun) {
    applyRestartCap({ maxWorkers: budget, verdict, restartId: restartReport.previous_boot_id ?? restartReport.path, env, now });
  }
  const before = workersLast == null ? "" : `, ${workersLast} before the restart`;
  return {
    budget,
    running: sample.workers.length,
    verdict,
    limits,
    budgetReason: `resume budget ${budget} worker(s) (${verdict ?? "no restart report"}${before}; limit ${limits.max_workers}: ${limits.reason})`,
    check: (item) => checkAdmission({ cli: item.action?.cli ?? null, env, config, footprint }),
  };
}

/** Due resource waits replay only their stored dispatch action. */
export async function resumeDueCapacityWaits({ dryRun = false, reason = null, log = console.log } = {}) {
  const { resumeDueWaits, listDueWaits } = await import("../supervisor/waits.mjs");
  const waitReason = reason ?? "resources";
  const due = listDueWaits({ now: new Date().toISOString(), reason: waitReason });
  if (dryRun) {
    for (const id of due) log(`would_resume_resource_wait: ${id}`);
    return [];
  }
  if (!due.length) return [];
  const { checkAdmission } = await import("../admission/admission.mjs");
  const now = new Date().toISOString();
  const results = await resumeDueWaits({
    now,
    reason: waitReason,
    admit: (state) => checkAdmission({ cli: state.worker?.cli ?? state.runtime?.cli ?? null }),
    executeAction: (action, state) => executeResumeAction(action, state),
  });
  for (const r of results) {
    if (r.resumed) log(`resumed_resource_wait: ${r.runId}`);
    else if (r.reason !== "one_start_per_pass") log(`deferred_resource_wait: ${r.runId} reason=${r.reason || "unknown"}`);
  }
  return results;
}

async function cmdResume(args) {
  const dryRun = args.includes("--dry-run");
  const { readQueueStatus, formatQueueStatus, resumeQueuePath } = await import("../admission/scheduler.mjs");
  // A boot resume may still be working through its queue: say where it is
  // instead of failing on its lock.
  if (!dryRun) {
    const raw = readMaybe(resumeLockPath());
    const holder = Number.parseInt(String(raw ?? "").trim(), 10);
    if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && isPidAlive(holder)) {
      for (const line of formatQueueStatus(readQueueStatus(resumeQueuePath()))) console.log(line);
      console.log(`a resume is running (pid ${holder}); this one did nothing`);
      return;
    }
  }
  const restartReport = reportRestart({ dryRun });
  let admission = null;
  if (!args.includes("--all-at-once")) {
    try {
      admission = await resumeAdmission(restartReport, { dryRun });
    } catch (error) {
      // Staggering is a guard; a broken config should not strand every run.
      console.error(`admission unavailable, resuming without it: ${error.message || error}`);
    }
  }
  if (admission) console.log(admission.budgetReason);
  const report = await resumeAll({ dryRun, restartReport, admission, queueFile: dryRun ? null : resumeQueuePath() });
  for (const r of report.runs) {
    console.log(`runId: ${r.runId} status: ${r.status}${r.deferred ? " deferred" : ""}`);
    for (const a of r.actions) {
      const parts = [`  action: ${a.kind}`];
      if (a.tmux) parts.push(`tmux=${a.tmux}`);
      if (a.runId) parts.push(`runId=${a.runId}`);
      console.log(parts.join(" "));
    }
  }
  for (const p of report.parents) {
    const parts = [`parent: ${p.key} delivery: ${p.delivery} runs: ${p.runIds.join(",")}`];
    if (p.tmux) parts.push(`tmux=${p.tmux}`);
    if (p.pending) parts.push(`pending=${p.pending}`);
    if (p.error) parts.push(`error=${p.error}`);
    console.log(parts.join(" "));
    // Nobody else will tell a parent team-up could not reach.
    if (p.delivery === "none" || p.delivery === "alive" || dryRun) {
      for (const line of p.message.trimEnd().split("\n")) console.log(`  | ${line}`);
    }
  }
  for (const q of report.queue) {
    const extra = q.reason ?? q.error ?? q.settle ?? "";
    console.log(`queue: ${q.status} ${q.label}${extra ? ` (${extra})` : ""}`);
  }
  try {
    await resumeDueCapacityWaits({ dryRun });
  } catch (e) {
    console.error(`capacity resume error: ${e.message || e}`);
  }
  console.log(`log: ${report.logFile}`);
}

/**
 * Mark first, then stop the worker's tmux: the headless wrapper's SIGHUP path
 * skips its closeout, so the status stays cancelled. A cancel that only marked
 * the run left the CLI and its tools spending quota (2026-10-09).
 */
export function cancelRun(runId, { stopTmux = stopTmuxSession } = {}) {
  const state = setStatus(runId, "cancelled");
  if (state.worker?.tmux) stopTmux(state.worker.tmux);
  return state;
}

function cmdCancel(args) {
  const runId = args[0];
  if (!runId) {
    console.error("usage: runs.mjs cancel <runId>");
    process.exit(1);
  }
  cancelRun(runId);
  console.log(`cancelled ${runId}`);
}

async function cmdGc(args) {
  const dryRun = args.includes("--dry-run");
  const { gcRuns } = await import("./gc.mjs");
  const report = gcRuns({ dryRun });
  for (const item of report.runs) {
    console.log(`runId: ${item.runId} action: ${dryRun ? `would_${item.action}` : item.action}`);
  }
  // Session records of exited CLIs or earlier boots would name dead parents.
  for (const file of pruneSessionRecords({ dryRun })) {
    console.log(`session: ${path.basename(file, ".json")} action: ${dryRun ? "would_prune" : "pruned"}`);
  }
  for (const session of report.idle_sessions?.killed || []) {
    console.log(`session: ${session} action: ${dryRun ? "would_kill_idle" : "kill_idle"}`);
  }
  const expiredMarks = report.expired_marks?.pruned || [];
  if (expiredMarks.length) {
    console.log(`usage-marks: ${dryRun ? "would_prune" : "pruned"} count=${expiredMarks.length}`);
  }
  // Runs parked for want of memory start here, or they wait for the next
  // `runs resume`. Not while a resume holds the lock: it runs its own queue.
  if (dryRun) {
    await resumeDueCapacityWaits({ dryRun, reason: "resources" });
    return;
  }
  try {
    acquireResumeLock();
  } catch {
    return;
  }
  try {
    await resumeDueCapacityWaits({ reason: "resources" });
  } catch (e) {
    console.error(`resource wait resume error: ${e.message || e}`);
  } finally {
    try {
      fs.unlinkSync(resumeLockPath());
    } catch {
      /* */
    }
  }
}

async function cmdResumeInstall() {
  const { installResumeUnit } = await import("./resume-unit.mjs");
  const { lingerEnabled } = await import("../telemetry/timer.mjs");
  const result = installResumeUnit();
  console.log(`service: ${result.servicePath}`);
  console.log("runs at the next boot: `runs resume --boot`");
  if (lingerEnabled() !== true) {
    console.log("linger is off: the unit only runs once you log in. Enable with: loginctl enable-linger $USER");
  }
}

async function cmdGcInstall() {
  const { installGcTimer } = await import("./gc-timer.mjs");
  const result = installGcTimer();
  console.log(`service: ${result.servicePath}`);
  console.log(`timer: ${result.timerPath}`);
}

/**
 * Report runs that are stuck, without touching them.
 *
 * gc records stale candidates without failing them. Terminal-less and
 * protected runs remain visible here for a human to decide.
 */
function cmdStale(args) {
  const hoursArg = args[args.indexOf("--hours") + 1];
  const hours = args.includes("--hours") ? Number(hoursArg) : null;
  if (hours !== null && (!Number.isFinite(hours) || hours <= 0)) {
    console.error("usage: runs.mjs stale [--hours N] [--json]");
    process.exitCode = 1;
    return;
  }
  const thresholdMs = hours === null ? DEFAULT_THRESHOLD_MS : hours * 3_600_000;
  const runs = findStaleRuns({ thresholdMs });
  const orphans = findOrphanSessions({ listSessions: listTmuxSessions });

  if (args.includes("--json")) {
    console.log(JSON.stringify({ threshold_hours: thresholdMs / 3_600_000, runs, orphan_sessions: orphans }, null, 2));
  } else {
    for (const r of runs) {
      const silent = r.silent_hours === null ? "never" : `${r.silent_hours}h`;
      console.log(`${r.runId}  ${r.status}  age=${r.age_hours}h  silent=${silent}  ${r.reasons.join("; ")}`);
    }
    for (const name of orphans) console.log(`orphan session: ${name}`);
  }
  // Exit 1 when there is something to look at, so a cron wrapper can branch on
  // it without parsing the output.
  process.exitCode = runs.length || orphans.length ? 1 : 0;
}

const HANDLERS = {
  create: cmdCreate,
  classify: cmdClassify,
  answer: cmdAnswer,
  "set-status": cmdSetStatus,
  outcome: cmdOutcome,
  "sweep-clones": cmdSweepClones,
  collect: cmdCollect,
  uncollected: cmdUncollected,
  wait: cmdWait,
  resume: cmdResume,
  cancel: cmdCancel,
  gc: cmdGc,
  "gc-install": cmdGcInstall,
  "resume-install": cmdResumeInstall,
  stale: cmdStale,
};

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const handler = HANDLERS[cmd];
  if (!handler) {
    console.error(`usage: runs.mjs <${Object.keys(HANDLERS).join("|")}> [options]`);
    process.exitCode = 1;
    return;
  }
  await handler(args);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}


import { writeTypedResult as writeTypedResultImpl, validateResult } from "../specialists/request.mjs";
import { buildCommand, guardWorkerArgv, headlessArgv } from "../roster/command.mjs";
import { configPath, loadJson } from "../roster/config.mjs";
import { detectParent, pruneSessionRecords } from "./parent.mjs";
import { writePendingWakeup } from "./pending.mjs";
import { orderQueue, runQueue, writeQueueStatus } from "../admission/scheduler.mjs";
import {
  buildParentPlan,
  overflowPath,
  parentResumeArgv,
  renderParentWakeup,
  workerOutcome,
  writeOverflow,
} from "./wakeup.mjs";

export function writeTypedResult(runId, result) {
  return writeTypedResultImpl(runId, result, {
    runDir,
    atomicWriteJson,
    atomicWriteText,
    setStatus,
    classifyMailbox,
  });
}

export { validateResult };
