import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { ensureBrokerSession, sendBrokerShutdown, teardownBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import * as processLib from "../plugins/codex/scripts/lib/process.mjs";
import { createJobProgressUpdater } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const { isRecordedProcessGone, readProcessStartToken, terminateProcessTree } = processLib;
const shouldSignalRecordedProcess = processLib.shouldSignalRecordedProcess ?? (() => { throw new Error("shouldSignalRecordedProcess is missing"); });
import { listJobs, readJobFile, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

// Process start tokens are not available on Windows.
const TOKENS = process.platform === "win32" ? { skip: "no process start tokens on Windows" } : {};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

// Short limits so a withheld reply fails within seconds instead of minutes.
const FAST_TIMEOUTS = {
  CODEX_COMPANION_RPC_TIMEOUT_MS: "1500",
  CODEX_COMPANION_TURN_IDLE_TIMEOUT_MS: "1500",
  CODEX_COMPANION_CLOSE_TIMEOUT_MS: "1000"
};

function setupRepo(behavior) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return {
    repo,
    binDir,
    fakeState: () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8")),
    env: (sessionId = "sess-a", extra = {}) => ({
      ...buildEnv(binDir),
      ...FAST_TIMEOUTS,
      CODEX_COMPANION_SESSION_ID: sessionId,
      ...extra
    })
  };
}

function task(ctx, args, options = {}) {
  return spawnSync("node", [SCRIPT, "task", ...args], {
    cwd: ctx.repo,
    env: options.env ?? ctx.env(),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 60000
  });
}

// A thread linked under the key, so --resume-last resumes it.
function linkThread(ctx, key, threadId = "thr_1") {
  assert.equal(task(ctx, ["--link-key", key, "--json", "first round"]).status, 0);
  if (threadId) {
    assert.equal(listJobs(ctx.repo).find((job) => job.linkKey === key)?.threadId, threadId);
  }
}

function jobsForKey(ctx, key) {
  return listJobs(ctx.repo).filter((job) => job.linkKey === key);
}

function deadPid() {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

test("resume asks Codex for thread metadata only (excludeTurns)", () => {
  const ctx = setupRepo();
  linkThread(ctx, "impl");

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).resumed, true);
  assert.equal(ctx.fakeState().lastResumeParams.excludeTurns, true);
});

test("resume falls back to a full resume when the app-server rejects excludeTurns", () => {
  const ctx = setupRepo("resume-rejects-exclude-turns");
  linkThread(ctx, "impl");

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).threadId, "thr_1");
  assert.equal("excludeTurns" in ctx.fakeState().lastResumeParams, false);
});

test("a large resume reply reaches the companion through the broker", () => {
  const ctx = setupRepo("resume-large-reply");
  linkThread(ctx, "impl");
  const env = ctx.env("sess-a");

  // Without excludeTurns support the fake sends ~3 MB of history in many chunks.
  const result = spawnSync("node", ["-e", `
    import(${JSON.stringify(path.join(ROOT, "plugins", "codex", "scripts", "lib", "app-server.mjs"))}).then(async ({ CodexAppServerClient }) => {
      const client = await CodexAppServerClient.connect(process.argv[1]);
      const response = await client.request("thread/resume", { threadId: "thr_1", cwd: process.argv[1] });
      process.stdout.write(String(JSON.stringify(response).length) + " " + client.transport);
      await client.close();
    });
  `, ctx.repo], { cwd: ctx.repo, env, encoding: "utf8", timeout: 30000 });

  assert.equal(result.status, 0, result.stderr);
  const [length, transport] = result.stdout.split(" ");
  assert.equal(transport, "broker");
  assert.ok(Number(length) > 3 * 1024 * 1024, `reply was ${length} bytes`);
});

test("a resume that never returns fails the job with a clear message instead of hanging", () => {
  const ctx = setupRepo("resume-hangs");
  linkThread(ctx, "impl");

  const started = Date.now();
  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"], { timeoutMs: 30000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the companion hung");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /thread\/resume/);
  assert.match(result.stderr, /did not answer/);
  assert.ok(Date.now() - started < 25000);
  const failed = jobsForKey(ctx, "impl").find((job) => job.status !== "completed");
  assert.equal(failed.status, "failed");
  assert.match(failed.errorMessage, /thread\/resume/);
  assert.equal(failed.pid, null);
  // No turn was started on the thread whose resume never returned.
  assert.equal(ctx.fakeState().turnStartRequests, 1);
});

test("after a resume timeout the shared broker restarts Codex and the resume is retried once", () => {
  const ctx = setupRepo("resume-hangs-once");
  linkThread(ctx, "impl");
  const startsBefore = ctx.fakeState().appServerStarts;

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"], { timeoutMs: 30000 });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.resumed, true);
  assert.ok(ctx.fakeState().appServerStarts > startsBefore, "the broker did not restart its Codex app-server");
  assert.equal(ctx.fakeState().resumeRequests, 2);
  assert.equal(ctx.fakeState().turnStartRequests, 2);
});

// What brew upgrade does: the codex on PATH becomes a different file, while the
// running app-server still belongs to the old one (whose helpers may be gone).
function replaceCodex(ctx) {
  const codex = path.join(ctx.binDir, "codex");
  fs.copyFileSync(codex, `${codex}.new`);
  fs.chmodSync(`${codex}.new`, 0o755);
  fs.renameSync(`${codex}.new`, codex);
}

test("a Codex binary replaced by an upgrade gets a new app-server before the next request", () => {
  const ctx = setupRepo("review-ok");
  assert.equal(task(ctx, ["--json", "first round"]).status, 0);
  const startsBefore = ctx.fakeState().appServerStarts;

  replaceCodex(ctx);

  const upgraded = task(ctx, ["--json", "second round"]);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1, "the broker kept the app-server of the old binary");

  // The same binary again: no further restart.
  assert.equal(task(ctx, ["--json", "third round"]).status, 0);
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1);
});

test("an upgrade between thread/start and turn/start leaves that turn on the app-server that knows the thread", async () => {
  const ctx = setupRepo("review-ok");
  const endpoint = await startBroker(ctx);
  const a = brokerSocket(endpoint);
  await a.connected;
  const started = await a.reply(a.send("thread/start", { cwd: ctx.repo }));
  const startsBefore = ctx.fakeState().appServerStarts;

  replaceCodex(ctx);
  const turn = await a.reply(a.send("turn/start", { threadId: started.result.thread.id, input: [{ type: "text", text: "go", text_elements: [] }] }));
  assert.equal(turn.error, undefined, JSON.stringify(turn.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore, "the broker replaced the app-server between thread/start and turn/start");

  // The next request that loads no thread of the old app-server gets the new one.
  let next;
  const deadline = Date.now() + 8000;
  do {
    next = await a.reply(a.send("thread/start", { cwd: ctx.repo }));
    if (next.error?.code !== BROKER_BUSY_RPC_CODE) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(next.error, undefined, JSON.stringify(next.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1);
  a.socket.destroy();
  await sendBrokerShutdown(endpoint);
});

test("an upgrade is not applied while another client may hold a thread on the old app-server", async () => {
  const ctx = setupRepo("review-ok");
  const endpoint = await startBroker(ctx);
  const a = brokerSocket(endpoint);
  const b = brokerSocket(endpoint);
  await Promise.all([a.connected, b.connected]);
  const started = await a.reply(a.send("thread/start", { cwd: ctx.repo }));
  const startsBefore = ctx.fakeState().appServerStarts;

  replaceCodex(ctx);
  // b's request would restart the app-server if b were alone; a still prepares its turn.
  const listed = await b.reply(b.send("thread/list", {}));
  assert.equal(listed.error, undefined, JSON.stringify(listed.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore);
  const turn = await a.reply(a.send("turn/start", { threadId: started.result.thread.id, input: [{ type: "text", text: "go", text_elements: [] }] }));
  assert.equal(turn.error, undefined, JSON.stringify(turn.error));

  // Once b is the only client left, its next request gets the new app-server.
  a.socket.destroy();
  let next;
  const deadline = Date.now() + 8000;
  do {
    next = await b.reply(b.send("thread/start", { cwd: ctx.repo }));
    if (next.error?.code !== BROKER_BUSY_RPC_CODE && ctx.fakeState().appServerStarts > startsBefore) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(next.error, undefined, JSON.stringify(next.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1);
  b.socket.destroy();
  await sendBrokerShutdown(endpoint);
});

test("idle connected clients don't keep the app-server of a replaced codex", async () => {
  const ctx = setupRepo("review-ok");
  const endpoint = await startBroker(ctx);
  const a = brokerSocket(endpoint);
  const b = brokerSocket(endpoint);
  await Promise.all([a.connected, b.connected]);
  assert.equal((await a.reply(a.send("thread/list", {}))).error, undefined);
  const startsBefore = ctx.fakeState().appServerStarts;

  replaceCodex(ctx);
  // Neither client has prepared a thread: b's new thread runs on the new codex.
  const started = await b.reply(b.send("thread/start", { cwd: ctx.repo }));
  assert.equal(started.error, undefined, JSON.stringify(started.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1);
  a.socket.destroy();
  b.socket.destroy();
  await sendBrokerShutdown(endpoint);
});

test("a client whose turn finished with its acknowledgement doesn't hold back the upgrade", async () => {
  const ctx = setupRepo("batched-replies");
  const endpoint = await startBroker(ctx);
  const a = brokerSocket(endpoint);
  const b = brokerSocket(endpoint);
  await Promise.all([a.connected, b.connected]);
  const started = await a.reply(a.send("thread/start", { cwd: ctx.repo }));
  const turn = await a.reply(a.send("turn/start", { threadId: started.result.thread.id, input: [{ type: "text", text: "go", text_elements: [] }] }));
  assert.equal(turn.error, undefined, JSON.stringify(turn.error));
  const startsBefore = ctx.fakeState().appServerStarts;

  replaceCodex(ctx);
  // a stays connected, but its turn is over: b's new thread runs on the new codex.
  let next;
  const deadline = Date.now() + 8000;
  do {
    next = await b.reply(b.send("thread/start", { cwd: ctx.repo }));
    if (next.error?.code !== BROKER_BUSY_RPC_CODE) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(next.error, undefined, JSON.stringify(next.error));
  assert.equal(ctx.fakeState().appServerStarts, startsBefore + 1);
  a.socket.destroy();
  b.socket.destroy();
  await sendBrokerShutdown(endpoint);
});

test("an empty PATH entry is the working directory, as for spawning codex", () => {
  const dir = makeTempDir();
  installFakeCodex(dir);
  const env = { PATH: `:${process.env.PATH}` };
  assert.ok(processLib.commandFileIdentity("codex", env, dir)?.startsWith(fs.realpathSync(path.join(dir, "codex"))));
  assert.ok(processLib.commandFileIdentity("codex", { PATH: "" }, dir)?.startsWith(fs.realpathSync(path.join(dir, "codex"))));
  assert.equal(processLib.commandFileIdentity("codex", { PATH: "" }, makeTempDir()), null);
  assert.equal(processLib.commandFileIdentity("codex", {}, dir), null);
});

test("a broker keeps serving other clients after an upstream request timed out", () => {
  const ctx = setupRepo("resume-hangs");
  linkThread(ctx, "impl");
  assert.equal(task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"], { timeoutMs: 30000 }).status, 1);

  const startsBefore = ctx.fakeState().appServerStarts;
  const fresh = task(ctx, ["--link-key", "review", "--json", "new thread"]);

  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(JSON.parse(fresh.stdout).resumed, false);
  // Served by the broker's restarted app-server, not by a direct fallback.
  assert.equal(ctx.fakeState().appServerStarts, startsBefore);
});

test("a turn/start that is never acknowledged fails without replaying the turn", () => {
  const ctx = setupRepo("turn-start-hangs");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 30000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the companion hung");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /turn\/start/);
  assert.match(result.stderr, /may still be running/);
  assert.equal(ctx.fakeState().turnStartRequests, 1);
  assert.equal(jobsForKey(ctx, "impl")[0].status, "failed");
});

test("a turn that goes quiet is interrupted after the idle limit and the job fails", () => {
  const ctx = setupRepo("turn-never-completes");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 30000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the companion hung");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No activity from Codex/);
  assert.equal(ctx.fakeState().lastInterrupt.threadId, "thr_1");
  const [job] = jobsForKey(ctx, "impl");
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /No activity from Codex/);
});

test("a running job whose process is gone no longer blocks its link key and shows as failed", () => {
  const ctx = setupRepo();
  linkThread(ctx, "impl");
  upsertJob(ctx.repo, {
    id: "task-dead",
    kind: "task",
    jobClass: "task",
    status: "running",
    phase: "starting",
    sessionId: "sess-a",
    linkKey: "impl",
    pid: deadPid()
  });
  writeJobFile(ctx.repo, "task-dead", { id: "task-dead", status: "running", phase: "starting", linkKey: "impl" });

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: ctx.repo, env: ctx.env() });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"]);
  assert.equal(result.status, 0, result.stderr);

  const dead = listJobs(ctx.repo).find((job) => job.id === "task-dead");
  assert.equal(dead.status, "failed");
  assert.match(dead.errorMessage, /exited before the job finished/);
  const stored = readJobFile(resolveJobFile(ctx.repo, "task-dead"));
  assert.equal(stored.status, "failed");
  assert.match(stored.errorMessage, /exited before the job finished/);
});

test("a running job whose pid now belongs to another process is treated as dead", TOKENS, () => {
  const ctx = setupRepo();
  upsertJob(ctx.repo, {
    id: "task-reused",
    kind: "task",
    jobClass: "task",
    status: "running",
    sessionId: "sess-a",
    linkKey: "impl",
    pid: process.pid,
    pidStartToken: "not-the-start-of-this-process"
  });

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "question"]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(listJobs(ctx.repo).find((job) => job.id === "task-reused").status, "failed");
});

test("a running job whose process is alive still blocks its link key", () => {
  const ctx = setupRepo();
  upsertJob(ctx.repo, {
    id: "task-alive",
    kind: "task",
    jobClass: "task",
    status: "running",
    sessionId: "sess-a",
    linkKey: "impl",
    pid: process.pid,
    pidStartToken: readProcessStartToken(process.pid)
  });

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "question"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /is still running/);
  assert.equal(listJobs(ctx.repo).find((job) => job.id === "task-alive").status, "running");
});

test("a job records the start token of its process", TOKENS, () => {
  const ctx = setupRepo("turn-never-completes");
  const child = spawn("node", [SCRIPT, "task", "--link-key", "impl", "--json", "first round"], {
    cwd: ctx.repo,
    env: ctx.env("sess-a", { CODEX_COMPANION_TURN_IDLE_TIMEOUT_MS: "60000" }),
    stdio: "ignore"
  });
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const poll = () => {
      const job = jobsForKey(ctx, "impl")[0];
      if (job?.status === "running" && job.pid === child.pid && job.pidStartToken) {
        try {
          assert.equal(job.pidStartToken, readProcessStartToken(child.pid));
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          child.kill("SIGKILL");
        }
        return;
      }
      if (Date.now() > deadline) {
        child.kill("SIGKILL");
        reject(new Error(`no running job with a start token: ${JSON.stringify(job)}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
});

test("a foreground task stopped by SIGTERM marks its job failed", async () => {
  const ctx = setupRepo("turn-never-completes");
  const child = spawn("node", [SCRIPT, "task", "--link-key", "impl", "--json", "first round"], {
    cwd: ctx.repo,
    env: ctx.env("sess-a", { CODEX_COMPANION_TURN_IDLE_TIMEOUT_MS: "60000" }),
    stdio: "ignore"
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));

  const deadline = Date.now() + 15000;
  while (!(jobsForKey(ctx, "impl")[0]?.threadId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill("SIGTERM");
  const { code } = await exited;

  assert.notEqual(code, 0);
  const [job] = jobsForKey(ctx, "impl");
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /SIGTERM/);
  assert.equal(job.pid, null);
});

test("a late reply after a client-side timeout is ignored and the client keeps working", async () => {
  const ctx = setupRepo("resume-slow-once");
  linkThread(ctx, "impl");
  const client = await CodexAppServerClient.connect(ctx.repo, {
    disableBroker: true,
    env: ctx.env(),
    requestTimeoutMs: 300
  });
  try {
    await assert.rejects(
      client.request("thread/resume", { threadId: "thr_1", cwd: ctx.repo }),
      (error) => error.code === "RPC_TIMEOUT" && /thread\/resume/.test(error.message)
    );
    assert.equal(client.pending.size, 0);
    // The fake answers the first resume after 800 ms; that reply must be dropped.
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(ctx.fakeState().resumeDelayConsumed, true);
    const response = await client.request("thread/resume", { threadId: "thr_1", cwd: ctx.repo }, { timeoutMs: 5000 });
    assert.equal(response.thread.id, "thr_1");
    assert.equal(client.pending.size, 0);
  } finally {
    await client.close();
  }
});

test("closing a client whose app-server ignores stdin end and SIGTERM still finishes", async () => {
  const ctx = setupRepo("ignores-shutdown");
  const client = await CodexAppServerClient.connect(ctx.repo, {
    disableBroker: true,
    env: ctx.env(),
    closeTimeoutMs: 300
  });
  const started = Date.now();
  await client.close();
  assert.ok(Date.now() - started < 5000, `close took ${Date.now() - started} ms`);
  assert.notEqual(client.proc.exitCode === null && client.proc.signalCode === null, true);
});


function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test("an app-server that never answers initialize is killed and connect fails", async () => {
  const ctx = setupRepo("initialize-hangs");
  const started = Date.now();
  await assert.rejects(
    CodexAppServerClient.connect(ctx.repo, { disableBroker: true, env: ctx.env(), requestTimeoutMs: 300, closeTimeoutMs: 300 }),
    /initialize/
  );
  assert.ok(Date.now() - started < 5000);
  const [pid] = ctx.fakeState().appServerPids;
  assert.ok(await waitUntil(() => !isAlive(pid)), `app-server ${pid} still running`);
});

test("a direct app-server that closes its output fails pending requests at once", async () => {
  const ctx = setupRepo("closes-stdout");
  const client = await CodexAppServerClient.connect(ctx.repo, {
    disableBroker: true,
    env: ctx.env(),
    requestTimeoutMs: 30000,
    closeTimeoutMs: 300
  });
  const started = Date.now();
  try {
    await assert.rejects(client.request("thread/start", { cwd: ctx.repo }), /closed|exited/);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  } finally {
    await client.close();
  }
});

test("events of other threads do not keep a quiet turn alive", () => {
  const ctx = setupRepo("turn-quiet-with-noise");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 20000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the idle limit never fired");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No activity from Codex/);
});

function brokerSocket(endpoint) {
  const socket = net.createConnection({ path: parseBrokerEndpoint(endpoint).path });
  socket.setEncoding("utf8");
  const messages = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        messages.push(JSON.parse(line));
      }
    }
  });
  socket.on("error", () => {});
  let nextId = 1;
  return {
    socket,
    messages,
    connected: new Promise((resolve) => socket.on("connect", resolve)),
    send(method, params = {}) {
      const id = nextId++;
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
      return id;
    },
    async reply(id, timeoutMs = 5000) {
      assert.ok(await waitUntil(() => messages.some((message) => message.id === id), timeoutMs), `no reply to ${id}`);
      return messages.find((message) => message.id === id);
    }
  };
}

async function startBroker(ctx) {
  const env = ctx.env();
  const session = await ensureBrokerSession(ctx.repo, { env });
  assert.ok(session?.endpoint, "broker did not start");
  return session.endpoint;
}

for (const when of ["before turn/start is acknowledged", "while its turn runs"]) {
  test(`a client that disconnects ${when} gets its turn interrupted and leaks no events`, async () => {
    const ctx = setupRepo(when.startsWith("before") ? "turn-start-slow-ack" : "turn-never-completes");
    const endpoint = await startBroker(ctx);

    const a = brokerSocket(endpoint);
    await a.connected;
    const started = await a.reply(a.send("thread/start", { cwd: ctx.repo }));
    const threadA = started.result.thread.id;
    const turnRequest = a.send("turn/start", { threadId: threadA, input: [{ type: "text", text: "go", text_elements: [] }] });
    if (!when.startsWith("before")) {
      await a.reply(turnRequest);
    }
    a.socket.destroy();

    // Another client may only proceed once the orphaned turn is over.
    const b = brokerSocket(endpoint);
    await b.connected;
    let answer;
    const deadline = Date.now() + 8000;
    do {
      answer = await b.reply(b.send("thread/list", {}));
      if (answer.error?.code !== BROKER_BUSY_RPC_CODE) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);

    assert.equal(answer.error, undefined, JSON.stringify(answer.error));
    assert.equal(ctx.fakeState().lastInterrupt?.threadId, threadA);
    const leaked = b.messages.filter((message) => message.method && message.params?.threadId === threadA);
    assert.deepEqual(leaked, []);
    b.socket.destroy();
    await sendBrokerShutdown(endpoint);
  });
}

test("a broker shutdown request to a silent endpoint returns within its limit", async () => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, "silent.sock");
  const held = [];
  const server = net.createServer((socket) => held.push(socket));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const started = Date.now();
    await sendBrokerShutdown(`unix:${socketPath}`, { timeoutMs: 300 });
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  } finally {
    for (const socket of held) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

function recordForeignRunningJob(ctx, pid, extra = {}) {
  upsertJob(ctx.repo, {
    id: "task-foreign",
    kind: "task",
    jobClass: "task",
    status: "running",
    sessionId: "sess-a",
    pid,
    pidStartToken: "not-the-start-of-this-process",
    ...extra
  });
}

function spawnSleeper() {
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  sleeper.unref();
  return sleeper;
}

test("cancel does not signal a process that reused a job's pid", TOKENS, async (t) => {
  const ctx = setupRepo();
  const sleeper = spawnSleeper();
  t.after(() => sleeper.kill("SIGKILL"));
  recordForeignRunningJob(ctx, sleeper.pid);

  const result = run("node", [SCRIPT, "cancel", "task-foreign", "--json"], { cwd: ctx.repo, env: ctx.env() });

  assert.equal(result.status, 0, result.stderr);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(isAlive(sleeper.pid), true, "cancel killed an unrelated process");
  assert.equal(listJobs(ctx.repo).find((job) => job.id === "task-foreign").status, "cancelled");
});

test("SessionEnd does not signal a process that reused a job's pid", TOKENS, async (t) => {
  const ctx = setupRepo();
  const sleeper = spawnSleeper();
  t.after(() => sleeper.kill("SIGKILL"));
  recordForeignRunningJob(ctx, sleeper.pid);

  const result = run("node", [path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs"), "SessionEnd"], {
    cwd: ctx.repo,
    env: ctx.env(),
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-a", cwd: ctx.repo })
  });

  assert.equal(result.status, 0, result.stderr);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(isAlive(sleeper.pid), true, "SessionEnd killed an unrelated process");
  assert.equal(listJobs(ctx.repo).some((job) => job.id === "task-foreign"), false);
});

test("a turn that completes together with its acknowledgement leaves the broker free", () => {
  const ctx = setupRepo("batched-replies");

  const first = task(ctx, ["--link-key", "impl", "--json", "first round"]);
  const second = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"]);

  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  // No orphan interrupt for the finished turn, and no app-server restart.
  assert.equal(ctx.fakeState().lastInterrupt, null);
  assert.equal(ctx.fakeState().appServerStarts, 1);
});

function runClientScript(ctx, source, timeoutMs = 20000) {
  const started = Date.now();
  const result = spawnSync("node", ["--input-type=module", "-e", source, ctx.repo], {
    cwd: ctx.repo,
    env: ctx.env(),
    encoding: "utf8",
    timeout: timeoutMs
  });
  return { ...result, elapsedMs: Date.now() - started };
}

const APP_SERVER_MODULE = JSON.stringify(path.join(ROOT, "plugins", "codex", "scripts", "lib", "app-server.mjs"));

test("a write error on the app-server's stdin fails pending requests instead of crashing", () => {
  const ctx = setupRepo();
  // An EPIPE arrives as an asynchronous error event on the child's stdin; an
  // unhandled one would crash the process.
  const result = runClientScript(ctx, `
    const { CodexAppServerClient } = await import(${APP_SERVER_MODULE});
    const client = await CodexAppServerClient.connect(process.argv[1], { disableBroker: true, requestTimeoutMs: 30000, closeTimeoutMs: 300 });
    const pending = client.request("thread/list", {}).then(() => "answered", (error) => "rejected: " + error.message);
    client.proc.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    process.stdout.write(await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve("still pending"), 5000).unref())]));
    await client.close();
  `);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^rejected/);
});

test("closing a direct client does not wait for descendants that hold its output pipes", () => {
  const ctx = setupRepo("descendant-holds-stdout");
  const result = runClientScript(ctx, `
    const { CodexAppServerClient } = await import(${APP_SERVER_MODULE});
    const client = await CodexAppServerClient.connect(process.argv[1], { disableBroker: true, closeTimeoutMs: 300 });
    await client.close();
  `);

  assert.equal(result.status, 0, result.stderr);
  // The descendant lives 3 s; the client process must not wait for it.
  assert.ok(result.elapsedMs < 2500, `exited after ${result.elapsedMs} ms`);
});

test("name updates of other threads do not keep a quiet turn alive", () => {
  const ctx = setupRepo("turn-quiet-with-name-noise");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 20000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the idle limit never fired");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No activity from Codex/);
});

test("SessionEnd during a running task leaves no job record behind", async () => {
  const ctx = setupRepo("turn-never-completes");
  const child = spawn("node", [SCRIPT, "task", "--link-key", "impl", "--json", "first round"], {
    cwd: ctx.repo,
    env: ctx.env("sess-a", { CODEX_COMPANION_TURN_IDLE_TIMEOUT_MS: "60000" }),
    stdio: "ignore"
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  assert.ok(await waitUntil(() => jobsForKey(ctx, "impl")[0]?.threadId, 15000), "task never got going");
  const jobId = jobsForKey(ctx, "impl")[0].id;

  const hook = run("node", [path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs"), "SessionEnd"], {
    cwd: ctx.repo,
    env: ctx.env(),
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-a", cwd: ctx.repo })
  });
  assert.equal(hook.status, 0, hook.stderr);
  await exited;
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.deepEqual(listJobs(ctx.repo).filter((job) => job.sessionId === "sess-a"), []);
  assert.equal(fs.existsSync(resolveJobFile(ctx.repo, jobId)), false);
});

test("terminateProcessTree signals the process itself when it leads no process group", () => {
  const calls = [];
  const outcome = terminateProcessTree(4242, {
    platform: "darwin",
    killImpl(pid, signal) {
      calls.push([pid, signal]);
      if (pid < 0) {
        const error = new Error("no such process group");
        error.code = "ESRCH";
        throw error;
      }
    }
  });

  assert.deepEqual(calls, [[-4242, "SIGTERM"], [4242, "SIGTERM"]]);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "process");
});

test("SessionEnd teardown does not signal a reused broker pid", TOKENS, () => {
  const killed = [];
  teardownBrokerSession({ pid: process.pid, pidStartToken: "not-the-start-of-this-process", killProcess: (pid) => killed.push(pid) });
  assert.deepEqual(killed, []);
  teardownBrokerSession({ pid: process.pid, pidStartToken: readProcessStartToken(process.pid), killProcess: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [process.pid]);
});

test("a dead job whose job file already says completed is reconciled as completed", () => {
  const ctx = setupRepo();
  upsertJob(ctx.repo, { id: "task-done", kind: "task", jobClass: "task", status: "running", sessionId: "sess-a", linkKey: "impl", pid: deadPid() });
  writeJobFile(ctx.repo, "task-done", { id: "task-done", status: "completed", phase: "done", threadId: "thr_9", completedAt: "2026-11-21T00:00:00.000Z", result: { status: 0 } });

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: ctx.repo, env: ctx.env() });

  assert.equal(status.status, 0, status.stderr);
  const job = listJobs(ctx.repo).find((entry) => entry.id === "task-done");
  assert.equal(job.status, "completed");
  assert.equal(job.threadId, "thr_9");
  assert.equal(readJobFile(resolveJobFile(ctx.repo, "task-done")).status, "completed");
});

test("a broker shutdown request returns and lets go of a peer that answers and stays open", async () => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, "half-open.sock");
  const held = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    held.push(socket);
    socket.on("data", () => socket.write(`${JSON.stringify({ id: 1, result: {} })}\n`));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const lifecycle = JSON.stringify(path.join(ROOT, "plugins", "codex", "scripts", "lib", "broker-lifecycle.mjs"));
    const started = Date.now();
    const child = spawn("node", ["--input-type=module", "-e", `
      const { sendBrokerShutdown } = await import(${lifecycle});
      await sendBrokerShutdown(process.argv[1], { timeoutMs: 300 });
    `, `unix:${socketPath}`], { stdio: "ignore" });
    const exited = await Promise.race([
      new Promise((resolve) => child.on("exit", () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 3000))
    ]);
    child.kill("SIGKILL");
    assert.ok(exited, `the shutdown client was still running after ${Date.now() - started} ms`);
  } finally {
    for (const socket of held) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a refused idle interrupt does not release the turn: the broker replaces the app-server once its client left", async () => {
  const ctx = setupRepo("turn-never-completes-interrupt-fails");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 30000 });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /No activity from Codex/);
  // The companion left with its turn still running: the broker must treat it as
  // an orphan (interrupt again, refused, then replace the app-server) instead of
  // handing the live turn's events to the next client.
  assert.ok(await waitUntil(() => ctx.fakeState().appServerStarts >= 2, 8000), "the broker kept the app-server with the live orphaned turn");
  // The replacement belongs to the broker (not a direct fallback), and the broker serves again.
  const endpoint = await startBroker(ctx);
  const client = brokerSocket(endpoint);
  await client.connected;
  const answer = await client.reply(client.send("thread/list", {}));
  client.socket.destroy();
  assert.equal(answer.error, undefined, JSON.stringify(answer.error));
  assert.equal(ctx.fakeState().appServerStarts, 2);
});

test("a process that exited but was not reaped yet counts as gone", { skip: process.platform === "win32" ? "no zombies on Windows" : false }, async () => {
  // sh starts a short child, then becomes a sleep that never reaps it.
  const holder = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 5"], { stdio: ["ignore", "pipe", "ignore"] });
  const zombiePid = Number(await new Promise((resolve) => holder.stdout.once("data", (chunk) => resolve(String(chunk).trim()))));
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(isAlive(zombiePid), true, "test setup: the zombie should still answer kill(pid, 0)");
    assert.equal(isRecordedProcessGone(zombiePid, null), true);
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a recorded pid whose identity cannot be checked now is not signalled", () => {
  assert.equal(shouldSignalRecordedProcess(process.pid, "recorded-token", { readStartToken: () => null }), false);
  assert.equal(shouldSignalRecordedProcess(process.pid, "recorded-token", { readStartToken: () => "recorded-token" }), true);
  assert.equal(shouldSignalRecordedProcess(process.pid, "recorded-token", { readStartToken: () => "other" }), false);
  // No token was ever recorded (Windows, older records): the pid alone decides, as before.
  assert.equal(shouldSignalRecordedProcess(process.pid, null, { readStartToken: () => null }), true);
  assert.equal(shouldSignalRecordedProcess(deadPid(), null), false);
});

test("closing a broker client whose connection already failed still lets go of the socket", async () => {
  const dir = makeTempDir();
  const socketPath = path.join(dir, "bad-broker.sock");
  const held = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    held.push(socket);
    socket.on("data", (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          socket.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
          // Then garbage: the client gives up on the connection.
          setTimeout(() => socket.write("not json\n"), 50);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const started = Date.now();
    const child = spawn("node", ["--input-type=module", "-e", `
      const { CodexAppServerClient } = await import(${APP_SERVER_MODULE});
      const client = await CodexAppServerClient.connect(process.cwd(), { brokerEndpoint: process.argv[1], closeTimeoutMs: 300 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await client.close();
    `, `unix:${socketPath}`], { stdio: "ignore" });
    const exited = await Promise.race([
      new Promise((resolve) => child.on("exit", () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 4000))
    ]);
    child.kill("SIGKILL");
    assert.ok(exited, `the client was still running after ${Date.now() - started} ms`);
  } finally {
    for (const socket of held) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a progress event does not recreate a job record that was removed", () => {
  const ctx = setupRepo();
  const update = createJobProgressUpdater(ctx.repo, "task-removed");

  update({ message: "Thread ready.", phase: "starting", threadId: "thr_1" });

  assert.deepEqual(listJobs(ctx.repo), []);
});

test("cancel leaves a job alone whose job file already holds its outcome", TOKENS, async (t) => {
  const ctx = setupRepo();
  const sleeper = spawnSleeper();
  t.after(() => sleeper.kill("SIGKILL"));
  upsertJob(ctx.repo, { id: "task-finished", kind: "task", jobClass: "task", status: "running", sessionId: "sess-a", pid: sleeper.pid, pidStartToken: readProcessStartToken(sleeper.pid) });
  writeJobFile(ctx.repo, "task-finished", { id: "task-finished", status: "completed", phase: "done", threadId: "thr_7", result: { status: 0 } });

  const result = run("node", [SCRIPT, "cancel", "task-finished", "--json"], { cwd: ctx.repo, env: ctx.env() });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJobFile(resolveJobFile(ctx.repo, "task-finished")).status, "completed");
  assert.equal(listJobs(ctx.repo).find((job) => job.id === "task-finished").status, "completed");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(isAlive(sleeper.pid), true, "cancel signalled the process of a finished job");
});

test("a queued background job records its worker's start token right away", TOKENS, async () => {
  const ctx = setupRepo("turn-never-completes");

  const queued = task(ctx, ["--background", "--link-key", "impl", "--json", "background round"], {
    env: ctx.env("sess-a", { CODEX_COMPANION_TURN_IDLE_TIMEOUT_MS: "60000" })
  });

  assert.equal(queued.status, 0, queued.stderr);
  const { jobId } = JSON.parse(queued.stdout);
  const record = readJobFile(resolveJobFile(ctx.repo, jobId));
  try {
    assert.ok(record.pidStartToken, `no start token on ${JSON.stringify({ status: record.status, pid: record.pid })}`);
  } finally {
    // Cancel only once the worker runs its turn, so its broker is recorded and torn down.
    await waitUntil(() => listJobs(ctx.repo).find((job) => job.id === jobId)?.threadId, 15000);
    run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: ctx.repo, env: ctx.env() });
  }
});

test("a replacement app-server that breaks during initialize is not reported as a restart", () => {
  const ctx = setupRepo("resume-hangs-garbage-replacement");
  linkThread(ctx, "impl");

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"], { timeoutMs: 30000 });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not answer thread\/resume/);
  assert.doesNotMatch(result.stderr, /client is closed/);
  // No retry on a replacement that never worked.
  assert.equal(ctx.fakeState().resumeRequests, 1);
});

test("a thread the turn never spawned does not keep a quiet turn alive", () => {
  const ctx = setupRepo("turn-quiet-with-unrelated-thread");

  const result = task(ctx, ["--link-key", "impl", "--json", "first round"], { timeoutMs: 20000 });

  assert.notEqual(result.error?.code, "ETIMEDOUT", "the idle limit never fired");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No activity from Codex/);
});

test("a background worker does not run a job that is no longer queued", () => {
  const ctx = setupRepo();
  const request = { cwd: ctx.repo, prompt: "never run", write: false, resumeLast: false, linkKey: "impl", jobId: "task-cancelled" };
  upsertJob(ctx.repo, { id: "task-cancelled", kind: "task", jobClass: "task", status: "cancelled", sessionId: "sess-a", linkKey: "impl" });
  writeJobFile(ctx.repo, "task-cancelled", { id: "task-cancelled", kind: "task", jobClass: "task", status: "cancelled", phase: "cancelled", sessionId: "sess-a", linkKey: "impl", request });

  const result = run("node", [SCRIPT, "task-worker", "--cwd", ctx.repo, "--job-id", "task-cancelled"], { cwd: ctx.repo, env: ctx.env() });

  assert.equal(result.status, 0, result.stderr);
  // No app-server was even started for it.
  assert.equal(fs.existsSync(path.join(ctx.binDir, "fake-codex-state.json")), false);
  assert.equal(readJobFile(resolveJobFile(ctx.repo, "task-cancelled")).status, "cancelled");
  assert.equal(listJobs(ctx.repo).find((job) => job.id === "task-cancelled").status, "cancelled");
});

test("a replacement app-server that ends its output right after initialize is not reported as a restart", () => {
  const ctx = setupRepo("resume-hangs-eof-replacement");
  linkThread(ctx, "impl");

  const result = task(ctx, ["--link-key", "impl", "--resume-last", "--json", "second round"], { timeoutMs: 30000 });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not answer thread\/resume/);
  assert.doesNotMatch(result.stderr, /closed its output stream/);
  // No retry on a replacement that never worked.
  assert.equal(ctx.fakeState().resumeRequests, 1);
});

test("a job file is replaced atomically, so a concurrent reader never sees a partial record", async () => {
  const ctx = setupRepo();
  const jobFile = resolveJobFile(ctx.repo, "task-big");
  const big = { id: "task-big", status: "queued", request: { prompt: "x".repeat(400 * 1024) } };
  writeJobFile(ctx.repo, "task-big", big);
  const reader = spawn("node", ["-e", `
    const fs = require("node:fs");
    const deadline = Date.now() + 3000;
    let torn = 0;
    while (Date.now() < deadline) {
      try { JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { torn += 1; }
    }
    process.stdout.write(String(torn));
  `, jobFile], { stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  reader.stdout.on("data", (chunk) => {
    output += chunk;
  });
  const done = new Promise((resolve) => reader.on("exit", resolve));
  const deadline = Date.now() + 2500;
  let writes = 0;
  while (Date.now() < deadline) {
    writeJobFile(ctx.repo, "task-big", { ...big, pidStartToken: `token-${writes}` });
    writes += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  await done;
  assert.equal(Number(output), 0, `the reader saw ${output} partial records during ${writes} writes`);
});
