import assert from "node:assert/strict";
import { test } from "node:test";
import { BiliError, responseData } from "../extension/bilibili.mjs";
import { parseRetryAfter, waitUntil } from "../extension/recovery.mjs";
import { scanWithRecovery } from "../extension/scan.mjs";

test("reads Retry-After delay seconds and HTTP dates", () => {
  const now = Date.UTC(2026, 10, 30, 8, 0, 0);
  assert.equal(parseRetryAfter(" 75 ", now), now + 75_000);
  assert.equal(parseRetryAfter(new Date(now + 240_000).toUTCString(), now), now + 240_000);
  assert.equal(parseRetryAfter(new Date(now - 240_000).toUTCString(), now), now);
  for (const invalid of [null, "", "soon", "-15", "1.5", "999999999999999999999999"]) {
    assert.equal(parseRetryAfter(invalid, now), null);
  }
});

test("only explicitly temporary limits are eligible for a retry", () => {
  for (const failure of [
    { status: 429, retryAfter: "120" },
    { status: 200, code: -509 },
    { status: 200, code: 4128002 },
    { status: 503, retryAfter: "100" }
  ]) {
    const before = Date.now();
    assert.throws(() => responseData(failure, "dynamic"), error => {
      assert.equal(error.kind, "throttled");
      if (failure.retryAfter) assert.ok(error.retryAt >= before + Number(failure.retryAfter) * 1000);
      return true;
    });
  }
  for (const failure of [
    { status: 412, retryAfter: "60" },
    { status: 200, code: -352, message: "请求过于频繁" },
    { status: 429, problem: "limit" },
    { status: 200, code: -509, message: "请完成验证码" }
  ]) {
    assert.throws(() => responseData(failure, "dynamic"), { kind: "limit" });
  }
  assert.throws(() => responseData({ status: 200, code: -101 }, "account"), { kind: "account" });
  assert.throws(() => responseData({ problem: "network" }, "dynamic"), { kind: "network" });
});

test("aborting a live countdown cancels its wait", async () => {
  const controller = new AbortController();
  const waiting = waitUntil(Date.now() + 60_000, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

const recent = mid => ({
  more: false,
  items: [{ mid, type: "DYNAMIC_TYPE_WORD", published: Math.floor(Date.now() / 1000), visible: true }]
});
const follow = mid => ({ mid, name: "测试账号 " + mid, attribute: 2 });

function fixture() {
  let clock = 1_000_000;
  const waits = [], saves = [];
  return {
    get now() { return clock; },
    waits, saves,
    state: {
      scan: { id: "demo", owner: "100", phase: "list", page: 1, total: null },
      rows: new Map()
    },
    options: {
      now: () => clock,
      save: async scan => saves.push({ ...scan }),
      wait: async deadline => {
        waits.push(deadline - clock);
        clock = deadline;
      },
      onProgress: () => {}
    }
  };
}

test("resumes the last unfinished creator without rereading completed rows", async () => {
  const context = fixture();
  const { state, options, saves, waits } = context;
  const reads = [];
  let refreshed = 0, slowed = 0;
  const api = {
    follows: async () => ({ total: 2, list: [follow("101"), follow("102")] }),
    dynamics: async mid => {
      reads.push(mid);
      if (mid === "102" && refreshed === 0) throw new BiliError("限流", "throttled", context.now + 95_000);
      return recent(mid);
    },
    identify: async () => { refreshed++; return { uid: "100" }; },
    slowScanReads: () => { slowed++; }
  };
  await scanWithRecovery(api, state, options);
  assert.deepEqual(reads, ["101", "102", "102"]);
  assert.deepEqual(waits, [95_000]);
  assert.ok(saves.some(scan => scan.cooldownUntil === 1_095_000));
  assert.equal(slowed, 1);
  assert.equal(refreshed, 1);
  assert.equal(state.scan.phase, "done");
  assert.equal(state.scan.cooldownUntil, undefined);
});

test("waits progressively and stops after three retries at the same checkpoint", async () => {
  const context = fixture();
  let requests = 0;
  const api = {
    follows: async () => {
      requests++;
      throw new BiliError("限流", "throttled", context.now + 35_000);
    },
    identify: async () => ({ uid: "100" }),
    slowScanReads: () => {}
  };
  await assert.rejects(scanWithRecovery(api, context.state, context.options), { kind: "throttled" });
  assert.equal(requests, 4);
  assert.deepEqual(context.waits, [60_000, 180_000, 600_000]);
  assert.equal(context.state.scan.phase, "list");
  assert.equal(context.state.scan.cooldownUntil, context.now + 35_000);
});

test("a fresh storage checkpoint resets the consecutive retry counter", async () => {
  const context = fixture();
  const seen = new Set();
  const api = {
    follows: async () => ({ total: 4, list: ["101", "102", "103", "104"].map(follow) }),
    dynamics: async mid => {
      if (seen.has(mid)) return recent(mid);
      seen.add(mid);
      throw new BiliError("限流", "throttled");
    },
    identify: async () => ({ uid: "100" }),
    slowScanReads: () => {}
  };
  await scanWithRecovery(api, context.state, context.options);
  assert.deepEqual(context.waits, [60_000, 60_000, 60_000, 60_000]);
  assert.equal(context.state.scan.phase, "done");
});

test("challenge, cancel, or changed login ends the operation without an automatic read", async () => {
  const blocked = fixture();
  await assert.rejects(scanWithRecovery({
    follows: async () => { throw new BiliError("验证", "limit"); }
  }, blocked.state, blocked.options), { kind: "limit" });
  assert.deepEqual(blocked.waits, []);

  const canceled = fixture();
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(scanWithRecovery({
    follows: async () => { calls++; throw new BiliError("限流", "throttled"); }
  }, canceled.state, {
    ...canceled.options, signal: controller.signal,
    wait: async (_deadline, signal) => { controller.abort(); signal.throwIfAborted(); }
  }), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(canceled.state.scan.cooldownUntil, canceled.now + 60_000);

  const changed = fixture();
  changed.state.scan.cooldownUntil = changed.now + 60_000;
  await assert.rejects(scanWithRecovery({
    follows: async () => assert.fail("must verify login before continuing the scan"),
    identify: async () => ({ uid: "101" }),
    slowScanReads: () => {}
  }, changed.state, changed.options), { kind: "account" });
});
