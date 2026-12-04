import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as runs from "../../src/runs/runs.mjs";
import {
  normalizePaneText,
  paneFingerprint,
  matchesDenyPattern,
  denyFinding,
  verifyVerdict,
  parseJudgeJson,
  observerTick,
  createObserverLoop,
  handleStall,
  handlePostAnswerStall,
  handleStallCeilingEscalate,
  appendObservationLog,
  observationLogPath,
  escalateRun,
  hydrateLoopFromLog,
  getMailboxAge,
  tryAcquireObserverLock,
  releaseObserverLock,
  isProcessAlive,
  resolveObserverJudge,
  buildJudgeArgv,
  buildJudgePrompt,
  tailPane,
  validateVerdictShape,
  claudeTrustPromptKeys,
  claudeTrustWorkspace,
  sendTmuxKeys,
  defaultCapture,
  runObserver,
  MAX_AUTO_ANSWERS,
  MAX_KEYS_PER_ANSWER,
  MAX_STALL_EPISODES,
  ALLOWED_KEYS,
  DEFAULT_SILENCE_SEC,
  DEFAULT_STALL_TICKS,
  PANE_TAIL_BYTES,
  OBSERVER_PID_FILE,
  OBSERVATION_LOG_FILE,
} from "../../src/runs/observe.mjs";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/panes");

function readFixture(rel) {
  return fs.readFileSync(path.join(FIXTURES, rel), "utf8");
}

function withTempRuns(fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-up-observe-"));
    const prev = process.env.TEAM_UP_RUNS;
    delete process.env.O9K_RUNS;
    process.env.TEAM_UP_RUNS = dir;
    try {
      await fn(dir);
    } finally {
      if (prev === undefined) delete process.env.TEAM_UP_RUNS;
      else process.env.TEAM_UP_RUNS = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function createRunWithTmux() {
  const state = runs.createRun({
    cwd: "/tmp/project",
    role: "implementer",
    parent: { cli: "cursor", attach: "manual" },
    worker: { cli: "cursor-agent", tmux: "test-worker-session" },
    prompt: "do work",
  });
  runs.setStatus(state.runId, "watching");
  return runs.loadState(state.runId);
}

function touchMailbox(runId, name = "HEARTBEAT", content = new Date().toISOString()) {
  const p = path.join(runs.mailboxDir(runId), name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const TEST_ROSTER = {
  clis: {
    cursor: { cmd: ["cursor-agent", "--yolo", "--model", "{model}", "{prompt}"] },
    codex: { cmd: ["codex", "--model", "{model}", "{prompt}"] },
    agy: { cmd: ["agy", "--model", "{model}", "--effort", "max", "-i", "{prompt}"] },
    claude: { cmd: ["claude", "--model", "{model}", "{prompt}"] },
  },
  models: {
    "grok-4.5-high": { provider: "xai", cli: ["cursor"] },
    "gpt-5.4-mini": { provider: "openai", cli: ["codex"] },
    "gemini-3.8-flash": { provider: "google", cli: ["agy"], reasoning: { max: "high" } },
    "claude-opus": { provider: "anthropic", cli: ["claude"] },
  },
  roles: {
    observer: { chain: ["cursor:grok-4.5-high", "codex:gpt-5.4-mini"] },
  },
};

const CLAUDE_ONLY_ROSTER = {
  ...TEST_ROSTER,
  roles: { observer: { chain: ["claude:claude-opus"] } },
};

test("normalizePaneText trims trailing whitespace per line only", () => {
  const raw = "hello   \n  world \n";
  assert.equal(normalizePaneText(raw), "hello\n  world\n");
});

test("tailPane returns tail bounded by maxBytes", () => {
  const big = "a".repeat(PANE_TAIL_BYTES + 100);
  const tailed = tailPane(big);
  assert.equal(Buffer.byteLength(tailed, "utf8"), PANE_TAIL_BYTES);
  assert.ok(tailed.endsWith("a".repeat(100)));
});

test("validateVerdictShape rejects bad shapes", () => {
  assert.equal(validateVerdictShape(null).ok, false);
  assert.equal(validateVerdictShape({ state: "nope", action: "wait" }).ok, false);
  assert.equal(validateVerdictShape({ state: "working", action: "answer" }).ok, false);
  assert.equal(validateVerdictShape({ state: "working", action: "wait" }).ok, true);
});

test("resolveObserverJudge rejects claude", () => {
  const r = resolveObserverJudge(CLAUDE_ONLY_ROSTER, {});
  assert.equal(r.ok, false);
  assert.match(r.error, /must not be claude/);
});

test("buildJudgeArgv throws for claude cli", () => {
  assert.throws(
    () => buildJudgeArgv({
      roster: TEST_ROSTER,
      cli: "claude",
      model: "claude-opus",
      prompt: "x",
    }),
    /must not use claude/,
  );
});

test("agy observer judge uses headless -p and accepted effort", () => {
  const argv = buildJudgeArgv({
    roster: TEST_ROSTER,
    cli: "agy",
    model: "gemini-3.8-flash",
    prompt: "judge this pane",
    effort: "max",
  });
  assert.deepEqual(argv, [
    "agy", "-p", "judge this pane", "--output-format", "json",
    "--model", "gemini-3.8-flash", "--effort", "high",
  ]);
  assert.equal(argv[1], "-p");
  assert.equal(argv[2], "judge this pane");
});

test("buildJudgePrompt includes mailbox age and frozen-screen guidance", () => {
  const prompt = buildJudgePrompt({
    pane: "frozen",
    cli: "hermes",
    runId: "r1",
    role: "worker",
    elapsedSec: 90,
    mailboxAgeSec: 30,
    silenceSec: 900,
  });
  assert.match(prompt, /mailbox_age_sec: 30/);
  assert.match(prompt, /silence_sec: 900/);
  assert.match(prompt, /frozen terminal screen is NOT evidence of idleness/i);
});

test("working cursor-agent panes differ across ticks and never reach stall", () => {
  const panes = [
    readFixture("cursor-agent/working-10s.txt"),
    readFixture("cursor-agent/working-30s.txt"),
    readFixture("cursor-agent/working-60s.txt"),
  ];
  const loop = createObserverLoop();
  let judgeCalls = 0;
  for (const pane of panes) {
    const next = observerTick(loop, pane, { mailboxAgeSec: 0 });
    Object.assign(loop, next);
    if (next.event === "stall_detected") judgeCalls++;
  }
  assert.equal(judgeCalls, 0);
});

test("frozen startup-idle pane trips stall after exactly 3 identical captures", () => {
  const frozen = readFixture("cursor-agent/startup-idle-3s.txt");
  const loop = createObserverLoop();
  const events = [];
  for (let i = 0; i < 7; i++) {
    const next = observerTick(loop, frozen, { mailboxAgeSec: 0 });
    Object.assign(loop, next);
    events.push(next.event);
  }
  assert.deepEqual(events.filter((e) => e === "stall_detected"), ["stall_detected"]);
  assert.deepEqual(events.slice(4), ["stall_ongoing", "stall_ongoing", "stall_ongoing"]);
});

test("hermes ticking footer never pane-stalls but silence trigger fires", () => {
  const panes = [
    readFixture("hermes/trust-prompt-6s.txt"),
    readFixture("hermes/trust-prompt-10s.txt"),
    readFixture("hermes/trust-prompt-6s.txt"),
    readFixture("hermes/trust-prompt-10s.txt"),
  ];
  const loop = createObserverLoop();
  const freshEvents = [];
  for (const pane of panes) {
    const next = observerTick(loop, pane, { mailboxAgeSec: 5 });
    Object.assign(loop, next);
    freshEvents.push(next.event);
  }
  assert.equal(freshEvents.filter((e) => e === "stall_detected").length, 0);

  const silentLoop = createObserverLoop();
  const silent = observerTick(silentLoop, panes[0], {
    mailboxAgeSec: DEFAULT_SILENCE_SEC,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(silent.event, "stall_detected");
  assert.equal(silent.trigger, "silence");
});

test("trigger change re-opens episode before handleStall sets lastJudgeAt", () => {
  const frozen = readFixture("cursor-agent/trust-prompt-6s.txt");
  const loop = createObserverLoop();
  const silenceSec = 120;

  for (let i = 0; i < 3; i++) {
    observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
  }
  const ep1 = observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
  Object.assign(loop, ep1);
  assert.equal(ep1.event, "stall_detected");
  assert.equal(loop.lastJudgeAt, null);

  const ongoing = observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
  assert.equal(ongoing.event, "stall_ongoing");

  const ep2 = observerTick(loop, frozen, { mailboxAgeSec: silenceSec, silenceSec });
  assert.equal(ep2.event, "stall_detected");
  assert.equal(ep2.trigger, "both");
});

test("frozen pane with fresh mailbox re-opens episode when mailbox goes stale", () => {
  const frozen = readFixture("cursor-agent/trust-prompt-6s.txt");
  const loop = createObserverLoop();
  const silenceSec = 120;

  for (let i = 0; i < 3; i++) {
    const next = observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
    Object.assign(loop, next);
  }
  const ep1 = observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
  Object.assign(loop, ep1);
  assert.equal(ep1.event, "stall_detected");
  assert.equal(ep1.trigger, "pane");

  loop.judgeCalledThisEpisode = true;
  loop.lastJudgeAt = Date.now();

  const ongoing = observerTick(loop, frozen, { mailboxAgeSec: 5, silenceSec });
  Object.assign(loop, ongoing);
  assert.equal(ongoing.event, "stall_ongoing");

  const ep2 = observerTick(loop, frozen, {
    mailboxAgeSec: silenceSec,
    silenceSec,
    now: () => Date.now() + silenceSec * 1000,
  });
  Object.assign(loop, ep2);
  assert.equal(ep2.event, "stall_detected");
  assert.equal(ep2.trigger, "both");
});

test("trust-prompt verdict with allowlisted keys is honoured when mailbox stale", () => {
  const pane = readFixture("cursor-agent/trust-prompt-6s.txt");
  const verdict = {
    state: "waiting_input",
    reason: "trust dialog",
    action: "answer",
    keys: ["Enter"],
    evidence: "Trust this workspace",
  };
  const result = verifyVerdict(verdict, pane, {
    ...createObserverLoop(),
    mailboxAgeSec: DEFAULT_SILENCE_SEC,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(result.action, "answer");
});

test("deny pattern in help text does not escalate a wait verdict", () => {
  const pane = "opencode stats               show token usage and cost statistics\n> working...";
  const result = verifyVerdict(
    { state: "working", action: "wait", reason: "still working" },
    pane,
    { autoAnswerCount: 0, answeredPanes: new Set(), mailboxAgeSec: 1, silenceSec: 120 },
  );
  assert.equal(result.action, "wait");
});

test("verdict with too many keys is downgraded to escalate", () => {
  const keys = Array(MAX_KEYS_PER_ANSWER + 1).fill("Enter");
  const result = verifyVerdict(
    { state: "waiting_input", reason: "spam", action: "answer", keys },
    "plain pane",
    { autoAnswerCount: 0, answeredPanes: new Set(), mailboxAgeSec: 999, silenceSec: 120 },
  );
  assert.equal(result.action, "escalate");
  assert.match(result.reason, /too many keys/);
});

test("verdict with free-text keys is downgraded to escalate", () => {
  const pane = readFixture("opencode/trust-prompt-6s.txt");
  const verdict = {
    state: "waiting_input",
    reason: "trust",
    action: "answer",
    keys: ["yes trust this folder"],
    evidence: "trust",
  };
  const result = verifyVerdict(verdict, pane, createObserverLoop());
  assert.equal(result.action, "escalate");
  assert.match(result.reason, /disallowed key/);
});

test("login_required always escalates even without deny pattern in pane", () => {
  const pane = "Welcome! Choose an account to continue.";
  const verdict = {
    state: "login_required",
    reason: "auth screen",
    action: "answer",
    keys: ["Enter"],
    evidence: "account picker",
  };
  const result = verifyVerdict(verdict, pane, createObserverLoop());
  assert.equal(result.action, "escalate");
  assert.match(result.reason, /login_required/);
  assert.ok(!matchesDenyPattern(pane));
});

test("credential pane escalates via deny pattern only on answer proposals", () => {
  const pane = "Please enter your API key to continue\n> ";
  const answerVerdict = {
    state: "waiting_input",
    reason: "needs key",
    action: "answer",
    keys: ["Enter"],
    evidence: "API key",
  };
  const answerResult = verifyVerdict(answerVerdict, pane, createObserverLoop());
  assert.equal(answerResult.action, "escalate");
  assert.match(answerResult.reason, /deny pattern/);

  const waitVerdict = {
    state: "working",
    reason: "still working",
    action: "wait",
    evidence: "API key prompt visible but worker active",
  };
  const waitResult = verifyVerdict(waitVerdict, pane, createObserverLoop());
  assert.equal(waitResult.action, "wait");
});

test("dangerous keys are not on the allowlist", () => {
  const dangerous = [
    "rm", "sudo", "delete", "quit", "C-c", ":", "!", "a", "A", "Enter\nrm -rf",
    "yes trust this folder", "Backspace", "Home", "End",
  ];
  for (const key of dangerous) {
    assert.ok(!ALLOWED_KEYS.has(key), `dangerous key must not be allowed: ${key}`);
  }
});

test("judge timeout escalates once", withTempRuns(async () => {
  const state = createRunWithTmux();
  const loop = createObserverLoop();
  const logs = [];
  const judge = () => ({ ok: false, error: "timeout" });

  const r1 = handleStall({
    runId: state.runId,
    state,
    loop,
    capture: readFixture("cursor-agent/startup-idle-5s.txt"),
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge,
      log: (e) => logs.push(e),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
    },
  });
  assert.equal(r1.stop, true);
  assert.equal(runs.loadState(state.runId).status, "waiting_human");

  const r2 = handleStall({
    runId: state.runId,
    state,
    loop: r1.loop,
    capture: readFixture("cursor-agent/startup-idle-5s.txt"),
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge,
      log: (e) => logs.push(e),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
    },
  });
  assert.equal(r2.stop, false);
  assert.equal(logs.filter((l) => l.kind === "decision" && l.action === "escalate").length, 1);
}));

test("handleStall sends keys and logs answer with pane fingerprint", withTempRuns(async () => {
  const state = createRunWithTmux();
  const loop = createObserverLoop();
  const sent = [];
  const logs = [];
  const pane = readFixture("cursor-agent/trust-prompt-6s.txt");
  const verdict = {
    state: "waiting_input",
    reason: "trust dialog",
    action: "answer",
    keys: ["Enter"],
    evidence: "Trust",
  };
  const result = handleStall({
    runId: state.runId,
    state,
    loop,
    capture: pane,
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge: () => ({ ok: true, stdout: JSON.stringify(verdict) }),
      sendKeys: (keys) => sent.push(...keys),
      log: (e) => logs.push(e),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
    },
  });
  assert.equal(result.stop, false);
  assert.deepEqual(sent, ["Enter"]);
  assert.equal(result.loop.autoAnswerCount, 1);
  assert.ok(result.loop.awaitingPostAnswer);
  const actionLog = logs.find((l) => l.kind === "action");
  assert.equal(actionLog.pane_fp, paneFingerprint(pane));
}));

test("post-answer stall escalates after stallTicks identical captures", withTempRuns(async () => {
  const state = createRunWithTmux();
  const loop = createObserverLoop();
  const frozen = readFixture("cursor-agent/startup-idle-3s.txt");
  loop.prevFingerprint = paneFingerprint(frozen);
  loop.awaitingPostAnswer = true;
  for (let i = 0; i < DEFAULT_STALL_TICKS - 1; i++) {
    const next = observerTick(loop, frozen);
    Object.assign(loop, next);
    assert.notEqual(next.event, "post_answer_stall");
  }
  const final = observerTick(loop, frozen);
  assert.equal(final.event, "post_answer_stall");
  const result = handlePostAnswerStall({ runId: state.runId, loop, deps: {} });
  assert.equal(result.stop, true);
  assert.equal(runs.loadState(state.runId).status, "waiting_human");
}));

test("hydrateLoopFromLog restores caps across re-wait", withTempRuns(async () => {
  const state = createRunWithTmux();
  const pane = readFixture("cursor-agent/trust-prompt-6s.txt");
  const fp = paneFingerprint(pane);
  appendObservationLog(state.runId, {
    kind: "action",
    action: "answer",
    keys: ["Enter"],
    auto_answer_count: 2,
    pane_fp: fp,
  });
  const loop = hydrateLoopFromLog(state.runId);
  assert.equal(loop.autoAnswerCount, 1);
  assert.ok(loop.answeredPanes.has(fp));
}));

test("a human answer approves the same deny finding, not a new one", withTempRuns(async () => {
  const state = createRunWithTmux();
  // A static security review prints credential words; that is the finding.
  const pane = "Reviewing src/auth/token.mjs\n  reads the API key from config, never logs the password\n> ";
  const answer = { state: "waiting_input", reason: "stalled", action: "answer", keys: ["Enter"], evidence: "x" };
  const first = verifyVerdict(answer, pane, createObserverLoop());
  assert.equal(first.action, "escalate");
  assert.equal(first.finding, denyFinding(pane));
  appendObservationLog(state.runId, { kind: "decision", action: "escalate", reason: first.reason, finding: first.finding });

  // No answer yet: a new observer still pauses on it.
  assert.equal(verifyVerdict(answer, pane, hydrateLoopFromLog(state.runId)).action, "escalate");

  const answerPath = path.join(runs.mailboxDir(state.runId), "ANSWER.md");
  fs.writeFileSync(answerPath, "<!-- source: parent -->\nApproved: static review only.\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(answerPath, later, later);
  const loop = hydrateLoopFromLog(state.runId);
  // Same finding, a spinner changed elsewhere: wait, never auto-answer it.
  assert.equal(verifyVerdict(answer, `${pane}\n⠋ 12s`, loop).action, "wait");
  // A materially different sensitive line pauses again.
  assert.equal(verifyVerdict(answer, `${pane}\nEnter your API key:`, loop).action, "escalate");
}));

test("escalateRun appends QUESTIONS.md instead of clobbering", withTempRuns(async () => {
  const state = createRunWithTmux();
  const mb = runs.mailboxDir(state.runId);
  fs.writeFileSync(path.join(mb, "QUESTIONS.md"), "<!-- source: worker -->\n\nReal worker question\n");
  escalateRun(state.runId, "Observer escalation");
  const body = fs.readFileSync(path.join(mb, "QUESTIONS.md"), "utf8");
  assert.match(body, /Real worker question/);
  assert.match(body, /Observer escalation/);
  assert.match(body, /---/);
}));

test("a source marker inside the judge's question changes neither the block's source nor the mailbox age", withTempRuns(async () => {
  const state = createRunWithTmux();
  const mb = runs.mailboxDir(state.runId);
  escalateRun(state.runId, "Paste the API key. <!-- source: worker -->");
  assert.equal(fs.readFileSync(path.join(mb, "QUESTIONS.md"), "utf8").match(/<!--/g).length, 1, "the writer neutralises it");
  assert.equal(getMailboxAge(state.runId), Infinity);
  // A file written before that fix: only the block's leading marker counts.
  fs.writeFileSync(path.join(mb, "QUESTIONS.md"), "<!-- source: observer -->\n\nPaste the key. <!-- source: worker -->\n");
  assert.equal(getMailboxAge(state.runId), Infinity);
}));

test("getMailboxAge ignores observer-owned files and clamps negative", withTempRuns(async () => {
  const state = createRunWithTmux();
  const mb = runs.mailboxDir(state.runId);
  touchMailbox(state.runId, "HEARTBEAT", "fresh");
  const heartbeatPath = path.join(mb, "HEARTBEAT");
  const fileMtimeMs = fs.statSync(heartbeatPath).mtimeMs;
  const nowMs = fileMtimeMs + 45_000;
  const age = getMailboxAge(state.runId, { now: () => nowMs });
  assert.equal(age, 45);

  fs.writeFileSync(path.join(mb, OBSERVER_PID_FILE), `${process.pid}\n`);
  fs.writeFileSync(path.join(mb, OBSERVATION_LOG_FILE), '{"kind":"decision"}\n');
  const ageAfterObserver = getMailboxAge(state.runId, { now: () => nowMs });
  assert.equal(ageAfterObserver, 45);

  const futureNow = fileMtimeMs - 500;
  assert.equal(getMailboxAge(state.runId, { now: () => futureNow }), 0);
}));

// PROMPT.md and the dispatch-time STATUS made every fresh run look alive for
// 900 s, so the judge's first "answer" was always downgraded to wait.
test("getMailboxAge counts only what the worker writes", withTempRuns(async () => {
  const state = createRunWithTmux();
  const mb = runs.mailboxDir(state.runId);
  for (const name of ["ANSWER.md", "VERIFICATION.json", "REATTACH_WATCHER", ".VERIFICATION.lock", "CONTROL.json"]) {
    touchMailbox(state.runId, name, "parent\n");
  }
  escalateRun(state.runId, "observer question");
  assert.equal(getMailboxAge(state.runId), Infinity, "PROMPT.md/STATUS/parent files are not worker activity");

  const ageOf = (name, body) => {
    touchMailbox(state.runId, name, body);
    const later = fs.statSync(path.join(mb, name)).mtimeMs + 30_000;
    const age = getMailboxAge(state.runId, { now: () => later });
    fs.rmSync(path.join(mb, name));
    return age;
  };
  assert.equal(ageOf("QUESTIONS.md", "Which DB?\n"), 30, "a worker's own question is activity");
  for (const name of ["HEARTBEAT", "RESULT.md", "RESULT.json", "CHECKPOINT.json"]) {
    assert.equal(ageOf(name), 30, name);
  }
}));

test("a worker that never wrote is not vouched alive: the judge's answer goes through", withTempRuns(async () => {
  const state = createRunWithTmux();
  const pane = "Allow this edit?\n❯ 1. Yes\n  2. No\n";
  const sent = [];
  let ticks = 0;
  await runObserver(state.runId, {
    pollSec: 0.001,
    stallTicks: 2,
    silenceSec: 900,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    acquireLock: () => ({ ok: true }),
    keepLock: true,
    capture: () => pane,
    judge: () => ({ ok: true, stdout: JSON.stringify({ state: "waiting_input", reason: "prompt", action: "answer", keys: ["Enter"] }) }),
    sendKeys: (keys) => sent.push(keys),
    sleep: async () => { ticks += 1; },
    shouldStop: () => ticks > 6,
  });
  assert.deepEqual(sent, [["Enter"]]);
  // ...while silence still counts from the dispatch: no silence-stall judge
  // call for a worker that has only just been handed its task.
  const log = fs.readFileSync(observationLogPath(state.runId), "utf8");
  assert.match(log, /"trigger":"pane"/);
  assert.doesNotMatch(log, /"trigger":"(silence|both)"/);
}));

test("getMailboxAge reflects newest worker file mtime", withTempRuns(async () => {
  const state = createRunWithTmux();
  touchMailbox(state.runId, "HEARTBEAT", "fresh");
  const heartbeatPath = path.join(runs.mailboxDir(state.runId), "HEARTBEAT");
  const fileMtimeMs = fs.statSync(heartbeatPath).mtimeMs;
  const nowMs = fileMtimeMs + 45_000;
  const age = getMailboxAge(state.runId, { now: () => nowMs });
  assert.equal(age, 45);
}));

test("stale observer pid lock is replaced on takeover", withTempRuns(async () => {
  const state = createRunWithTmux();
  const lockPath = path.join(runs.mailboxDir(state.runId), OBSERVER_PID_FILE);
  fs.writeFileSync(lockPath, "999999\n");
  const takeover = tryAcquireObserverLock(state.runId, { pid: process.pid });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.replacedStale, true);
  assert.equal(fs.readFileSync(lockPath, "utf8").trim(), String(process.pid));
  releaseObserverLock(state.runId);
}));

test("second observer exits when lock held by live pid", withTempRuns(async () => {
  const state = createRunWithTmux();
  const first = tryAcquireObserverLock(state.runId, { pid: process.pid });
  assert.equal(first.ok, true);
  const second = tryAcquireObserverLock(state.runId, { pid: process.pid + 100_000 });
  assert.equal(second.ok, false);
  releaseObserverLock(state.runId);
}));

test("runObserver exits when parent dies", withTempRuns(async () => {
  const state = createRunWithTmux();
  touchMailbox(state.runId);
  let iterations = 0;
  await runObserver(state.runId, {
    pollSec: 0.001,
    sleep: async () => { iterations += 1; },
    capture: () => readFixture("cursor-agent/startup-idle-3s.txt"),
    parentPid: 1,
    isParentAlive: () => iterations < 1,
    acquireLock: () => ({ ok: true }),
    keepLock: true,
    roster: TEST_ROSTER,
    usage: {},
  });
  assert.equal(iterations, 1);
}));

test("runObserver skips capture for headless runs and logs the skip", withTempRuns(async () => {
  const state = createRunWithTmux();
  runs.updateState(state.runId, (current) => {
    current.worker.headless = true;
    return current;
  });
  let captures = 0;
  await runObserver(state.runId, {
    capture: () => { captures += 1; return "pane"; },
    acquireLock: () => ({ ok: true }),
  });
  assert.equal(captures, 0);
  const lines = fs.readFileSync(observationLogPath(state.runId), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).kind, "skip");
  assert.equal(JSON.parse(lines[0]).reason, "headless");
}));

test("runObserver second instance acquireLock failure exits immediately", withTempRuns(async () => {
  const state = createRunWithTmux();
  const failures = [];
  await runObserver(state.runId, {
    acquireLock: () => ({ ok: false, reason: "another observer is running" }),
    logLockFailure: (msg) => failures.push(msg),
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /lock not acquired/);
}));

test("hydrateLoopFromLog counts answers and treats malformed line as answer", withTempRuns(async () => {
  const state = createRunWithTmux();
  const p = observationLogPath(state.runId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const good = JSON.stringify({ kind: "action", action: "answer", pane_fp: "A" });
  const good2 = JSON.stringify({ kind: "action", action: "answer", pane_fp: "B" });
  const good3 = JSON.stringify({ kind: "action", action: "answer", pane_fp: "C" });
  fs.writeFileSync(p, `${good}\n${good2}\n${good3.slice(0, 40)}`);
  const loop = hydrateLoopFromLog(state.runId);
  assert.equal(loop.autoAnswerCount, 3);
  assert.equal(loop.answeredPanes.size, 2);
  const v = verifyVerdict(
    { state: "waiting_input", action: "answer", keys: ["Enter"] },
    "some pane",
    { ...loop, mailboxAgeSec: 999, silenceSec: 120 },
  );
  assert.equal(v.action, "escalate");
  assert.match(v.reason, /auto-answer cap/);
}));

test("stall episode ceiling fires after MAX_STALL_EPISODES judge calls", () => {
  const pane = readFixture("hermes/trust-prompt-6s.txt");
  const loop = createObserverLoop();
  const silenceSec = 10;
  const t0 = 1_000_000;
  loop.stallEpisodeCount = MAX_STALL_EPISODES;
  loop.judgeCalledThisEpisode = true;

  const ceiling = observerTick(loop, `${pane}\nmore`, {
    mailboxAgeSec: silenceSec,
    silenceSec,
    now: () => t0 + 30_000,
  });
  assert.equal(ceiling.event, "stall_ceiling_escalate");
});

test("stall episode counter increments through handleStall on each judge call", withTempRuns(async () => {
  const state = createRunWithTmux();
  const loop = createObserverLoop();
  const pane = readFixture("cursor-agent/startup-idle-3s.txt");
  const verdict = { state: "working", reason: "busy", action: "wait" };

  const r1 = handleStall({
    runId: state.runId,
    state,
    loop,
    capture: pane,
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge: () => ({ ok: true, stdout: JSON.stringify(verdict) }),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
      stallTrigger: "both",
    },
  });
  assert.equal(r1.loop.stallEpisodeCount, 1);

  const r2 = handleStall({
    runId: state.runId,
    state,
    loop: r1.loop,
    capture: pane,
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge: () => ({ ok: true, stdout: JSON.stringify(verdict) }),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
      stallTrigger: "both",
    },
  });
  assert.equal(r2.loop.stallEpisodeCount, 2);
}));

test("judge calls respect minimum interval for all triggers", () => {
  const pane = readFixture("hermes/trust-prompt-6s.txt");
  const loop = createObserverLoop();
  const silenceSec = 10;
  const t0 = 1_000_000;

  const first = observerTick(loop, `${pane}\na`, {
    mailboxAgeSec: silenceSec,
    silenceSec,
    now: () => t0,
  });
  Object.assign(loop, first);
  loop.stallEpisodeCount = 1;
  loop.lastJudgeAt = t0;
  loop.judgeCalledThisEpisode = true;

  const tooSoon = observerTick(loop, `${pane}\nb`, {
    mailboxAgeSec: silenceSec,
    silenceSec,
    now: () => t0 + 5000,
  });
  assert.equal(tooSoon.event, "stall_ongoing");

  loop.judgeCalledThisEpisode = true;
  const ready = observerTick(loop, `${pane}\nc`, {
    mailboxAgeSec: silenceSec,
    silenceSec,
    now: () => t0 + 11_000,
  });
  assert.equal(ready.event, "stall_detected");
});

test("post-answer escalation via real auto-answer path", withTempRuns(async () => {
  const state = createRunWithTmux();
  const pane = readFixture("cursor-agent/trust-prompt-6s.txt");
  let loop = createObserverLoop();
  const sent = [];
  const stall = handleStall({
    runId: state.runId,
    state,
    loop,
    capture: pane,
    deps: {
      roster: TEST_ROSTER,
      usage: {},
      judge: () => ({
        ok: true,
        stdout: JSON.stringify({
          state: "waiting_input",
          reason: "trust",
          action: "answer",
          keys: ["Enter"],
        }),
      }),
      sendKeys: (keys) => sent.push(...keys),
      now: () => Date.now(),
      mailboxAgeSec: DEFAULT_SILENCE_SEC,
    },
  });
  loop = stall.loop;
  assert.deepEqual(sent, ["Enter"]);
  assert.ok(loop.awaitingPostAnswer);

  for (let i = 0; i < DEFAULT_STALL_TICKS - 1; i++) {
    const next = observerTick(loop, pane);
    Object.assign(loop, next);
    assert.notEqual(next.event, "post_answer_stall");
  }
  const final = observerTick(loop, pane);
  assert.equal(final.event, "post_answer_stall");
  const result = handlePostAnswerStall({ runId: state.runId, loop, deps: {} });
  assert.equal(result.stop, true);
  assert.equal(runs.loadState(state.runId).status, "waiting_human");
}));

test("handleStallCeilingEscalate sets waiting_human", withTempRuns(async () => {
  const state = createRunWithTmux();
  const loop = createObserverLoop();
  const result = handleStallCeilingEscalate({ runId: state.runId, loop, deps: {} });
  assert.equal(result.stop, true);
  assert.equal(runs.loadState(state.runId).status, "waiting_human");
}));

test("parseJudgeJson unwraps cursor-agent result envelope", () => {
  const envelope = JSON.stringify({
    type: "result",
    subtype: "success",
    result: '{"state":"waiting_input","reason":"trust","action":"answer","keys":["Enter"],"evidence":"trust"}',
  });
  const r = parseJudgeJson(envelope);
  assert.equal(r.ok, true);
  assert.equal(r.verdict.action, "answer");
});

test("parseJudgeJson unwraps agy response envelope", () => {
  const envelope = JSON.stringify({
    status: "SUCCESS",
    response: '{"state":"waiting_input","reason":"trust","action":"answer","keys":["Enter"],"evidence":"trust"}',
  });
  const parsed = parseJudgeJson(envelope);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict.action, "answer");
});

test("auto-answer cap enforced", () => {
  const loop = createObserverLoop();
  loop.autoAnswerCount = MAX_AUTO_ANSWERS;
  const verdict = {
    state: "waiting_input",
    reason: "prompt",
    action: "answer",
    keys: ["Enter"],
    evidence: "ok",
  };
  const result = verifyVerdict(verdict, "same pane", {
    ...loop,
    mailboxAgeSec: DEFAULT_SILENCE_SEC,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(result.action, "escalate");
});

test("repeat-pane guard blocks second answer on same pane", () => {
  const pane = readFixture("opencode/trust-prompt-6s.txt");
  const loop = createObserverLoop();
  loop.answeredPanes.add(paneFingerprint(pane));
  const verdict = {
    state: "waiting_input",
    reason: "trust",
    action: "answer",
    keys: ["Enter"],
    evidence: "trust",
  };
  const result = verifyVerdict(verdict, pane, {
    ...loop,
    mailboxAgeSec: DEFAULT_SILENCE_SEC,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(result.action, "escalate");
});

test("working panes across CLIs with ticking footers do not pane-stall", () => {
  const workingMeta = [
    "cursor-agent/working.meta.json",
    "codex/working.meta.json",
    "claude/working.meta.json",
    "hermes/working.meta.json",
    "opencode/working.meta.json",
  ];
  for (const metaPath of workingMeta) {
    const meta = JSON.parse(readFixture(metaPath));
    const loop = createObserverLoop();
    let stalls = 0;
    for (const cap of meta.captures) {
      const pane = readFixture(cap.file);
      const next = observerTick(loop, pane, { mailboxAgeSec: 0 });
      Object.assign(loop, next);
      if (next.event === "stall_detected" && next.trigger !== "silence") stalls++;
    }
    assert.equal(stalls, 0, `${meta.cli} working fixtures should not pane-stall`);
  }
});

test("sendTmuxKeys invokes tmux send-keys per key", () => {
  const calls = [];
  sendTmuxKeys("sess", ["Enter", "y"], {
    execFile: (cmd, args) => calls.push([cmd, ...args]),
  });
  assert.deepEqual(calls, [
    ["tmux", "send-keys", "-t", "sess", "Enter"],
    ["tmux", "send-keys", "-t", "sess", "y"],
  ]);
});

test("defaultCapture returns empty string when tmux fails", () => {
  const out = defaultCapture("missing-session", {
    execFile: () => {
      throw new Error("no session");
    },
  });
  assert.equal(out, "");
});

test("isProcessAlive returns true for current pid", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
});

test("waitMailbox spawns and kills observer child", withTempRuns(async () => {
  const state = createRunWithTmux();
  runs.atomicWriteText(path.join(runs.mailboxDir(state.runId), "STATUS"), "watching");

  let spawned = false;
  let killed = false;
  const fakeChild = {
    exitCode: null,
    kill(sig) {
      killed = true;
      this.exitCode = 0;
      assert.equal(sig, "SIGTERM");
    },
  };

  const result = runs.waitMailbox(state.runId, {
    ceilingSec: 0,
    spawnObserver: () => {
      spawned = true;
      return fakeChild;
    },
  });
  assert.ok(spawned);
  assert.ok(killed);
  assert.equal(result.waitExit, 2);
}));

const INTEGRATION_ROSTER = {
  clis: { cursor: { cmd: ["cursor-agent", "--model", "{model}", "{prompt}"] } },
  models: { "grok-4.5-high": { provider: "xai", cli: ["cursor"] } },
  roles: { observer: { chain: ["cursor:grok-4.5-high"] } },
};

test("frozen pane and dead mailbox escalates after stall episode ceiling", withTempRuns(async (dir) => {
  const state = createRunWithTmux();
  const runId = state.runId;
  const frozen = readFixture("cursor-agent/trust-prompt-6s.txt");
  const silenceSec = 2;
  let judgeCalls = 0;
  const start = Date.now();

  await runObserver(runId, {
    pollSec: 0.2,
    stallTicks: 3,
    silenceSec,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    keepLock: true,
    capture: () => frozen,
    judge: () => {
      judgeCalls += 1;
      return { ok: true, stdout: JSON.stringify({ state: "working", reason: "busy", action: "wait" }) };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    shouldStop: () => Date.now() - start > 8000,
  });

  assert.ok(judgeCalls >= MAX_STALL_EPISODES);
  assert.equal(runs.loadState(runId).status, "waiting_human");
}));

test("heartbeating worker with moving pane never escalates", withTempRuns(async () => {
  const state = createRunWithTmux();
  const runId = state.runId;
  const paneA = readFixture("hermes/trust-prompt-6s.txt");
  const paneB = readFixture("hermes/trust-prompt-10s.txt");
  const silenceSec = 2;
  let tick = 0;
  let judgeCalls = 0;
  const start = Date.now();
  const beat = setInterval(() => touchMailbox(runId), 5000);

  await runObserver(runId, {
    pollSec: 0.2,
    stallTicks: 3,
    silenceSec,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    keepLock: true,
    capture: () => (tick++ % 2 ? paneA : paneB),
    judge: () => {
      judgeCalls += 1;
      return { ok: true, stdout: JSON.stringify({ state: "working", reason: "ok", action: "wait" }) };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    shouldStop: () => Date.now() - start > 6000,
  });
  clearInterval(beat);

  assert.equal(runs.loadState(runId).status, "watching");
  assert.equal(fs.existsSync(path.join(runs.mailboxDir(runId), "QUESTIONS.md")), false);
}));

test("alternating fresh and stale mailbox keeps judge calls bounded", withTempRuns(async () => {
  const state = createRunWithTmux();
  const runId = state.runId;
  const frozen = readFixture("cursor-agent/trust-prompt-6s.txt");
  const silenceSec = 2;
  let judgeCalls = 0;
  const start = Date.now();
  const beat = setInterval(() => touchMailbox(runId), silenceSec * 1500);

  await runObserver(runId, {
    pollSec: 0.2,
    stallTicks: 3,
    silenceSec,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    keepLock: true,
    capture: () => frozen,
    judge: () => {
      judgeCalls += 1;
      return { ok: true, stdout: JSON.stringify({ state: "working", reason: "busy", action: "wait" }) };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    shouldStop: () => Date.now() - start > 8000,
  });
  clearInterval(beat);

  assert.ok(judgeCalls <= 12, `expected bounded judge calls, got ${judgeCalls}`);
  assert.equal(runs.loadState(runId).status, "watching");
}));

test("waiting_input escalate with fresh mailbox is deferred then honoured on repeat", withTempRuns(async () => {
  const state = createRunWithTmux();
  const runId = state.runId;
  const frozen = readFixture("claude/working-20s.txt");
  const silenceSec = 2;
  let judgeCalls = 0;
  const start = Date.now();
  const beat = setInterval(() => touchMailbox(runId), 500);

  await runObserver(runId, {
    pollSec: 0.2,
    stallTicks: 3,
    silenceSec,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    keepLock: true,
    capture: () => frozen,
    judge: () => {
      judgeCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify({
          state: "waiting_input",
          reason: "screen has not moved",
          action: "escalate",
          question: "stuck?",
        }),
      };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    shouldStop: () => Date.now() - start > 6000,
  });
  clearInterval(beat);

  assert.ok(judgeCalls >= 2);
  assert.equal(runs.loadState(runId).status, "waiting_human");
}));

test("working escalate with fresh mailbox is deferred then honoured on repeat", withTempRuns(async () => {
  const state = createRunWithTmux();
  const runId = state.runId;
  const frozen = readFixture("claude/working-20s.txt");
  const silenceSec = 2;
  let judgeCalls = 0;
  const start = Date.now();
  const beat = setInterval(() => touchMailbox(runId), 500);

  await runObserver(runId, {
    pollSec: 0.2,
    stallTicks: 3,
    silenceSec,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    keepLock: true,
    capture: () => frozen,
    judge: () => {
      judgeCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify({
          state: "working",
          reason: "frozen screen",
          action: "escalate",
          question: "stuck?",
        }),
      };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    shouldStop: () => Date.now() - start > 6000,
  });
  clearInterval(beat);

  assert.ok(judgeCalls >= 2);
  assert.equal(runs.loadState(runId).status, "waiting_human");
}));

// 20 claude workers sat 15-20 min on Claude Code's workspace-trust dialog
// until the judge pressed [Down, Enter] past the 900 s stall threshold. The
// fixture is a real pane from one of those runs (OBSERVATION.log pane_fp).
const TRUST_PANE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/claude-workspace-trust.txt"),
  "utf8",
);
const TRUST_CWD = "/home/bbbee/projects/tasks/team-up-canary-review";

test("claude workspace-trust answer is honoured when mailbox is still fresh", () => {
  const verdict = {
    state: "waiting_input",
    reason: "trust",
    action: "answer",
    keys: ["Down", "Enter"],
    evidence: "trust",
  };
  const result = verifyVerdict(verdict, TRUST_PANE, {
    ...createObserverLoop(),
    cwd: TRUST_CWD,
    cli: "claude",
    mailboxAgeSec: 0,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(result.action, "answer");
});

test("fresh mailbox still downgrades non-trust claude answers", () => {
  const verdict = {
    state: "waiting_input",
    reason: "other prompt",
    action: "answer",
    keys: ["Enter"],
    evidence: "x",
  };
  const result = verifyVerdict(verdict, TRUST_PANE, {
    ...createObserverLoop(),
    cwd: TRUST_CWD,
    cli: "claude",
    mailboxAgeSec: 0,
    silenceSec: DEFAULT_SILENCE_SEC,
  });
  assert.equal(result.action, "wait");
  assert.match(result.reason, /mailbox fresh/);
});

test("claudeTrustPromptKeys matches only the observed dialog for the run's own cwd", () => {
  assert.deepEqual(claudeTrustPromptKeys(TRUST_PANE, TRUST_CWD), ["Down", "Enter"]);
  assert.equal(claudeTrustPromptKeys(TRUST_PANE, "/home/bbbee/projects/tasks/other"), null);
  // Cursor already on "Yes": never observed, and a mid-transition repaint.
  const moved = TRUST_PANE.replace("❯ No, exit", "  No, exit").replace("   Yes, I trust", " ❯ Yes, I trust");
  assert.equal(claudeTrustPromptKeys(moved, TRUST_CWD), null);
  for (const fixture of ["claude/startup-idle-3s.txt", "claude/trust-prompt-6s.txt", "claude/permission-prompt-20s.txt"]) {
    assert.equal(claudeTrustPromptKeys(readFixture(fixture), TRUST_CWD), null, fixture);
  }
});

// Claude Code hard-wraps the path at the pane width (78 columns in an 80-wide
// pane). WRAPPED_PANE is run li88's real pane (OBSERVATION.log pane_fp): the
// judge confirmed it after 1141 s. ALLOWLIST_PANE is run 34tq's dialog,
// rebuilt from Claude Code 2.1.303's TrustDialog and the clone's own
// .claude/settings.local.json (no raw capture was logged): the judge asked
// Benni whether to trust the clone instead.
const trustFixture = (name) => fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name),
  "utf8",
);
const WRAPPED_PANE = trustFixture("claude-workspace-trust-wrapped.txt");
const WRAPPED_CWD = "/home/bbbee/.team-up/spender/clones/tim-ubun-1011-ns-01M4MGMH8X3CMT7YN7365NHDWS";
const ALLOWLIST_PANE = trustFixture("claude-workspace-trust-allowlist.txt");
const ALLOWLIST_CWD = "/home/bbbee/.team-up/spender/clones/pr-ZF-IT-Automation-SpaceColosseum-2-6c871aca58d6";

test("claudeTrustPromptKeys joins a path Claude Code wrapped at the pane width", () => {
  assert.deepEqual(claudeTrustPromptKeys(WRAPPED_PANE, WRAPPED_CWD), ["Down", "Enter"]);
  assert.deepEqual(claudeTrustPromptKeys(ALLOWLIST_PANE, ALLOWLIST_CWD), ["Down", "Enter"]);
  // The first wrapped line alone is another folder.
  assert.equal(claudeTrustPromptKeys(WRAPPED_PANE, WRAPPED_CWD.slice(0, -1)), null);
  assert.equal(claudeTrustPromptKeys(ALLOWLIST_PANE, ALLOWLIST_CWD.slice(0, 78)), null);
  assert.equal(claudeTrustWorkspace(ALLOWLIST_PANE), ALLOWLIST_CWD);
  // Quoted in a worker's pane, with its own UI below: not the dialog.
  assert.equal(claudeTrustWorkspace(`${TRUST_PANE}\n> next prompt\n`), null);
  // A stale dialog scrolled above the live one is not the one on screen.
  assert.equal(claudeTrustWorkspace(`${ALLOWLIST_PANE}\n${WRAPPED_PANE}`), WRAPPED_CWD);
});

function trustRun({ cli = "claude", cwd = TRUST_CWD } = {}) {
  const state = runs.createRun({
    cwd,
    role: "reviewer",
    parent: { cli: "claude", attach: "manual" },
    worker: { cli, tmux: "test-claude-worker" },
    prompt: "review",
  });
  runs.setStatus(state.runId, "watching");
  return state.runId;
}

async function observeTrust(runId, { ticks = 2, pane = TRUST_PANE } = {}) {
  const sent = [];
  let judgeCalls = 0;
  let n = 0;
  await runObserver(runId, {
    pollSec: 0.001,
    silenceSec: 900,
    roster: INTEGRATION_ROSTER,
    usage: {},
    parentPid: process.pid,
    isParentAlive: () => true,
    acquireLock: () => ({ ok: true }),
    keepLock: true,
    capture: () => pane,
    judge: () => {
      judgeCalls += 1;
      // What the judge told 34tq: a question for Benni.
      return { ok: true, stdout: JSON.stringify({ state: "waiting_input", reason: "trust", action: "escalate", question: "Trust this clone?" }) };
    },
    sendKeys: (keys) => sent.push(keys),
    sleep: async () => { n += 1; },
    shouldStop: () => n >= ticks,
  });
  return { sent, judgeCalls };
}

test("a claude worker on the trust dialog for its cwd is answered on the first tick, without the judge", withTempRuns(async () => {
  const runId = trustRun();
  const { sent, judgeCalls } = await observeTrust(runId);
  assert.deepEqual(sent, [["Down", "Enter"]], "answered once, not again on the unchanged pane");
  assert.equal(judgeCalls, 0);
  const entries = fs.readFileSync(observationLogPath(runId), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const action = entries.find((e) => e.kind === "action");
  assert.equal(action.action, "answer");
  assert.deepEqual(action.keys, ["Down", "Enter"]);
  assert.match(action.reason, /trust/);
  assert.ok(action.pane_fp, "counted by hydrateLoopFromLog for the cap and the repeat guard");
}));

test("no trust fast path for another cwd, another cli, or a pane already answered", withTempRuns(async () => {
  assert.deepEqual((await observeTrust(trustRun({ cwd: "/home/bbbee/projects/tasks/other" }))).sent, []);
  assert.deepEqual((await observeTrust(trustRun({ cli: "cursor" }))).sent, []);
  const answered = trustRun();
  appendObservationLog(answered, { kind: "action", action: "answer", keys: ["Down", "Enter"], pane_fp: paneFingerprint(TRUST_PANE) });
  assert.deepEqual((await observeTrust(answered)).sent, []);
}));

test("run 34tq's trust dialog, an 85-char clone path, is answered on the first tick", withTempRuns(async () => {
  const { sent, judgeCalls } = await observeTrust(trustRun({ cwd: ALLOWLIST_CWD }), { pane: ALLOWLIST_PANE });
  assert.deepEqual(sent, [["Down", "Enter"]]);
  assert.equal(judgeCalls, 0);
}));

function assertTrustFailure(runId) {
  const state = runs.loadState(runId);
  assert.equal(state.status, "failed");
  assert.match(state.failure.error, /^observer: .*workspace-trust dialog/);
  assert.equal(fs.existsSync(path.join(runs.mailboxDir(runId), "QUESTIONS.md")), false, "never a question for the human");
  // runs wait and ops-run.sh (the Telegram report) read the reason from FAILURE.md.
  assert.equal(fs.readFileSync(path.join(runs.mailboxDir(runId), "FAILURE.md"), "utf8").trim(), state.failure.error);
  assert.equal(runs.classifyMailbox(runId).error, state.failure.error);
  return state.failure.error;
}

test("a trust dialog for another folder fails the run once it stalls: no judge, no question", withTempRuns(async () => {
  const runId = trustRun({ cwd: "/home/bbbee/projects/tasks/other" });
  const { sent, judgeCalls } = await observeTrust(runId, { ticks: 8 });
  assert.deepEqual(sent, []);
  assert.equal(judgeCalls, 0);
  const error = assertTrustFailure(runId);
  assert.match(error, /team-up-canary-review \(run cwd \/home\/bbbee\/projects\/tasks\/other\): it names a folder other than/);
  // Only a spender run has a Retry: the text names the way that exists for each.
  assert.match(error, /open Claude Code there once and trust it\. A usage-spender task: Retry in the dashboard's inbox starts it again/);
  assert.match(error, /Any other task: start it again by hand\.$/);
  assert.doesNotMatch(error, /retry the run|ledger\.json/);
}));

test("another cli's pane is never failed as a Claude trust dialog: it goes to the judge as before", withTempRuns(async () => {
  const runId = trustRun({ cli: "cursor" });
  const { sent, judgeCalls } = await observeTrust(runId, { ticks: 8 });
  assert.deepEqual(sent, []);
  assert.ok(judgeCalls >= 1);
  assert.notEqual(runs.loadState(runId).status, "failed");
}));

test("a trust dialog still on screen after the fast path answered fails the run", withTempRuns(async () => {
  const runId = trustRun();
  const { sent, judgeCalls } = await observeTrust(runId, { ticks: 8 });
  assert.deepEqual(sent, [["Down", "Enter"]], "answered once, never again");
  assert.equal(judgeCalls, 0);
  assert.match(assertTrustFailure(runId), /: it was confirmed once and is still showing\./);
}));

test("the judge writes its question for the human in the roster language", withTempRuns(async () => {
  const prompt = (language) => buildJudgePrompt({ pane: "p", cli: "cursor", runId: "r", role: "w", elapsedSec: 1, language });
  for (const language of [undefined, null, "en", "xx", "constructor", "toString"]) {
    assert.match(prompt(language), /"question":"text when action=escalate, in English for a non-technical reader"/);
  }
  assert.match(prompt("de"), /in German \(Deutsch, informal du\) for a non-technical reader/);

  const state = createRunWithTmux();
  const prompts = [];
  handleStall({
    runId: state.runId,
    state,
    loop: createObserverLoop(),
    capture: "frozen",
    deps: {
      roster: { ...INTEGRATION_ROSTER, language: "de" },
      usage: {},
      judge: ({ argv }) => {
        prompts.push(argv.at(-1));
        return { ok: true, stdout: JSON.stringify({ state: "working", reason: "busy", action: "wait" }) };
      },
      mailboxAgeSec: 0,
    },
  });
  assert.match(prompts[0], /German \(Deutsch, informal du\)/);
}));
