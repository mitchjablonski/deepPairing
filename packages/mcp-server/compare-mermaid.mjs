// Validation-only, never ships. Synthetic project shared across two exact serving bundles.
import { chromium, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "dp-diagram-"));
const home = mkdtempSync(join(tmpdir(), "dp-isolated-home-"));
const browser = await chromium.launch();
const sid = "mermaidtrial";
const visuals = [
  {id:"login",kind:"diagram",title:"Login flow",source:"graph LR; AuthGate[Auth gate] --> LoginForm[Login form]"},
  {id:"request",kind:"diagram",title:"Request sequence",source:"sequenceDiagram\n Browser->>Server: Send request\n Server-->>Browser: Accept"},
];
const note = "Rate limit this login step.";
let previous;
let saved;
async function check(which) {
  const proc = spawn(process.execPath,[resolve(which,"claude-plugin/server/daemon.js")], {
    cwd:root,stdio:"ignore",env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
      HOME:home,USERPROFILE:home,TEMP:home,TMP:home,APPDATA:home,LOCALAPPDATA:home,
      DEEPPAIRING_PROJECT_ROOT:root,DEEPPAIRING_NO_OPEN:"1"},
  });
  const exit = once(proc,"exit");
  const page = await browser.newPage({viewport:{width:1440,height:1000},colorScheme:"dark"});
  page.setDefaultTimeout(15000);
  try {
    let base, token;
    for(let tries=0;tries<120;tries++) {
      assert.equal(proc.exitCode,null,"daemon exited");
      try {
        const info=JSON.parse(readFileSync(join(root,".deeppairing/daemon.json"),"utf8"));
        const url="http://localhost:"+info.port;
        if (info.pid===proc.pid && info.authToken && (await fetch(url+"/api/daemon-info")).ok) {
          base=url; token=info.authToken; break;
        }
      } catch {}
      await delay(200);
    }
    assert(base,"packaged daemon ready");
    const post=async (path,value)=>{
      const res=await fetch(base+"/api/internal/sessions/"+sid+"/"+path,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(value)});
      assert(res.ok,path+" "+res.status);
    };
    await post("register",{});
    if(which==="baseline") await post("artifacts",{id:"plan_diagram",type:"plan",title:"Login review",
      content:{steps:[{description:"Wire the gate",reasoning:"Limit attempts"}],estimatedChanges:1,visuals}});
    await page.goto(base+"/?session="+sid);
    const nodes=page.locator(".dp-mermaid svg g.node");
    const login=nodes.filter({hasText:"Login form"});
    await login.waitFor();
    await page.evaluate(async()=>{await document.fonts.ready; await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))});
    await login.scrollIntoViewIfNeeded();
    const geometry=await nodes.evaluateAll(ns=>ns.map(n=>{
      const b=n.getBoundingClientRect(), s=n.closest("svg").getBoundingClientRect();
      return {label:n.textContent.trim(),x:(b.x-s.x)/s.width,y:(b.y-s.y)/s.height,w:b.width/s.width,h:b.height/s.height};
    }));
    console.log(which,"layout",JSON.stringify(geometry));
    assert.equal(geometry.length,2);
    if(previous) {
      for(const b of geometry){
        const a=previous.find(n=>n.label===b.label);assert(a);
        for(const key of ["x","y","w","h"]) assert(Math.abs(b[key]-a[key])<.02,"layout changed by >2%: "+key);
      }
    }
    previous=geometry;
    if(which==="baseline"){
      const b=await login.boundingBox();
      await page.mouse.move(b.x+5,b.y+5);await page.mouse.down();
      await page.mouse.move(b.x+b.width-5,b.y+b.height-5,{steps:10});await page.mouse.up();
      await expect(page.getByText("Commenting on [Login form]")).toBeVisible();
      const input=page.locator("textarea:focus");
      await input.fill(note);await input.press("Control+Enter");
    }
    const hl=page.getByTestId("dp-region-highlight");
    await expect(hl).toHaveAttribute("data-region-missing","false",{timeout:12000});
    await expect(page.getByText(note).first()).toBeVisible();
    const anchor=page.getByTestId("dp-region-thread-anchor");
    await expect(anchor).toContainText("Login form");
    await anchor.click();
    await expect(hl).toHaveAttribute("data-region-flash","true");
    const [b,h]=await Promise.all([login.boundingBox(),hl.boundingBox()]);
    const overlap=(axis,dim)=>Math.max(0,Math.min(b[axis]+b[dim],h[axis]+h[dim])-Math.max(b[axis],h[axis]));
    const hit=overlap("x","width")*overlap("y","height")/(h.width*h.height);
    console.log(which,"highlight fraction inside target",hit);
    assert(hit>.9 && h.width>.5*b.width && h.height>.5*b.height);
    const raw=readFileSync(join(root,".deeppairing/sessions",sid,"comments.json"),"utf8");
    const comments=JSON.parse(raw);
    assert(comments.some(c=>c.content===note && c.target.visualId==="login" && c.target.region.labels.includes("Login form")));
    if(saved)assert.deepEqual(comments,saved);
    saved=comments;
    console.log(which,"saved region and reverse navigation OK");
    await page.getByRole("button",{name:"Open settings"}).click();
    await page.getByRole("button",{name:"Export",exact:true}).click();
    await page.getByRole("checkbox",{name:/Include code in the page/}).check();
    const response=page.waitForResponse(r=>r.url().includes("/api/export.html?") && r.request().method()==="POST",{timeout:35000});
    const download=page.waitForEvent("download",{timeout:35000});
    await page.getByRole("button",{name:/Share as page/}).click();
    const [res,file]=await Promise.all([response,download]);
    const body=res.request().postDataJSON();
    const pics=Object.values(body.renderedDiagrams);
    console.log(which,"export",res.status(),"rendered",pics.map(x=>x.length));
    assert.equal(res.status(),200);assert.equal(pics.length,2);assert(pics.every(x=>x.includes("<svg")));
    const path=join(home,which+".html");
    await file.saveAs(path);
    const offline=await browser.newContext({offline:true});
    try{
      const view=await offline.newPage();
      const requests=[];
      view.on("request",r=>{if(/^https?:/.test(r.url()))requests.push(r.resourceType())});
      await view.goto(pathToFileURL(path).href);
      const images=await view.locator(".visual-snapshot img").evaluateAll(imgs=>imgs.map(i=>({alt:i.alt,w:i.naturalWidth,h:i.naturalHeight,loaded:i.complete})));
      console.log(which,"offline snapshots",JSON.stringify(images));
      assert.equal(images.length,2);assert(images.every(x=>x.loaded && x.w>100 && x.h>20));
      assert.deepEqual(requests,[]);
    }finally{await offline.close()}
  } finally {
    await page.close();
    if(proc.exitCode===null && proc.signalCode===null)proc.kill("SIGTERM");
    await Promise.race([exit,delay(5000)]);
    if(proc.exitCode===null && proc.signalCode===null)proc.kill("SIGKILL");
    await exit;
  }
}
try {await check("baseline");await check("candidate");} finally {await browser.close()}
