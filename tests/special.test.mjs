import assert from "node:assert/strict";
import { test } from "node:test";
import { BiliError, requestInPage } from "../extension/bilibili.mjs";
import { scanSpecialFollowings, specialCandidate, removeSpecialSelected, readSnapshot, resetSnapshot } from "../extension/scan.mjs";

const snapshot = () => ({ scan: { id: "special-test", owner: "999", mode: "special",
  page: 1, phase: "list", listComplete: false }, rows: new Map() });
const opts = extras => ({ save: async () => {}, onProgress: () => {}, ...extras });
const fixture = async () => {
  const state = snapshot();
  const entries = ["1", "2", "3"].map((mid, i) => ({ mid, name: "用户"+mid, attribute: i === 1 ? 6 : 2 }));
  await scanSpecialFollowings({ specialIds: async () => entries.map(e => e.mid),
    specialPage: async () => entries }, state, opts());
  return state;
};
test("scans all special UIDs across pages (including mutuals); no activity lookups", async () => {
  const state = snapshot();
  const entries = Array.from({ length: 123 }, (_, i) => ({ mid: String(i+1), name: "用户" + i, attribute: i%2 ? 6 : 2 }));
  let reads = 0, idsReads = 0;
  await scanSpecialFollowings({ specialIds: async () => { idsReads++; return entries.map(x => x.mid); },
    specialPage: async p => { reads++; return entries.slice((p-1)*50,p*50); } }, state, opts());
  assert.equal(reads, 3);
  assert.equal(idsReads, 2);
  assert.equal(state.scan.listComplete, true);
  assert.equal(state.rows.size, 123);
  assert.equal([...state.rows.values()].filter(r => r.attribute === 6).length, 61);
  assert.ok([...state.rows.values()].every(r => specialCandidate(r,state.scan)));
});
test("partial, stale, and changed special membership is not batch eligible", async () => {
  const interrupted = snapshot();
  let reads = 0;
  const api = { specialIds: async () => ["1","2"], specialPage: async () => reads++ ? [] : [{mid:"1"}] };
  await assert.rejects(scanSpecialFollowings(api,interrupted,opts()), /分页不完整/);
  assert.equal(specialCandidate(interrupted.rows.get("1"),interrupted.scan), false);
  await assert.rejects(removeSpecialSelected({},interrupted,opts({ids:["1"]})), /扫描已变化/);
  const changed = snapshot();
  let i = 0;
  await assert.rejects(scanSpecialFollowings({specialIds: async () => i++ ? ["2"] : ["1"],
    specialPage: async () => [{mid:"1"}]},changed,opts()), /名单在扫描中发生变化/);
  assert.equal(changed.scan.listComplete, false);
  const complete = await fixture();
  assert.equal(specialCandidate(complete.rows.get("1"), {...complete.scan, id:"old"}),false);
  assert.equal(specialCandidate(complete.rows.get("1"), {...complete.scan, mode:"inactive"}),false);
});
function replies({ before = ["-10","17","42"], relation = 6, after = ["17","42"], afterAttribute = relation } = {}) {
  let mutated = false;
  const writes = [];
  return {
    writes,
    relationDetails: async () => {
      const groups = mutated ? after : before;
      return { attribute: mutated ? afterAttribute : relation, special: Number(groups.includes("-10")), tag: groups };
    },
    userTags: async () => mutated ? after : before,
    removeSpecial: async (mid,tags) => { writes.push({mid,tags}); mutated = true; }
  };
}
test("drops only -10 and preserves mutual status plus every custom group", async () => {
  const state = await fixture(), api = replies();
  await removeSpecialSelected(api,state,opts({ids:["2"]}));
  assert.deepEqual(api.writes,[{mid:"2",tags:["17","42"]}]);
  assert.equal(state.rows.get("2").special,false);
  assert.equal(state.rows.get("2").attribute,6);
  assert.equal(state.rows.get("1").special,true);
  assert.equal(state.scan.batch.removed,1);
});
test("only uses default group when no special-excluded groups remain", async () => {
  const state = await fixture(), api = replies({before:["-10"],after:[],relation:2});
  await removeSpecialSelected(api,state,opts({ids:["1"]}));
  assert.deepEqual(api.writes,[{mid:"1",tags:["0"]}]);
  assert.equal(state.scan.batch.removed,1);
});
test("refuses inconsistent/unknown relation groups and skips already ordinary", async () => {
  for (const api of [
    {...replies(), userTags:async()=>["-10","17"]},
    {...replies(),relationDetails:async()=>({attribute:2,tag:["-10"]})},
    {...replies(),relationDetails:async()=>({attribute:2,special:1,tag:["-10","-20"]}),userTags:async()=>["-10","-20"]}
  ]) {
    const state=await fixture();
    await removeSpecialSelected(api,state,opts({ids:["1"]}));
    assert.equal(api.writes.length,0);
    assert.equal(state.scan.batch.skipped,1);
    assert.equal(state.rows.get("1").special,true);
  }
  const state=await fixture(), api=replies({before:["17"],after:["17"],relation:2});
  await removeSpecialSelected(api,state,opts({ids:["1"]}));
  assert.equal(api.writes.length,0);
  assert.equal(state.rows.get("1").special,false);
});
test("uncertain write result or changed relationship stops the entire batch without retry", async () => {
  for (const api of [
    replies({after:["17"]}), replies({afterAttribute:2}),
    {...replies(),removeSpecial:async()=>{throw new BiliError("请求不确定","network");}}
  ]) {
    const state=await fixture();
    await assert.rejects(removeSpecialSelected(api,state,opts({ids:["1","2"]})));
    assert.equal(state.scan.batch.removed,0);
    assert.equal(state.rows.get("1").specialStatus,"pending");
    assert.equal(state.rows.get("2").specialStatus,undefined);
    assert.ok(state.scan.batch.pending);
    assert.ok(api.writes.length<=1);
    assert.equal(specialCandidate(state.rows.get("1"),state.scan),false);
    assert.equal(specialCandidate(state.rows.get("2"),state.scan),true);
    let calls = 0;
    await assert.rejects(removeSpecialSelected({removeSpecial:async()=>{calls++;}},state,opts({ids:["1"]})),/含待确认账号/);
    assert.equal(calls,0);
    const rescanned = await fixture();
    assert.equal(specialCandidate(rescanned.rows.get("1"),rescanned.scan),true);
  }
});
test("stops before a new write if canceled and applies a cooldown on rate limit", async () => {
  const state=await fixture(), controller=new AbortController(), api=replies();
  api.userTags=async()=>{controller.abort();return ["-10","17","42"];};
  await assert.rejects(removeSpecialSelected(api,state,opts({ids:["1","2"],signal:controller.signal})),{name:"AbortError"});
  assert.equal(api.writes.length,0);
  const throttled=await fixture();
  await assert.rejects(removeSpecialSelected({...replies(),removeSpecial:async()=>{throw new BiliError("限流","throttled",200000);}},
    throttled,opts({ids:["1"],now:()=>1000})),{kind:"throttled"});
  assert.equal(throttled.scan.cooldownUntil,200000);
});
test("new isolated snapshot preserves prior legacy scan and independent cooldown", async () => {
  const previous=globalThis.chrome;
  const storage={"scan-v1":{id:"legacy",owner:"999",phase:"done",cooldownUntil:500},
    "follow-v1-1":{scanId:"legacy",mid:"1"}};
  globalThis.chrome={storage:{local:{get:async()=>structuredClone(storage),set:async update=>Object.assign(storage,structuredClone(update)),
    remove:async keys=>keys.forEach(key=>delete storage[key])}}};
  try {
    const created=await resetSnapshot({uid:"999"},"special");
    assert.equal(created.scan.mode,"special");
    const loaded=await readSnapshot("special");
    assert.equal(loaded.sharedCooldownUntil,500);
    assert.equal((await readSnapshot()).scan.id,"legacy");
    assert.equal((await readSnapshot()).rows.size,1);
  } finally { if (previous===undefined) delete globalThis.chrome; else globalThis.chrome=previous; }
});
test("in-page transport uses the exact membership and single-member tag endpoints; no real fetch", async () => {
  const prev={location:globalThis.location,document:globalThis.document,fetch:globalThis.fetch};
  const calls=[];
  globalThis.location={origin:"https://www.bilibili.com"};
  globalThis.document={cookie:"DedeUserID=999; bili_jct="+"a".repeat(32)};
  globalThis.fetch=async(url,options)=>{
    calls.push({path:url.pathname,query:Object.fromEntries(url.searchParams), method:options.method,body:options.body && Object.fromEntries(options.body)});
    const data=url.pathname.endsWith("/special")?[1,2]:url.pathname.endsWith("/tag")?[{mid:1,uname:"UP",attribute:6}]:
      url.pathname.endsWith("/user")?{"-10":"特别关注","17":"自定义"}:{attribute:6,special:1,tag:[-10,17]};
    return {ok:true,status:200,headers:new Headers(),json:async()=>({code:0,data})};
  };
  try {
    assert.deepEqual((await requestInPage("specialIds",{owner:"999"})).data,[1,2]);
    assert.deepEqual((await requestInPage("specialPage",{owner:"999",page:2})).data,[{mid:1,name:"UP",attribute:6}]);
    assert.deepEqual((await requestInPage("userTags",{owner:"999",mid:"1"})).data.sort(),["-10","17"]);
    assert.deepEqual((await requestInPage("relation",{owner:"999",mid:"1"})).data,{attribute:6,special:1,tag:[-10,17]});
    await requestInPage("removeSpecial",{owner:"999",mid:"1",tags:["17"]});
    assert.deepEqual(calls[4],{path:"/x/relation/tags/addUsers",query:{},method:"POST",body:{fids:"1",tagids:"17",csrf:"a".repeat(32)}});
    assert.equal(calls[1].query.tagid,"-10");
    const count=calls.length;
    for (const payload of [{owner:"888",mid:"1",tags:["17"]},{owner:"999",mid:"1,2",tags:["17"]},
      {owner:"999",mid:"1",tags:["-10"]},{owner:"999",mid:"1",tags:["0","17"]}]) {
      assert.ok((await requestInPage("removeSpecial",payload)).problem);
    }
    assert.equal(calls.length,count);
  } finally { for(const [key,val] of Object.entries(prev)) { if(val===undefined) delete globalThis[key]; else globalThis[key]=val; } }
});

test("stop during the submitted request still verifies its result but sends no later writes", async () => {
  const state = await fixture(), controller = new AbortController(), api = replies();
  const remove = api.removeSpecial;
  api.removeSpecial = async (...args) => { await remove(...args); controller.abort(); };
  await assert.rejects(removeSpecialSelected(api,state,opts({ids:["1","2"],signal:controller.signal})),{name:"AbortError"});
  assert.equal(api.writes.length,1);
  assert.equal(state.scan.batch.removed,1);
  assert.equal(state.scan.batch.pending,null);
  assert.equal(state.rows.get("1").special,false);
  assert.equal(state.rows.get("2").special,true);
});
test("resumes special pagination from saved checkpoint rather than rescan the completed page", async () => {
  const state = snapshot(), calls = [];
  const api = { specialIds: async () => ["1","2"], specialPage: async page => {
    calls.push(page);
    if (page===2 && calls.length===2) throw new BiliError("暂停","limit");
    return [{mid:String(page)}];
  }};
  await assert.rejects(scanSpecialFollowings(api,state,opts()),{kind:"limit"});
  assert.equal(state.scan.page,2);
  assert.equal(state.scan.listComplete,false);
  await scanSpecialFollowings(api,state,opts());
  assert.deepEqual(calls,[1,2,2]);
  assert.equal(state.scan.listComplete,true);
});
