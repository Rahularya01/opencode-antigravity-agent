// Opt-in, one billed agent turn with a harmless local MCP tool and attachment.
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
if (!process.argv.includes("--live")) throw Error("Use --live to permit one real turn")
const root=fileURLToPath(new URL("../",import.meta.url))
const dir=mkdtempSync(join(tmpdir(),"oc-acp-live-"))
try {
  const marker=randomUUID().slice(0,8)
  writeFileSync(join(dir,"note.txt"),"Verification marker: "+marker)
  writeFileSync(join(dir,"opencode.json"),JSON.stringify({plugins:[root],mcp:{servers:{
    example:{type:"local",command:[process.execPath,join(root,"test","example-mcp.mjs")]}
  }},permissions:[{action:"example_check",resource:"*",effect:"allow"}]}))
  const result=spawnSync(process.argv[2],["run","--standalone","--archived","--format","json","--agent","plan",
    "--model","antigravity-agent/gemini-4-neon#low","--file",join(dir,"note.txt"),
    "Verify the example MCP integration. Use the opencode MCP server's example_check tool once. Report its exact result together with the marker from the attached text. Do not use shell, file tools, other servers, agents, or network."],
    {cwd:dir,encoding:"utf8",timeout:100000})
  if(result.error)throw result.error
  const events=result.stdout.trim().split("\n").filter(s=>s.startsWith("{")).map(JSON.parse)
  const reply=events.filter(e=>e.type==="text").map(e=>e.part.text).join("")
  console.log("Tools:",events.filter(e=>e.type==="tool_use").map(e=>e.part.tool))
  console.log("Attachment:",reply.includes(marker),"MCP:",reply.includes("NATIVE_MCP_OK"))
  if(!reply.includes(marker)||!reply.includes("NATIVE_MCP_OK")) {
    console.log((events.find(e=>e.error)?.error.message||reply||result.stderr).slice(0,410))
    process.exitCode=1
  }
} finally {rmSync(dir,{recursive:true,force:true})}
