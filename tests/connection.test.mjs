import assert from "node:assert/strict";
import { test } from "node:test";
import { connectToBili } from "../extension/bilibili.mjs";

const home = "https://www.bilibili.com/";
const space = "https://space.bilibili.com/70001";
const loggedIn = { code: 0, data: { isLogin: true, mid: 70001, name: "测试账号" } };

function tab(id, url, state = {}) {
  return { id, url, windowId: 10, status: "complete", ...state };
}

async function withTabs(tabs, check, { inject = () => loggedIn, granted = true } = {}) {
  const attempts = [];
  const previous = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      getCurrent: async () => ({ windowId: 10 }),
      query: async () => tabs,
      get: async id => {
        const result = tabs.find(item => item.id === id);
        if (!result) throw new Error("No tab with id");
        return result;
      }
    },
    permissions: { contains: async () => granted },
    scripting: {
      executeScript: async ({ target }) => {
        attempts.push(target.tabId);
        return [{ result: inject(target.tabId) }];
      }
    }
  };
  try {
    await check(attempts);
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
}

test("uses a loaded Bilibili tab even when the current window contains a discarded space page", async () => {
  await withTabs([
    tab(1, space, { discarded: true }),
    tab(2, space, { frozen: true }),
    tab(3, undefined, { active: true }),
    tab(4, home, { windowId: 20 }),
    tab(5, home, { pendingUrl: "https://example.com/" })
  ], async attempts => {
    const { api, currentAccount } = await connectToBili();
    assert.equal(api.tabId, 4);
    assert.deepEqual(currentAccount, { uid: "70001", name: "测试账号" });
    assert.deepEqual(attempts, [4]);
  });
});

test("tries another open tab if the preferred page becomes inaccessible", async () => {
  await withTabs([
    tab(1, space, { active: true }),
    tab(2, home)
  ], async attempts => {
    assert.equal((await connectToBili()).api.tabId, 2);
    assert.deepEqual(attempts, [1, 2]);
  }, { inject: id => {
    if (id === 1) throw new Error("Frame with ID 0 was removed.");
    return loggedIn;
  } });
});

test("reports sleeping tabs and missing permissions without attempting to inject a script", async () => {
  await withTabs([tab(1, space, { discarded: true })], async attempts => {
    await assert.rejects(connectToBili(), { kind: "sleeping" });
    assert.deepEqual(attempts, []);
  });
  await withTabs([], async attempts => {
    await assert.rejects(connectToBili(), { kind: "permission" });
    assert.deepEqual(attempts, []);
  }, { granted: false });
});

test("keeps login and security errors from an otherwise reachable Bilibili page", async () => {
  for (const [reply, kind] of [[{ code: -101 }, "account"], [{ code: -352 }, "limit"]]) {
    await withTabs([tab(1, space, { active: true }), tab(2, home)], async attempts => {
      await assert.rejects(connectToBili(), { kind });
      assert.deepEqual(attempts, [1]);
    }, { inject: () => reply });
  }
});
