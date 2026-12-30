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
const tab={id:1,url:"https://www.bilibili.com/",windowId:1,status:"complete"};
Object.assign(window.chrome ?? (window.chrome={}), {
  tabs:{getCurrent:async()=>({windowId:1}),query:async()=>[tab],get:async()=>tab},
  permissions:{contains:async()=>true},
  storage:{local:{get:async()=>structuredClone(storage),set:async entries=>Object.assign(storage,structuredClone(entries))},onChanged:{addListener(){}}},
  scripting:{executeScript:async ({args:[op,payload]})=>{
    let data;
    if(op==="account")data={isLogin:true,mid:70001,name:"Mock"};
    else if(op==="relation")data={attribute:payload.mid==="102"?6:2};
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
    const reply=await Promise.race([result,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Dashboard timeout")),45000);child.on("error",reject);child.on("exit",code=>reject(Error("Browser exited "+code)));})]);
    assert.equal(reply,"PASS");
  } finally {
    clearTimeout(timer);
    if(child.exitCode===null){child.kill();await new Promise(resolve=>child.on("close",resolve));}
  }
  console.log("Dashboard smoke passed: review pagination, search, cancellation, confirmed UID, and mutual protection.");
}finally{
  server.close();
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
