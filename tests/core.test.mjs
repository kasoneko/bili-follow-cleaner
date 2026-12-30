import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BiliError, normalizeId } from "../extension/bilibili.mjs";
import { signQuery } from "../extension/wbi.mjs";
import {
  DAY, batchCandidate, checkActivity, daysSince, matchesFilter, reviewReason, scanFollowings, unfollowSelected
} from "../extension/scan.mjs";

const now = Date.now();
const stamp = days => Math.floor((now - days * DAY) / 1000);
const activity = days => ({ kind: "known", lastAt: now - days * DAY, checkedAt: now });
const timeline = (...items) => ({ items, more: false, offset: "" });
const dynamic = (mid, days, rest = {}) => ({
  mid, published: stamp(days), type: "DYNAMIC_TYPE_WORD", visible: true, ...rest
});
const videos = (...days) => ({ total: days.length, archives: days.map(day => ({ published: stamp(day) })) });
const options = (overrides = {}) => ({ save: async () => {}, onProgress: () => {}, ...overrides });
const newSnapshot = () => ({
  scan: { id: "test", phase: "list", owner: "100", page: 1 },
  rows: new Map()
});
const row = (mid, days, attribute = 2) => ({ mid, name: "UP " + mid, activity: activity(days), attribute });

test("signs short and multi-block WBI inputs like Node's MD5", () => {
  const images = {
    img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
    sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"
  };
  const keyOrder = [
    46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13
  ];
  const input = /([a-f0-9]{32})\.png/.exec(images.img_url)[1] + /([a-f0-9]{32})\.png/.exec(images.sub_url)[1];
  const mix = keyOrder.reduce((result, i) => result + input[i], "");
  for (const params of [{}, { offset: "", host_mid: "123", needle: "中文& a?'!()".repeat(10) }]) {
    const signed = signQuery(params, images, 1796000000);
    const ordered = Object.keys({ ...params, wts: signed.wts }).sort().map(k => {
      const val = k === "wts" ? signed.wts : params[k];
      return k + "=" + encodeURIComponent(String(val).replace(/[!'()*]/g, ""));
    }).join("&");
    assert.equal(signed.w_rid, createHash("md5").update(ordered + mix).digest("hex"));
  }
});

test("validates IDs and filters on full days and mutual status", () => {
  assert.equal(normalizeId("3546928022034321"), "3546928022034321");
  assert.equal(normalizeId(3546928022034321), "3546928022034321");
  assert.equal(normalizeId(12000000000000000), null);
  assert.equal(normalizeId("https://example.test"), null);
  for (const days of [7, 30, 365]) {
    assert.ok(matchesFilter(row("1", days), days, true));
    assert.ok(!matchesFilter(row("1", days - 1), days, true));
    assert.ok(!matchesFilter(row("1", days, 6), days, true));
    assert.ok(matchesFilter(row("1", days, 6), days, false));
  }
  assert.equal(daysSince(activity(420)), 420);
  assert.equal(reviewReason(row("1", 420, null), 365, true), "互关状态待核对");
});

test("takes the newest dated content, skips reminders and reads past a pinned-only page", async () => {
  const api = {
    dynamics: async (mid, offset) => offset
      ? timeline(dynamic(mid, 43, { type: "DYNAMIC_TYPE_FORWARD" }))
      : { ...timeline(dynamic(mid, 200, { pinned: true }), dynamic(mid, 0, { type: "DYNAMIC_TYPE_LIVE_RCMD" })),
          more: true, offset: "continue" },
    videos: async () => videos(33, 85)
  };
  const result = await checkActivity(api, "22");
  assert.equal(result.kind, "known");
  assert.equal(result.source, "视频投稿");
  assert.equal(result.lastAt, stamp(33) * 1000);
  assert.equal((await checkActivity({ ...api, videos: async () => videos(0) }, "22")).kind, "recent");
});

test("keeps hidden, missing and invalid content times out of the removal list", async () => {
  const api = { dynamics: async () => timeline(), videos: async () => videos() };
  assert.equal((await checkActivity(api, "22")).kind, "unknown");
  assert.equal((await checkActivity({ ...api, dynamics: async () => timeline(
    dynamic("22", 1, { visible: false }), dynamic("22", 100)
  ) }, "22")).kind, "unknown");
  assert.equal((await checkActivity({ ...api, videos: async () => ({ total: 1, archives: [] }) }, "22")).kind, "unknown");
  const gated = { ...api, dynamics: async () => { throw new BiliError("limited", "limit"); } };
  await assert.rejects(() => checkActivity(gated, "22"), { message: "limited" });
});

test("scans 5,000 followers from 100 pages and does not re-fetch already checked accounts", async () => {
  const state = newSnapshot();
  let followCalls = 0, activityCalls = 0;
  let pause = true;
  const api = {
    follows: async p => {
      followCalls++;
      return { total: 5000, list: Array.from({ length: 50 }, (_, index) => ({
        mid: String(1000 + (p - 1) * 50 + index), name: "UP", attribute: 2
      })) };
    },
    dynamics: async mid => {
      if (pause && activityCalls === 7) throw new BiliError("limited", "limit");
      activityCalls++;
      return timeline(dynamic(mid, 1));
    },
    videos: async () => { throw new Error("Recent dynamics should short circuit video lookup"); }
  };
  await assert.rejects(() => scanFollowings(api, state, options()), { message: "limited" });
  assert.equal(state.scan.phase, "activity");
  assert.equal(state.rows.size, 5000);
  pause = false;
  await scanFollowings(api, state, options());
  assert.equal(state.scan.phase, "done");
  assert.equal(state.scan.listComplete, true);
  assert.equal(followCalls, 100);
  assert.equal(activityCalls, 5000);
});

test("reports an incomplete list on an empty or repeated page", async () => {
  const state = newSnapshot();
  const api = {
    follows: async () => ({ total: 5000, list: [{ mid: "1", name: "已读取", attribute: 6 }] }),
    dynamics: async mid => timeline(dynamic(mid, 365)),
    videos: async () => videos()
  };
  await scanFollowings(api, state, options());
  assert.equal(state.scan.listComplete, false);
  assert.equal(state.scan.total, 5000);
  assert.equal(state.rows.size, 1);
  assert.equal(state.rows.get("1").activity.kind, "known");
});

test("only takes action on selected UIDs that still match, even if a relation changed", async () => {
  const state = newSnapshot();
  state.rows = new Map([["1", row("1", 70)], ["2", row("2", 70)], ["3", row("3", 75)], ["4", row("4", 60)]]);
  state.rows.get("3").activity.checkedAt -= 2 * 60 * 60_000;
  const sent = [];
  const api = {
    relation: async mid => mid === "2" ? 6 : 2,
    dynamics: async mid => timeline(dynamic(mid, 0)),
    unfollow: async mid => sent.push(mid)
  };
  await unfollowSelected(api, state, options({ ids: ["1", "2", "3"], days: 30, onlyOneWay: true }));
  assert.deepEqual(sent, ["1"]);
  assert.equal(state.scan.batch.removed, 1);
  assert.equal(state.scan.batch.skipped, 2);
  assert.equal(state.rows.get("2").attribute, 6);
  await unfollowSelected(api, state, options({ ids: ["2"], days: 30, onlyOneWay: false }));
  assert.deepEqual(sent, ["1", "2"]);
});

test("keeps uncertain writes for verification and never resends when the account is already unfollowed", async () => {
  const state = newSnapshot();
  state.rows.set("1", row("1", 200));
  state.rows.set("2", row("2", 300));
  let sends = 0;
  const comparison = options({ ids: ["1", "2"], days: 30, onlyOneWay: true });
  const api = {
    relation: async () => 2,
    unfollow: async () => { sends++; throw new BiliError("timeout", "network"); }
  };
  await assert.rejects(() => unfollowSelected(api, state, comparison), { message: "timeout" });
  assert.equal(state.rows.get("1").removal, "pending");
  assert.equal(state.scan.batch.pending, "UP 1");
  assert.equal(state.rows.get("2").removal, undefined);
  assert.equal(sends, 1);
  await unfollowSelected({ ...api, relation: async () => 0 }, state, { ...comparison, ids: ["1"] });
  assert.equal(sends, 1);
  assert.equal(state.rows.get("1").removal, "gone");
});

test("does not send a write when stopped during relationship lookup", async () => {
  const state = newSnapshot();
  state.rows.set("1", row("1", 200));
  const stop = new AbortController();
  const api = {
    relation: async () => { stop.abort(); return 2; },
    unfollow: async () => { throw new Error("should not reach the server"); }
  };
  const args = options({ ids: ["1"], days: 30, onlyOneWay: true, signal: stop.signal });
  await assert.rejects(() => unfollowSelected(api, state, args), { name: "AbortError" });
  assert.equal(state.rows.get("1").removal, undefined);
});

const uncertain = (mid, attribute = 2, checkedAt = now) => ({
  mid, name: "UP " + mid, attribute,
  activity: { kind: "unknown", checkedAt, reason: "Unknown activity" }
});

test("review removal accepts explicitly selected unknown dates but still verifies relationship", async () => {
  const state = newSnapshot();
  const entries = [uncertain("1"), uncertain("2", null), uncertain("3"),
    uncertain("4"), uncertain("5"), row("6", 90, null), row("7", 90)];
  for (const entry of entries) state.rows.set(entry.mid, entry);
  assert.ok(batchCandidate(entries[0], 30, true, "review"));
  assert.ok(!batchCandidate(entries[0], 30, true, "matched"));
  assert.ok(!batchCandidate(entries[6], 30, true, "review"));
  const sent = [];
  const api = {
    relation: async mid => ({ "1": 2, "2": 2, "3": 6, "4": null, "5": 0, "6": 2 }[mid]),
    unfollow: async mid => sent.push(mid)
  };
  await unfollowSelected(api, state, options({ ids: ["1", "2", "3", "4", "5", "6"], days: 30, onlyOneWay: true, view: "review" }));
  assert.deepEqual(sent, ["1", "2", "6"]);
  assert.equal(state.scan.batch.removed, 3);
  assert.equal(state.scan.batch.skipped, 3);
  assert.equal(state.rows.get("5").removal, "gone");
  assert.equal(state.rows.get("7").removal, undefined);
  assert.ok(!batchCandidate(state.rows.get("1"), 30, true, "review"));
  await unfollowSelected(api, state, options({ ids: ["3"], days: 30, onlyOneWay: false, view: "review" }));
  assert.deepEqual(sent, ["1", "2", "6", "3"]);
});

test("review removal rechecks stale dates and only permits continued uncertainty or completed inactivity", async () => {
  const state = newSnapshot();
  for (const id of ["1", "2", "3", "4"]) state.rows.set(id, uncertain(id, 2, now - 7200000));
  const sent = [];
  const api = {
    relation: async () => 2,
    dynamics: async mid => mid === "1" ? timeline() : timeline(dynamic(mid, mid === "2" ? 0 : mid === "3" ? 10 : 100)),
    videos: async () => videos(),
    unfollow: async mid => sent.push(mid)
  };
  await unfollowSelected(api, state, options({ ids: ["1", "2", "3", "4"], days: 30, onlyOneWay: true, view: "review" }));
  assert.deepEqual(sent, ["1", "4"]);
  assert.equal(state.scan.batch.skipped, 2);
  assert.equal(state.rows.get("2").activity.kind, "recent");
  assert.equal(state.rows.get("3").activity.kind, "known");
});

test("review removal rejects mixed categories and duplicate selections before any writes", async () => {
  const state = newSnapshot();
  state.rows.set("1", uncertain("1"));
  state.rows.set("2", row("2", 90));
  const api = { relation: async () => { throw new Error("must not query"); } };
  for (const ids of [["1", "2"], ["1", "1"]]) {
    await assert.rejects(() => unfollowSelected(api, state, options({ ids, days: 30, onlyOneWay: true, view: "review" })), BiliError);
  }
  assert.equal(state.scan.batch, undefined);
});
