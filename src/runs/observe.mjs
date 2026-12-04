#!/usr/bin/env node
// observe.mjs — adaptive pane observation loop for waitMailbox.
// Polls tmux, detects stalls, calls a roster observer judge, verifies proposals in code.

import { cliModelFor } from "../roster/config.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  atomicWriteText,
  captureTmuxPane,
  loadState,
  mailboxDir,
  questionBlocks,
  setStatus,
} from "./runs.mjs";
import { pick } from "../roster/chain.mjs";
import { loadJson, requireRoster, usagePath } from "../roster/config.mjs";

export const DEFAULT_POLL_SEC = 5;
export const DEFAULT_STALL_TICKS = 3;
export const DEFAULT_SILENCE_SEC = 900;
export const JUDGE_TIMEOUT_MS = 60_000;
export const MAX_AUTO_ANSWERS = 3;
export const PANE_TAIL_BYTES = 8 * 1024;
export const OBSERVER_PID_FILE = "OBSERVER.pid";
export const OBSERVATION_LOG_FILE = "OBSERVATION.log";
export const MAX_KEYS_PER_ANSWER = 8;
export const MAX_STALL_EPISODES = 3;

/**
 * Mailbox files only the worker writes: the evidence that it is alive.
 * Everything else there is the parent's or the observer's — PROMPT.md,
 * ANSWER.md, VERIFICATION.json, locks, the observer's own QUESTIONS.md — and
 * counting it made every fresh run look alive for 900 s, so the judge's first
 * "answer" was always downgraded to wait. STATUS is left out: the parent
 * writes it at dispatch and on every answer, and a worker's own STATUS write
 * comes with a HEARTBEAT.
 */
export const WORKER_ACTIVITY_FILES = ["HEARTBEAT", "RESULT.md", "RESULT.json", "CHECKPOINT.json", "QUESTIONS.md"];

/**
 * Silence restarts when the worker writes, and when the parent hands it
 * something (STATUS at dispatch, on an answer): a worker that has not written
 * yet is new, not silent.
 */
const SILENCE_FILES = [...WORKER_ACTIVITY_FILES, "STATUS"];

export const ALLOWED_KEYS = new Set([
  "Enter", "Escape", "Up", "Down", "Left", "Right", "Tab", "Space",
  "y", "n", "1", "2", "3", "4", "5", "6", "7", "8", "9",
]);

export const DENY_PATTERNS = [
  /\blogin\b/i,
  /\bsign\s*in\b/i,
  /\bauthenticate\b/i,
  /\bdevice\s*code\b/i,
  /\bverification\s*code\b/i,
  /\bapi\s*key\b/i,
  /\btoken\b/i,
  /\bpassword\b/i,
  /\bbilling\b/i,
  /\bpayment\b/i,
  /\bsubscribe\b/i,
  /\bupgrade\s*plan\b/i,
];

const VALID_STATES = new Set([
  "working", "waiting_input", "finished", "crashed", "login_required", "unknown",
]);
const VALID_ACTIONS = new Set(["wait", "answer", "escalate"]);
/** observerTick events that end in the judge or an escalation. */
const STALL_EVENTS = new Set(["stall_detected", "post_answer_stall", "stall_ceiling_escalate"]);

/** Trim trailing whitespace per line; preserve spinners and counters. */
export function normalizePaneText(text) {
  return String(text || "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n");
}

export function paneFingerprint(text) {
  return normalizePaneText(text);
}

export function tailPane(text, maxBytes = PANE_TAIL_BYTES) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return buf.toString("utf8");
  return buf.subarray(buf.length - maxBytes).toString("utf8");
}

export function matchesDenyPattern(pane) {
  const text = String(pane || "");
  return DENY_PATTERNS.some((re) => re.test(text));
}

/**
 * The pane lines a deny pattern matched, trimmed, deduped and sorted — the
 * identity of a finding. A spinner or clock elsewhere on screen leaves it
 * unchanged; a new credential line changes it. "" when nothing matches.
 */
export function denyFinding(pane) {
  const lines = String(pane || "").split("\n").map((l) => l.trim()).filter((l) => l && matchesDenyPattern(l));
  return [...new Set(lines)].sort().join("\n");
}

export function parseJudgeJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return { ok: false, error: "empty judge output" };

  const tryParse = (slice) => {
    try {
      return JSON.parse(slice);
    } catch {
      return null;
    }
  };

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return { ok: false, error: "no JSON object in judge output" };
  }

  const outer = tryParse(raw.slice(start, end + 1));
  if (!outer) {
    return { ok: false, error: "malformed JSON in judge output" };
  }

  // Cursor returns { type, result }; agy returns { response }. Both carry the
  // judge verdict as JSON text inside their outer print-mode envelope.
  const innerText = outer.type === "result" && typeof outer.result === "string"
    ? outer.result
    : typeof outer.response === "string" ? outer.response : null;
  if (innerText !== null) {
    const innerStart = innerText.indexOf("{");
    const innerEnd = innerText.lastIndexOf("}");
    if (innerStart !== -1 && innerEnd > innerStart) {
      const inner = tryParse(innerText.slice(innerStart, innerEnd + 1));
      if (inner && typeof inner.state === "string") {
        return { ok: true, verdict: inner };
      }
    }
    const innerDirect = tryParse(innerText.trim());
    if (innerDirect && typeof innerDirect.state === "string") {
      return { ok: true, verdict: innerDirect };
    }
  }

  if (typeof outer.state === "string") {
    return { ok: true, verdict: outer };
  }

  return { ok: false, error: "no verdict object in judge output" };
}

export function validateVerdictShape(verdict) {
  if (!verdict || typeof verdict !== "object") {
    return { ok: false, error: "verdict is not an object" };
  }
  if (!VALID_STATES.has(verdict.state)) {
    return { ok: false, error: `unknown state: ${verdict.state}` };
  }
  if (!VALID_ACTIONS.has(verdict.action)) {
    return { ok: false, error: `unknown action: ${verdict.action}` };
  }
  if (verdict.action === "answer") {
    if (!Array.isArray(verdict.keys) || verdict.keys.length === 0) {
      return { ok: false, error: "answer action requires non-empty keys array" };
    }
  }
  return { ok: true };
}

function claudeTrustAnswerMatches(verdict, pane, ctx) {
  if (ctx.cli !== "claude" || !ctx.cwd || verdict.action !== "answer") return false;
  const trustKeys = claudeTrustPromptKeys(pane, ctx.cwd);
  if (!trustKeys) return false;
  const proposed = verdict.keys ?? [];
  return proposed.length === trustKeys.length
    && proposed.every((key, i) => key === trustKeys[i]);
}

/**
 * Code-side verification. Returns { action, reason, verdict }.
 * @param {object} ctx — { autoAnswerCount, answeredPanes: Set<string>, cwd?, cli? }
 */
export function verifyVerdict(verdict, pane, ctx = {}) {
  const shape = validateVerdictShape(verdict);
  if (!shape.ok) {
    return {
      action: "escalate",
      reason: shape.error,
      question: `Observer judge returned invalid verdict: ${shape.error}`,
      verdict,
    };
  }

  if (verdict.state === "unknown") {
    return {
      action: "escalate",
      reason: "unknown state",
      question: verdict.question || "Worker pane stalled with unknown state.",
      verdict,
    };
  }

  if (verdict.state === "login_required") {
    return {
      action: "escalate",
      reason: "login_required state",
      question: verdict.question || "Login or authentication required.",
      verdict,
    };
  }

  if (verdict.action === "wait") {
    return { action: "wait", reason: "judge said wait", verdict };
  }

  if (verdict.action === "escalate") {
    return {
      action: "escalate",
      reason: "judge requested escalate",
      question: verdict.question || "Worker pane needs human attention.",
      verdict,
    };
  }

  // action === "answer" — deny patterns block auto-answer only, not wait/escalate.
  const finding = denyFinding(pane);
  if (finding) {
    // A human already answered this exact finding. Re-escalating it is the
    // loop that ate a reviewer's whole budget; answering it is still not ours.
    if (ctx.approvedFindings?.has(finding)) {
      return { action: "wait", reason: "deny finding already answered by a human", verdict };
    }
    return {
      action: "escalate",
      reason: "deny pattern matched in pane",
      question: verdict.question || "Pane contains credential or billing wording; human required.",
      finding,
      verdict,
    };
  }

  const silenceSec = ctx.silenceSec ?? DEFAULT_SILENCE_SEC;
  const mailboxAgeSec = ctx.mailboxAgeSec ?? Infinity;
  const trustAnswer = claudeTrustAnswerMatches(verdict, pane, ctx);
  if (mailboxAgeSec < silenceSec && !trustAnswer) {
    return {
      action: "wait",
      reason: "mailbox fresh; worker likely alive despite frozen pane",
      verdict,
    };
  }

  const fp = paneFingerprint(pane);
  if (ctx.answeredPanes?.has(fp)) {
    return {
      action: "escalate",
      reason: "repeat-pane guard",
      question: "Observer already answered this pane; not repeating.",
      verdict,
    };
  }

  if ((ctx.autoAnswerCount ?? 0) >= MAX_AUTO_ANSWERS) {
    return {
      action: "escalate",
      reason: "auto-answer cap reached",
      question: verdict.question || `Auto-answer cap (${MAX_AUTO_ANSWERS}) reached.`,
      verdict,
    };
  }

  if (verdict.keys.length > MAX_KEYS_PER_ANSWER) {
    return {
      action: "escalate",
      reason: `too many keys: ${verdict.keys.length} (max ${MAX_KEYS_PER_ANSWER})`,
      question: `Judge proposed ${verdict.keys.length} keys; max is ${MAX_KEYS_PER_ANSWER}.`,
      verdict,
    };
  }

  for (const key of verdict.keys) {
    if (!ALLOWED_KEYS.has(key)) {
      return {
        action: "escalate",
        reason: `disallowed key: ${key}`,
        question: `Judge proposed non-allowlisted key "${key}".`,
        verdict,
      };
    }
  }

  return { action: "answer", reason: "verified answer", verdict, keys: verdict.keys };
}

/**
 * The folder Claude Code's workspace-trust dialog names, or null when the pane
 * is not that dialog: "Accessing workspace:" above, its "Yes, I trust this
 * folder" option and key hint the last lines on screen (all 53 captures in
 * OBSERVATION.log, 2026-09/10). Claude Code hard-wraps a long path at the pane
 * width and `capture-pane -J` joins only soft wraps, so the path's lines up to
 * the next blank one are joined: an 85-char clone path read as its first 78
 * chars, the fast path missed it and the judge asked Benni to trust the clone.
 * Ink wraps at spaces and the join drops them, so a cwd with a space never
 * matches (fails safe; spender clone paths have none). The last dialog on
 * screen counts, not a stale one scrolled above it.
 */
export function claudeTrustWorkspace(pane) {
  const lines = normalizePaneText(pane).split("\n").map((l) => l.trim());
  const at = lines.lastIndexOf("Accessing workspace:");
  const [yes, hint] = lines.filter(Boolean).slice(-2);
  if (at === -1 || !/^(❯ )?Yes, I trust this folder$/.test(yes) || hint !== "Enter to confirm · Esc to cancel") return null;
  const from = lines.findIndex((l, i) => i > at && l);
  return lines.slice(from, lines.indexOf("", from)).join("");
}

/**
 * Claude Code's workspace-trust dialog, exactly as 20 claude workers sat on it
 * for 15-20 min each until the judge pressed [Down, Enter] past the 900 s
 * stall threshold (OBSERVATION.log, 2026-09; fixtures in test/runs/fixtures).
 * Only that screen matches: "No, exit" selected, and the workspace named is
 * the run's own cwd. Returns the keys, or null. The "No, continue without
 * these permissions" variant (a repo with a headersHelper; none here) is
 * deliberately not answered: the run fails instead.
 */
export function claudeTrustPromptKeys(pane, cwd) {
  const shown = claudeTrustWorkspace(pane);
  const options = normalizePaneText(pane).split("\n").map((l) => l.trim()).filter(Boolean).slice(-3, -1);
  if (shown === null || options.join("\n") !== "❯ No, exit\nYes, I trust this folder") return null;
  let real = null;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    // a cwd that is gone cannot be the one on screen under another name
  }
  return shown === cwd || shown === real ? ["Down", "Enter"] : null;
}

/** Why answerClaudeTrustPrompt leaves the dialog on screen, or null when it answers it. */
export function trustPromptDecline({ state, loop, capture }) {
  if (state.worker?.cli !== "claude") return "the worker is not Claude Code";
  if (!claudeTrustPromptKeys(capture, state.cwd)) return "it names a folder other than the run's cwd, or its cursor is not on \"No, exit\"";
  if (loop.answeredPanes.has(paneFingerprint(capture))) return "it was confirmed once and is still showing";
  if (matchesDenyPattern(capture)) return "the screen shows credential or billing wording";
  if (loop.autoAnswerCount >= MAX_AUTO_ANSWERS) return "the observer's auto-answer cap is reached";
  return null;
}

/**
 * Answer that dialog at once: no judge call, no stall wait. Same bookkeeping
 * as a judged answer (cap, repeat-pane guard, post-answer stall escalation),
 * and the deny patterns still apply. Never writes ~/.claude.json.
 */
export function answerClaudeTrustPrompt({ runId, state, loop, capture, deps = {} }) {
  if (trustPromptDecline({ state, loop, capture })) return false;
  const keys = claudeTrustPromptKeys(capture, state.cwd);
  const fp = paneFingerprint(capture);
  const {
    log = (entry) => appendObservationLog(runId, entry, deps),
    sendKeys = (k) => sendTmuxKeys(state.worker.tmux, k, deps),
  } = deps;
  sendKeys(keys);
  loop.answeredPanes.add(fp);
  loop.autoAnswerCount += 1;
  loop.awaitingPostAnswer = true;
  loop.postAnswerTicks = 0;
  log({
    kind: "action",
    action: "answer",
    reason: "claude workspace trust prompt for the run's cwd",
    keys,
    auto_answer_count: loop.autoAnswerCount,
    pane_fp: fp,
  });
  return true;
}

/** roster.json `language` → how the judge's question to the human is written; anything else is English. */
const HUMAN_LANGUAGES = { de: "German (Deutsch, informal du)" };

export function buildJudgePrompt({
  pane,
  cli,
  runId,
  role,
  elapsedSec,
  mailboxAgeSec = Infinity,
  silenceSec = DEFAULT_SILENCE_SEC,
  language,
}) {
  return [
    "You are an observer judging a frozen terminal pane from a coding CLI worker.",
    "Return ONLY a single JSON object, no markdown fences.",
    "",
    "Schema:",
    '{"state":"working|waiting_input|finished|crashed|login_required|unknown",',
    '"reason":"one sentence",',
    '"action":"wait|answer|escalate",',
    '"keys":["Down","Enter"],',
    `"question":"text when action=escalate, in ${Object.hasOwn(HUMAN_LANGUAGES, language) ? HUMAN_LANGUAGES[language] : "English"} for a non-technical reader",`,
    '"evidence":"quoted pane lines"}',
    "",
    `run_id: ${runId}`,
    `cli: ${cli}`,
    `role: ${role}`,
    `elapsed_sec: ${elapsedSec}`,
    `mailbox_age_sec: ${mailboxAgeSec}`,
    `silence_sec: ${silenceSec}`,
    "",
    "Important: A frozen terminal screen is NOT evidence of idleness.",
    "If mailbox_age_sec is less than silence_sec, the worker is likely alive.",
    "",
    "Pane (last ~8KiB):",
    tailPane(pane),
  ].join("\n");
}

/** Observer role pick; never returns claude. */
export function resolveObserverJudge(roster, usage, now = Date.now()) {
  const picked = pick({ roster, usage, role: "observer", now });
  if (!picked.model || !picked.cli) {
    return { ok: false, error: "no observer model available", skipped: picked.skipped };
  }
  if (picked.cli === "claude") {
    return { ok: false, error: "observer judge must not be claude", skipped: picked.skipped };
  }
  return { ok: true, model: picked.model, cli: picked.cli, effort: picked.effort };
}

export function buildJudgeArgv({ roster, cli, model, prompt, effort = null }) {
  const cliModel = cliModelFor(roster, model, cli, effort);
  if (cli === "cursor") {
    const argv = [
      "cursor-agent", "-p", "--output-format", "json",
      "--model", cliModel, prompt,
    ];
    return argv;
  }
  if (cli === "codex") {
    const argv = ["codex", "exec", "--model", cliModel];
    if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
    argv.push(prompt);
    return argv;
  }
  if (cli === "agy") {
    const argv = ["agy", "-p", prompt, "--output-format", "json", "--model", cliModel];
    const acceptedEffort = roster.models?.[model]?.reasoning?.[effort];
    if (acceptedEffort) argv.push("--effort", acceptedEffort);
    return argv;
  }
  const template = roster.clis?.[cli]?.cmd;
  if (!template) throw new Error(`no cli template for observer judge: ${cli}`);
  const argv = [];
  for (let i = 0; i < template.length; i++) {
    const part = template[i];
    if (part.includes("{effort}") && !effort) {
      if (argv.length && template[i - 1]?.startsWith("-")) argv.pop();
      continue;
    }
    argv.push(
      part.replaceAll("{model}", cliModel)
        .replaceAll("{prompt}", prompt)
        .replaceAll("{effort}", effort ?? ""),
    );
  }
  if (cli === "claude") {
    throw new Error("observer judge must not use claude");
  }
  return argv;
}

export function observationLogPath(runId) {
  return path.join(mailboxDir(runId), "OBSERVATION.log");
}

export function appendObservationLog(runId, entry, { appendFile = defaultAppend } = {}) {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
  appendFile(observationLogPath(runId), line);
}

function defaultAppend(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line);
}

function readMaybe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

export function isProcessAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** QUESTIONS.md whose last block the observer appended (escalateRun). */
function questionsFromObserver(file) {
  return questionBlocks(fs.readFileSync(file, "utf8")).at(-1)?.source === "observer";
}

/** Seconds since the newest of `files` in the mailbox; Infinity when none exists. */
export function getMailboxAge(runId, { now = () => Date.now(), stat = fs.statSync, files = WORKER_ACTIVITY_FILES } = {}) {
  const mb = mailboxDir(runId);
  let latest = 0;
  for (const name of files) {
    const file = path.join(mb, name);
    try {
      if (name === "QUESTIONS.md" && questionsFromObserver(file)) continue;
      const st = stat(file);
      if (st.mtimeMs > latest) latest = st.mtimeMs;
    } catch {
      // not written (yet)
    }
  }
  if (latest === 0) return Infinity;
  return Math.max(0, Math.floor((now() - latest) / 1000));
}

export function observerPidPath(runId) {
  return path.join(mailboxDir(runId), OBSERVER_PID_FILE);
}

/** Acquire exclusive observer lock; second live observer must not run. */
export function tryAcquireObserverLock(runId, { pid = process.pid, writeFile = fs.writeFileSync } = {}) {
  const lockPath = observerPidPath(runId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, "wx");
    fs.writeFileSync(fd, `${pid}\n`);
    fs.closeSync(fd);
    return { ok: true, lockPath };
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const existing = Number(String(readMaybe(lockPath) || "").trim());
    if (existing && isProcessAlive(existing) && existing !== pid) {
      return { ok: false, reason: "another observer is running", existingPid: existing };
    }
    writeFile(lockPath, `${pid}\n`);
    return { ok: true, lockPath, replacedStale: true };
  }
}

export function releaseObserverLock(runId) {
  const lockPath = observerPidPath(runId);
  try {
    fs.unlinkSync(lockPath);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

/** Restore per-run caps from OBSERVATION.log. */
export function hydrateLoopFromLog(runId, loop = createObserverLoop()) {
  const logPath = observationLogPath(runId);
  if (!fs.existsSync(logPath)) return loop;
  const findings = [];
  for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Truncated/malformed line — assume an answer happened (power-cycle damage).
      loop.autoAnswerCount += 1;
      continue;
    }
    if (entry.kind === "action" && entry.action === "answer") {
      loop.autoAnswerCount += 1;
      if (entry.pane_fp) loop.answeredPanes.add(entry.pane_fp);
    }
    if (entry.kind === "decision" && entry.action === "escalate" && entry.finding) {
      findings.push({ finding: entry.finding, at: Date.parse(entry.ts) });
    }
  }
  // `runs answer` writes ANSWER.md; one newer than the escalation is the
  // human's reply to that finding. Every observer is new per `runs wait`, so
  // the log is the only memory of what was already approved.
  let answeredAt = null;
  try {
    answeredAt = fs.statSync(path.join(mailboxDir(runId), "ANSWER.md")).mtimeMs;
  } catch {
    /* no answer yet */
  }
  for (const { finding, at } of findings) {
    if (answeredAt != null && answeredAt > at) loop.approvedFindings.add(finding);
  }
  return loop;
}

export function escalateRun(runId, question, { source = "observer" } = {}) {
  const questionsPath = path.join(mailboxDir(runId), "QUESTIONS.md");
  const existing = readMaybe(questionsPath);
  const newBlock = [
    `<!-- source: ${source} -->`,
    "",
    // The judge's text comes from the pane: a comment in it could pose as a source marker.
    String(question || "Worker pane needs human attention.").trim().replace(/<!--/g, "<!—"),
    "",
  ].join("\n");
  const body = existing?.trim()
    ? `${existing.trimEnd()}\n\n---\n\n${newBlock}`
    : newBlock;
  atomicWriteText(questionsPath, body);
  setStatus(runId, "waiting_human");
}

export function sendTmuxKeys(session, keys, { execFile = execFileSync } = {}) {
  for (const key of keys) {
    execFile("tmux", ["send-keys", "-t", session, key], { stdio: "ignore" });
  }
}

export function defaultCapture(session, { execFile = execFileSync } = {}) {
  try {
    return execFile("tmux", ["capture-pane", "-t", session, "-pJ"], { encoding: "utf8" });
  } catch {
    return "";
  }
}

function defaultJudgeCall({ argv, timeoutMs = JUDGE_TIMEOUT_MS }) {
  const r = spawnSync(argv[0], argv.slice(1), {
    encoding: "utf8",
    // The judge is a worker: memory hooks (TIM) must not log it as project history.
    env: { ...process.env, TEAMUP_WORKER: "1" },
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  if (r.error) {
    return { ok: false, error: r.error.message, stdout: r.stdout || "", stderr: r.stderr || "" };
  }
  if (r.status !== 0) {
    return {
      ok: false,
      error: `exit ${r.status}`,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
    };
  }
  return { ok: true, stdout: r.stdout || "", stderr: r.stderr || "" };
}

/** Pure tick for tests — advances observer state machine one step. */
export function observerTick(loop, capture, deps = {}) {
  const stallTicks = deps.stallTicks ?? DEFAULT_STALL_TICKS;
  const silenceSec = deps.silenceSec ?? DEFAULT_SILENCE_SEC;
  const mailboxAgeSec = deps.mailboxAgeSec ?? Infinity;
  const nowMs = typeof deps.now === "function" ? deps.now() : Date.now();
  const fp = paneFingerprint(capture);
  const silenceStalled = mailboxAgeSec >= silenceSec;

  // Worker progress: mailbox age dropped — reset stall-episode budget.
  if (loop.prevMailboxAgeSec != null && mailboxAgeSec < loop.prevMailboxAgeSec) {
    loop.stallEpisodeCount = 0;
    loop.deferredEscalateVerdict = false;
  } else if (
    loop.prevMailboxAgeSec != null
    && loop.prevMailboxAgeSec >= silenceSec
    && mailboxAgeSec < silenceSec
  ) {
    loop.stallEpisodeCount = 0;
    loop.deferredEscalateVerdict = false;
  }
  loop.prevMailboxAgeSec = mailboxAgeSec;

  let paneChanged = false;
  if (fp !== loop.prevFingerprint) {
    paneChanged = loop.prevFingerprint != null;
    loop.prevFingerprint = fp;
    loop.identicalCount = 0;
    if (paneChanged) {
      loop.awaitingPostAnswer = false;
      loop.postAnswerTicks = 0;
      loop.judgeCalledThisEpisode = false;
      loop.lastEpisodeKey = null;
    }
  } else {
    loop.identicalCount += 1;
  }

  if (loop.awaitingPostAnswer) {
    loop.postAnswerTicks += 1;
    if (loop.postAnswerTicks >= stallTicks) {
      return { ...loop, event: "post_answer_stall", capture };
    }
    return { ...loop, event: "post_answer_wait" };
  }

  const paneStalled = loop.identicalCount >= stallTicks;
  const shouldStall = paneStalled || silenceStalled;

  if (!shouldStall) {
    loop.lastEpisodeKey = null;
    if (paneChanged || loop.identicalCount === 0) {
      return { ...loop, event: "changed" };
    }
    return { ...loop, event: "identical" };
  }

  let trigger = "pane";
  if (silenceStalled && !paneStalled) trigger = "silence";
  else if (silenceStalled && paneStalled) trigger = "both";

  if (loop.lastEpisodeKey != null && trigger !== loop.lastEpisodeKey) {
    loop.judgeCalledThisEpisode = false;
  }
  loop.lastEpisodeKey = trigger;

  if (loop.stallEpisodeCount >= MAX_STALL_EPISODES) {
    return { ...loop, event: "stall_ceiling_escalate", capture, trigger };
  }

  const throttleExpired = loop.lastJudgeAt == null
    || (nowMs - loop.lastJudgeAt) >= silenceSec * 1000;

  if (!throttleExpired) {
    return { ...loop, event: "stall_ongoing" };
  }

  if (loop.judgeCalledThisEpisode) {
    if (loop.lastJudgeAt != null) {
      loop.judgeCalledThisEpisode = false;
    } else {
      return { ...loop, event: "stall_ongoing" };
    }
  }

  loop.judgeCalledThisEpisode = true;
  return { ...loop, event: "stall_detected", capture, trigger };
}

export function createObserverLoop() {
  return {
    prevFingerprint: null,
    identicalCount: 0,
    judgeCalledThisEpisode: false,
    lastEpisodeKey: null,
    stallEpisodeCount: 0,
    lastJudgeAt: null,
    prevMailboxAgeSec: null,
    deferredEscalateVerdict: false,
    autoAnswerCount: 0,
    answeredPanes: new Set(),
    approvedFindings: new Set(),
    judgeFailedEscalated: false,
    escalated: false,
    postAnswerTicks: 0,
    awaitingPostAnswer: false,
  };
}

/**
 * Run one stall episode: judge + verify + act.
 * Returns updated loop and whether observer should stop.
 */
export function handleStall({
  runId,
  state,
  loop,
  capture,
  deps = {},
}) {
  const {
    judge = defaultJudgeCall,
    roster = deps.roster,
    usage = deps.usage,
    now = deps.now ?? (() => Date.now()),
    log = (entry) => appendObservationLog(runId, entry, deps),
    escalate = (q) => escalateRun(runId, q, deps),
    sendKeys = (keys) => sendTmuxKeys(state.worker.tmux, keys, deps),
    dispatchStart = state.createdAt ? Date.parse(state.createdAt) : Date.now(),
    silenceSec = DEFAULT_SILENCE_SEC,
    mailboxAgeSec = getMailboxAge(runId, { now, files: SILENCE_FILES }),
    // Only the worker's own writes vouch that a frozen pane is still working.
    workerAgeSec = deps.mailboxAgeSec ?? getMailboxAge(runId, { now }),
  } = deps;

  const elapsedSec = Math.round((now() - dispatchStart) / 1000);
  const cli = state.worker?.cli || "unknown";
  const role = state.role || "worker";

  log({
    kind: "stall_detected",
    trigger: deps.stallTrigger ?? "unknown",
    mailbox_age_sec: mailboxAgeSec,
    silence_sec: silenceSec,
  });

  loop.stallEpisodeCount += 1;
  loop.lastJudgeAt = now();

  const prompt = buildJudgePrompt({
    pane: capture,
    cli,
    runId,
    role,
    elapsedSec,
    mailboxAgeSec,
    silenceSec,
    language: roster?.language,
  });

  let judgeResult;
  let verdict;
  try {
    const pickResult = resolveObserverJudge(roster, usage, now());
    if (!pickResult.ok) {
      judgeResult = { ok: false, error: pickResult.error };
    } else {
      const argv = buildJudgeArgv({
        roster,
        cli: pickResult.cli,
        model: pickResult.model,
        prompt,
        effort: pickResult.effort,
      });
      judgeResult = judge({ argv });
      if (judgeResult.ok) {
        const parsed = parseJudgeJson(judgeResult.stdout);
        if (!parsed.ok) {
          judgeResult = { ok: false, error: parsed.error, stdout: judgeResult.stdout };
        } else {
          verdict = parsed.verdict;
        }
      }
    }
  } catch (e) {
    judgeResult = { ok: false, error: e.message };
  }

  log({
    kind: "judge_call",
    cli,
    role,
    elapsed_sec: elapsedSec,
    ok: judgeResult.ok,
    error: judgeResult.error || null,
    verdict: verdict || null,
  });

  if (!judgeResult.ok || !verdict) {
    if (loop.judgeFailedEscalated) {
      log({ kind: "decision", action: "wait", reason: "judge failure already escalated" });
      return { loop, stop: false };
    }
    loop.judgeFailedEscalated = true;
    const question = `Observer judge failed: ${judgeResult.error || "no verdict"}`;
    log({ kind: "decision", action: "escalate", reason: "judge error", question });
    escalate(question);
    loop.escalated = true;
    return { loop, stop: true };
  }

  const verified = verifyVerdict(verdict, capture, {
    ...loop,
    silenceSec,
    mailboxAgeSec: workerAgeSec,
    cwd: state.cwd,
    cli: state.worker?.cli,
  });
  log({
    kind: "decision",
    proposed_action: verdict.action,
    action: verified.action,
    reason: verified.reason,
    keys: verified.keys || null,
    finding: verified.finding ?? null,
  });

  if (verified.action === "wait") {
    return { loop, stop: false };
  }

  if (
    verified.action === "escalate"
    && verdict.action === "escalate"
    && mailboxAgeSec < silenceSec
    && (verdict.state === "working"
      || verdict.state === "finished"
      || verdict.state === "waiting_input")
  ) {
    if (!loop.deferredEscalateVerdict) {
      loop.deferredEscalateVerdict = true;
      log({
        kind: "decision",
        proposed_action: "escalate",
        action: "wait",
        reason: "deferred escalate; fresh mailbox contradicts verdict",
      });
      return { loop, stop: false };
    }
  }

  if (verified.action === "escalate") {
    escalate(verified.question);
    loop.escalated = true;
    return { loop, stop: true };
  }

  // answer
  const fp = paneFingerprint(capture);
  sendKeys(verified.keys);
  loop.answeredPanes.add(fp);
  loop.autoAnswerCount += 1;
  loop.awaitingPostAnswer = true;
  loop.postAnswerTicks = 0;
  log({
    kind: "action",
    action: "answer",
    keys: verified.keys,
    auto_answer_count: loop.autoAnswerCount,
    pane_fp: fp,
  });
  return { loop, stop: false };
}

export function handlePostAnswerStall({
  runId,
  loop,
  deps = {},
}) {
  const {
    log = (entry) => appendObservationLog(runId, entry, deps),
    escalate = (q) => escalateRun(runId, q, deps),
  } = deps;
  const question = "Pane unchanged after auto-answer; escalating.";
  log({ kind: "decision", action: "escalate", reason: "post-answer stall", question });
  escalate(question);
  loop.escalated = true;
  loop.awaitingPostAnswer = false;
  return { loop, stop: true };
}

export function handleStallCeilingEscalate({
  runId,
  loop,
  deps = {},
}) {
  const {
    log = (entry) => appendObservationLog(runId, entry, deps),
    escalate = (q) => escalateRun(runId, q, deps),
  } = deps;
  const question = "Worker stalled beyond episode ceiling; human attention required.";
  log({ kind: "decision", action: "escalate", reason: "stall episode ceiling", question });
  escalate(question);
  loop.escalated = true;
  return { loop, stop: true };
}

export async function runObserver(runId, deps = {}) {
  const initialState = loadState(runId);
  if (initialState?.worker?.headless) {
    appendObservationLog(runId, { kind: "skip", reason: "headless" });
    return;
  }

  const pollSec = (deps.pollSec ?? DEFAULT_POLL_SEC) * 1000;
  const silenceSec = deps.silenceSec ?? DEFAULT_SILENCE_SEC;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());
  const shouldStop = deps.shouldStop ?? (() => false);
  const captureFn = deps.capture ?? ((session) => defaultCapture(session));
  const parentPid = deps.parentPid ?? process.ppid;
  const isParentAlive = deps.isParentAlive ?? ((pid) => isProcessAlive(pid));

  const lock = deps.acquireLock ?? (() => tryAcquireObserverLock(runId, deps));
  const lockResult = lock();
  if (!lockResult.ok) {
    const msg = `observer: lock not acquired for ${runId}: ${lockResult.reason || "unknown"}`;
    if (deps.logLockFailure) deps.logLockFailure(msg);
    else console.error(msg);
    return;
  }

  const onSigterm = () => {
    if (!deps.keepLock) releaseObserverLock(runId);
    process.exit(0);
  };
  process.once("SIGTERM", onSigterm);

  let roster = deps.roster;
  let usage = deps.usage;
  if (!roster) {
    try {
      roster = requireRoster();
      usage = loadJson(usagePath()) || {};
    } catch {
      roster = null;
    }
  }

  const loop = hydrateLoopFromLog(runId, createObserverLoop());

  try {
    while (!shouldStop() && !loop.escalated) {
      if (!isParentAlive(parentPid)) break;

      const state = loadState(runId);
      if (!state) break;
      const session = state.worker?.tmux;
      if (!session) break;

      const status = fs.existsSync(path.join(mailboxDir(runId), "STATUS"))
        ? fs.readFileSync(path.join(mailboxDir(runId), "STATUS"), "utf8").trim()
        : "";
      if (["done", "failed", "cancelled", "waiting_human"].includes(status)) break;
      // Parked until the machine has room: no worker yet, so nothing can stall.
      if (state.status === "waiting_capacity" || status === "waiting_capacity") {
        await sleep(pollSec);
        continue;
      }

      const capture = captureFn(session);
      const mailboxAgeSec = deps.mailboxAgeSec ?? getMailboxAge(runId, { now, files: SILENCE_FILES });
      const workerAgeSec = deps.mailboxAgeSec ?? getMailboxAge(runId, { now });
      const next = observerTick(loop, capture, { ...deps, silenceSec, mailboxAgeSec });
      Object.assign(loop, next);

      if (answerClaudeTrustPrompt({ runId, state, loop, capture, deps })) {
        await sleep(pollSec);
        continue;
      }

      // A trust dialog is confirmed by the fast path above or by nobody: the
      // judge, shown the same screen on two nights, once confirmed it and once
      // asked Benni whether to trust the clone (li88, 34tq, 2026-10). One it
      // left on screen fails the run with the reason: never a question, never
      // a judge call. A failed run has no Retry, except a usage-spender run:
      // the spender keeps it from intake, and the Inbox's Retry has the spender
      // start it again in its clone (RETRY_NOTE in usage-spender.py). Any other
      // run is started again by hand, as the reason says.
      const trustFolder = STALL_EVENTS.has(next.event) && state.worker?.cli === "claude"
        ? claudeTrustWorkspace(capture)
        : null;
      if (trustFolder !== null) {
        const reason = `observer: Claude Code is stuck on its workspace-trust dialog for ${trustFolder}`
          + ` (run cwd ${state.cwd}): ${trustPromptDecline({ state, loop, capture })}. If that is the right folder,`
          + " open Claude Code there once and trust it. A usage-spender task: Retry in the dashboard's inbox"
          + " starts it again in the next spawn window. Any other task: start it again by hand.";
        appendObservationLog(runId, { kind: "decision", action: "fail", reason }, deps);
        // FAILURE.md first, as setWorkerMailboxStatus does: runs wait and
        // ops-run.sh (the Telegram report) read the reason there.
        atomicWriteText(path.join(mailboxDir(runId), "FAILURE.md"), reason);
        setStatus(runId, "failed", { reason });
        break;
      }

      if (next.event === "stall_detected") {
        const result = handleStall({
          runId,
          state,
          loop,
          capture: next.capture,
          deps: { ...deps, roster, usage, now, silenceSec, mailboxAgeSec, workerAgeSec, stallTrigger: next.trigger },
        });
        Object.assign(loop, result.loop);
        if (result.stop) break;
      } else if (next.event === "post_answer_stall") {
        const result = handlePostAnswerStall({
          runId,
          loop,
          deps,
        });
        Object.assign(loop, result.loop);
        if (result.stop) break;
      } else if (next.event === "stall_ceiling_escalate") {
        const result = handleStallCeilingEscalate({
          runId,
          loop,
          deps,
        });
        Object.assign(loop, result.loop);
        if (result.stop) break;
      }

      await sleep(pollSec);
    }
  } finally {
    process.off("SIGTERM", onSigterm);
    if (!deps.keepLock) releaseObserverLock(runId);
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseObserverEnv(env = process.env) {
  const pollSec = Number(env.TEAM_UP_OBSERVER_POLL_SEC ?? env.O9K_OBSERVER_POLL_SEC);
  const silenceSec = Number(env.TEAM_UP_OBSERVER_SILENCE_SEC ?? env.O9K_OBSERVER_SILENCE_SEC);
  return {
    pollSec: Number.isFinite(pollSec) && pollSec > 0 ? pollSec : DEFAULT_POLL_SEC,
    silenceSec: Number.isFinite(silenceSec) && silenceSec > 0 ? silenceSec : DEFAULT_SILENCE_SEC,
  };
}

function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: observe.mjs <runId>");
    process.exit(1);
  }
  const { pollSec, silenceSec } = parseObserverEnv();
  runObserver(runId, { pollSec, silenceSec }).catch((e) => {
    console.error(`observer error: ${e.message}`);
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
