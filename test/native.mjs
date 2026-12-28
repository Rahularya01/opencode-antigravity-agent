// Exercise the installed OpenCode CLI with a disposable plugin and synthetic
// conversation. The fixture has no access to an Antigravity transport.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

const root=fileURLToPath(new URL("../",import.meta.url))
const dir=mkdtempSync(join(tmpdir(),"oc-acp-test-"))
const log=join(dir,"requests.jsonl")
const fixture=JSON.stringify(join(root,"test","fixture.mjs"))
const cli=process.argv[2] || "opencode"
try {
  const copy = file=>readFileSync(join(root,"src",file),"utf8")
  const acp=copy("acp.ts").replace("execFile)(executable, args,",`execFile)(${JSON.stringify(process.execPath)}, [${fixture},...args],`)
    .replace('spawn(executable, ["acp"]',`spawn(${JSON.stringify(process.execPath)}, [${fixture},"acp"]`)
  assert(!acp.includes("spawn(executable") && !acp.includes("execFile)(executable"))
  writeFileSync(join(dir,"acp.ts"),acp)
  writeFileSync(join(dir,"activity.ts"),copy("activity.ts"))
  writeFileSync(join(dir,"mcp.ts"),copy("mcp.ts"))
  writeFileSync(join(dir,"context.ts"),copy("context.ts"))
  writeFileSync(join(dir,"index.ts"),copy("index.ts"))
  writeFileSync(join(dir,"opencode.json"),JSON.stringify({plugins:["./"],mcp:{servers:{
    example:{type:"local",command:[process.execPath,join(root,"test","example-mcp.mjs")]}
  }},permissions:[{action:"example_check",resource:"*",effect:"allow"}]}))
  writeFileSync(join(dir,"note.txt"),"ATTACHED_FILE_OK")
  writeFileSync(join(dir,"dot.png"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGNoIBEwjGoY1TB8NQAAJYSAEGy7FvQAAAAASUVORK5CYII=","base64"))
  function invoke(prompt,session) {
    const args=["run","--standalone","--archived","--format","json","--model","antigravity-agent/example#low",
      ...(session?["--session",session,"--file",join(dir,"note.txt"),"--file",join(dir,"dot.png")]:[]),prompt]
    const result=spawnSync(cli,args,{cwd:dir,env:{...process.env,FIXTURE_RECORD:log},encoding:"utf8",timeout:60000})
    if (result.error) throw result.error
    const output=result.stdout+result.stderr
    if (result.status!==0 || !output.includes("ACP_OK")) throw Error(existsSync(log+".error")?readFileSync(log+".error","utf8"):output.slice(-1600))
    assert(!output.includes("STALE_OUTPUT"))
    assert(output.includes("fixture.md") && output.includes("fixture contents"),output.slice(-1800))
    const sid=output.match(/ses_[a-zA-Z0-9]+/)?.[0]
    assert(sid,"No OpenCode session ID")
    return sid
  }
  const sid=invoke("first")
  assert.equal(invoke("second",sid),sid)
  const req=readFileSync(log,"utf8").trim().split("\n").map(JSON.parse)
  assert.equal(req.filter(m=>m.method==="session/load").length,1)
  const turns=req.filter(m=>m.method==="session/prompt").map(m=>m.params.prompt)
  assert.equal(turns.length,2)
  assert.deepEqual(turns[0],[{type:"text",text:"first"}])
  assert.equal(turns[1].length,2,JSON.stringify(turns[1]).slice(0,300))
  assert.equal(turns[1][0].type,"image")
  assert(turns[1][1].text.startsWith("second") && turns[1][1].text.includes("ATTACHED_FILE_OK"))
  assert(req.some(m=>m.method==="session/set_config_option" && m.params.value==="low"))
  console.log("Native OpenCode: model, effort, streaming, two direct turns and session load passed.")
} finally {rmSync(dir,{recursive:true,force:true})}
