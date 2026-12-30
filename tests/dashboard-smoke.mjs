// Run with node tests/dashboard-smoke.mjs [path-to-Chrome-or-Edge].
// Uses a temporary browser profile and a local mocked Bilibili API. No account requests.
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const chromePath = process.argv[2] || process.env.CHROME_PATH;
if (!chromePath) throw new Error("Provide a Chromium browser executable path.");
const root = new URL("../extension/", import.meta.url);
const html = (await readFile(new URL("dashboard.html", root), "utf8")).replace(
  '<script type="module" src="dashboard.mjs"></script>',
  '<script src="/mock.js"></script><script type="module" src="dashboard.mjs"></script><script type="module" src="/checks.js"></script>'
);
const mock = `
const owner = "70001", now = Date.now();
const scan = { id:"mock",owner,phase:"done",listComplete:true,finishedAt:now,total:23 };
const storage = {"scan-v1":scan};
for(let n=1;n<=23;n++){
  let mid=String(n+100), row={scanId:scan.id,mid,name:"Mock "+n,attribute:2};
  row.activity=n===23 ? {kind:"known",checkedAt:now,lastAt:now-90*86400000}
                     : {kind:"unknown",checkedAt:now,reason:"unknown"};
  storage["follow-v1-"+mid]=row;
}
window.sent=[];
window.specialSent=[];
window.specialFail=true;
const specialRecords = new Map([
  ["201", { attribute:2, groups:["-10","17","42"] }],
  ["202", { attribute:6, groups:["-10"] }],
  ["203", { attribute:2, groups:["-10","18"] }]
]);
const tab={id:1,url:"https://www.bilibili.com/",windowId:1,status:"complete"};
Object.assign(window.chrome ?? (window.chrome={}), {
  tabs:{getCurrent:async()=>({windowId:1}),query:async()=>[tab],get:async()=>tab},
  permissions:{contains:async()=>true},
  storage:{local:{get:async()=>structuredClone(storage),set:async entries=>Object.assign(storage,structuredClone(entries)),remove:async keys=>keys.forEach(key=>delete storage[key])},onChanged:{addListener(){}}},
  scripting:{executeScript:async ({args:[op,payload]})=>{
    let data;
    if(op==="account")data={isLogin:true,mid:70001,name:"Mock"};
    else if(op==="specialIds")data=[...specialRecords].filter(([mid,record])=>record.groups.includes("-10")).map(([mid])=>mid);
    else if(op==="specialPage")data=[...specialRecords].filter(([mid,record])=>record.groups.includes("-10"))
      .map(([mid,record])=>({mid,name:"特别 "+mid,attribute:record.attribute}));
    else if(op==="userTags")data=specialRecords.get(payload.mid).groups;
    else if(op==="removeSpecial"){
      specialSent.push({mid:payload.mid,tags:[...payload.tags]});
      if (payload.mid==="203" && window.specialFail) {data={};}
      else {specialRecords.get(payload.mid).groups=payload.tags.filter(tag=>tag!=="0");data={};}
    }
    else if(op==="relation"){
      const special=specialRecords.get(payload.mid);
      data=special?{attribute:special.attribute,special:Number(special.groups.includes("-10")),tag:special.groups}
        :{attribute:payload.mid==="102"?6:2};
    }
    else if(op==="unfollow"){sent.push(payload.mid);data={};}
    else throw Error("Unexpected operation: "+op);
    return [{result:{code:0,data}}];
  }}
});`;
const checks = `
const $=id=>document.getElementById(id);
const wait=async(fn)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error("timeout");};
const check=(v,msg)=>{if(!v)throw Error(msg);};
const closeDialog=async value=>{const dialog=$("confirm-dialog");const done=new Promise(resolve=>dialog.addEventListener("close",resolve,{once:true}));dialog.close(value);await done;};
try {
 await wait(()=>$("account-name").textContent==="Mock");
 document.querySelector('[data-view=review]').click();
 check($("review-count").textContent==="22","review count");
 check(!$("select-page").hidden&&!$("select-all").hidden,"review selection visible");
 check($("rows").querySelectorAll("input[data-mid]").length===20,"row checkboxes");
 $("select-page").click();check($("batch-button").textContent.includes("20"),"page count");
 $("next").click();$("select-page").click();check($("batch-button").textContent.includes("22"),"cross-page selection");
 $("select-all").click();check($("batch-button").disabled,"clear all");
 $("select-all").click();$("batch-button").click();
 check($("confirm-names").children.length===22,"review confirmation list");
 check($("confirm-detail").textContent.includes("不代表已停更"),"warning");
 await closeDialog("cancel");await wait(()=>$("batch-button").textContent.includes("22"));
 check(sent.length===0,"cancel no writes");
 document.querySelector('[data-view=matched]').click();
 check($("batch-button").disabled,"view switch clears");
 document.querySelector('[data-view=review]').click();
 $("search").value="Mock 1";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();
 check($("confirm-names").children.length===11,"search scopes selection");
 await closeDialog("cancel");
 $("search").value="101";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();
 check($("confirm-names").children.length===1,"exact selection");
 await closeDialog("confirm");
 await wait(()=>sent.length===1 && $("review-count").textContent==="21");
 check(sent[0]==="101","writes exactly approved uid");
 $("search").value="102";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();await closeDialog("confirm");
 await wait(()=>$("notice").textContent.includes("成功 0") && $("notice").textContent.includes("已互关"));
 check(sent.length===1,"mutual protected");
 document.querySelector('[data-mode=special]').click();
 await wait(()=>$("scan-button").textContent==="扫描特别关注"&&!$("scan-button").disabled);
 check($("inactive-rules").hidden,"special mode isolates inactivity filters");
 check($("batch-button").disabled,"no special operation using old inactive results");
 $("scan-button").click();
 await wait(()=>$("special-number").textContent==="3"&& !$("select-all").disabled);
 check($("rows").textContent.includes("互关"),"mutual present in special view");
 $("search").value="201";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();
 check($("confirm-names").children.length===1,"only selected UID");
 check($("confirm-detail").textContent.includes("其它分组保持原样"),"special warning");
 await closeDialog("cancel");await wait(()=>$("batch-button").textContent.includes("1"));
 check(specialSent.length===0,"cancel no writes");
 $("batch-button").click();await closeDialog("confirm");
 await wait(()=>specialSent.length===1&&$("special-number").textContent==="2");
 check(specialSent[0].mid==="201"&&specialSent[0].tags.join(",")==="17,42","keeps custom groups");
 $("search").value="202";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();await closeDialog("confirm");
 await wait(()=>specialSent.length===2&&$("special-number").textContent==="1");
 check(specialSent[1].mid==="202"&&specialSent[1].tags[0]==="0","mutual special becomes ordinary; default group");
 check(sent.length===1,"special mode never calls unfollow");
 document.querySelector('[data-mode=inactive]').click();
 await wait(()=>!$("inactive-rules").hidden&&$("review-count").textContent==="20");
 check($("batch-button").textContent.startsWith("批量取关"),"normal operation restored");
 document.querySelector('[data-mode=special]').click();
 await wait(()=>$("special-number").textContent==="1");
 check($("batch-button").disabled,"special persisted; clears selections");
 $("search").value="203";$("search").dispatchEvent(new Event("input"));
 $("select-all").click();$("batch-button").click();await closeDialog("confirm");
 await wait(()=>$("notice").textContent.includes("不可再次勾选"));
 check(specialSent.length===3,"pending result recorded once");
 check($("rows").textContent.includes("待确认"),"pending row stays visible");
 check($("rows").querySelector("input[data-mid]").disabled,"pending checkbox disabled in search");
 check($("select-page").disabled&&$("select-all").disabled&&$("batch-button").disabled,"no retry using bulk selection");
 $("search").value="";$("search").dispatchEvent(new Event("input"));
 check($("rows").querySelector("input[data-mid]").disabled,"pending checkbox stays disabled without search");
 check($("select-page").disabled&&$("select-all").disabled,"pending excluded from all selectors");
 document.querySelector('[data-mode=inactive]').click();
 await wait(()=>$("batch-button").textContent.startsWith("批量取关"));
 document.querySelector('[data-mode=special]').click();
 await wait(()=>$("notice").textContent.includes("不可再次勾选"));
 check($("rows").querySelector("input[data-mid]").disabled,"pending persisted");
 window.specialFail=false;
 $("scan-button").click();
 await wait(()=>$("special-number").textContent==="1"&&!$("select-all").disabled);
 check(!$("rows").querySelector("input[data-mid]").disabled,"fresh complete scan unlocks pending row");
 $("select-page").click();$("batch-button").click();await closeDialog("confirm");
 await wait(()=>$("special-number").textContent==="0"&&specialSent.length===4);
 check(sent.length===1,"retry doesn't unfollow");
 await fetch("/result",{method:"POST",body:"PASS"});
} catch(e){await fetch("/result",{method:"POST",body:"FAIL "+e.message});}`;
let finish; const result=new Promise(resolve=>{finish=resolve;});
const server=createServer(async(req,res)=>{
  try {
    const path=new URL(req.url,"http://localhost").pathname;
    if(path==="/result"&&req.method==="POST"){let value=""; for await(const chunk of req)value+=chunk; res.end("OK");finish(value);return;}
    if(path==="/"){res.setHeader("Content-Type","text/html; charset=utf-8");res.end(html);return;}
    if(path==="/mock.js"||path==="/checks.js"){res.setHeader("Content-Type","text/javascript; charset=utf-8");res.end(path==="/mock.js"?mock:checks);return;}
    if(!/^\/[a-z0-9_.\/-]+$/i.test(path)||path.includes("..")){res.writeHead(404);res.end();return;}
    const file=new URL(path.slice(1),root);
    res.setHeader("Content-Type",path.endsWith(".mjs")?"text/javascript; charset=utf-8":path.endsWith(".css")?"text/css":"image/png");
    res.end(await readFile(file));
  } catch {res.writeHead(404);res.end();}
});
const profile=await mkdtemp(join(tmpdir(),"bili-dashboard-test-"));
try{
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port+"/";
  const child=spawn(chromePath,["--headless=new","--disable-gpu","--no-first-run","--no-default-browser-check","--user-data-dir="+profile,"--remote-debugging-port=0",url],{windowsHide:true,stdio:"ignore"});
  let timer;
  try {
    const reply=await Promise.race([result,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Dashboard timeout")),90000);child.on("error",reject);child.on("exit",code=>reject(Error("Browser exited "+code)));})]);
    assert.equal(reply,"PASS");
  } finally {
    clearTimeout(timer);
    if(child.exitCode===null){child.kill();await new Promise(resolve=>child.on("close",resolve));}
  }
  console.log("Dashboard smoke passed: review pagination, search, cancellation, confirmed UID, mutual protection, and independent special-follow management.");
}finally{
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
