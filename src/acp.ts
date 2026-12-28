import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { join } from "node:path"
import { homedir } from "node:os"
import type { Activity } from "./activity"
import type { Block } from "./context"
import type { Endpoint } from "./mcp"

export const executable = process.platform === "win32"
  ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")
  : join(homedir(), ".local", "bin", "agy")

export function catalog(text: string) {
  const models = new Map<string, { name: string; efforts: string[] }>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([\w.-]+)\t(.+)$/.exec(line)
    if (!match) continue
    const [, slug, label] = match
    const effort = /-(none|low|medium|high|xhigh|max)$/.exec(slug)?.[1]
    const id = effort ? slug.slice(0, -effort.length-1) : slug
    const name = effort ? label.replace(/ \((none|low|medium|high|xhigh|max)\)$/i, "") : label
    const entry = models.get(id) ?? {name, efforts: [] as string[]}
    if (effort && !entry.efforts.includes(effort)) entry.efforts.push(effort)
    models.set(id, entry)
  }
  return models
}

export async function discover(signal: AbortSignal) {
  const run = (args:string[]) => promisify(execFile)(executable, args, {
    signal, windowsHide:true, timeout:20_000, encoding:"utf8", cwd:homedir()
  })
  await run(["login", "--status"])
  return catalog((await run(["models"])).stdout)
}

type Option = {id:string; currentValue:string; options: {value:string}[]}
type Session = {sessionId?:string; configOptions: Option[]}
export type Turn = {
  cwd:string; prior?:string; model:string; effort?:string; mode:"default"|"plan"
  prompt:Block[]; signal:AbortSignal; servers?:Endpoint[]
  remember:(id:string)=>Promise<void>
  permission:(detail:string,tool:Activity)=>Promise<void>
  emit:(text:string)=>void
  tool:(event:Activity)=>void
}

function failure(reason: string) {
  if (/quota|rate.limit|resource.exhausted|429/i.test(reason))
    return new Error("Antigravity limit reached. Check agy usage. The turn will not be retried.")
  if (/unauth|login|sign.in|credential/i.test(reason))
    return new Error("Antigravity sign-in required. Run agy login and /reload.")
  return new Error("Antigravity ACP request failed. Check the CLI, model access and conversation. No automatic retry.")
}

// A new transport loads the same CLI-owned conversation each turn. No raw
// inference endpoint, CLI credentials or OpenCode tools cross this boundary.
export async function runTurn(turn:Turn, launch = (cwd:string) =>
  spawn(executable, ["acp"], {cwd, windowsHide:true, shell:false, stdio:"pipe"})) {
  turn.signal.throwIfAborted()
  const child:ChildProcessWithoutNullStreams = launch(turn.cwd)
  child.stderr.resume()
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity})
  let serial = 0
  let sessionId = ""
  let active = false
  let lastPlan=""
  let stopped: Error | undefined
  let waiting: {id:number;resolve:(v:any)=>void;reject:(err:Error)=>void} | undefined
  function fail(err:Error) {
    stopped ??= err
    waiting?.reject(stopped)
    waiting = undefined
  }
  function write(body:object) {
    if (!child.stdin.writable) return fail(new Error("Antigravity disconnected."))
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",...body})+"\n")
  }
  function abort() {
    if (active && sessionId) write({method:"session/cancel",params:{sessionId}})
    fail(new Error("Antigravity turn cancelled."))
  }
  function request<T>(method:string,params:object):Promise<T> {
    if (stopped) return Promise.reject(stopped)
    const id = ++serial
    let timer: ReturnType<typeof setTimeout>
    return new Promise<T>((resolve,reject)=>{
      waiting = {id,resolve,reject}
      timer = setTimeout(()=>{
        if (active) write({method:"session/cancel",params:{sessionId}})
        fail(new Error(`Antigravity timed out at ${method}. Check the conversation before resending.`))
      },active ? 30*60_000 : 60_000)
      write({id,method,params})
    }).finally(()=>clearTimeout(timer))
  }
  async function permission(id:number|string, p:any) {
    let optionId: string | undefined
    if (active && sessionId && p?.sessionId === sessionId && Array.isArray(p.options)) {
      const once = p.options.find((o:any)=>o.kind==="allow_once")
      const tool = p.toolCall
      const detail = [tool?.title, JSON.stringify(tool?.rawInput ?? tool?.content ?? tool?.locations ?? {})].join("\n")
      if (once && tool?.title && detail.length <= 8000) {
        try { await turn.permission(detail,tool); optionId=once.optionId } catch { /* never grant on failure */ }
      }
    }
    if (!stopped) write({id,result:{outcome:optionId && active
      ? {outcome:"selected",optionId} : {outcome:"cancelled"}}})
  }
  child.on("error",()=>fail(new Error("Could not start agy acp. Install the official CLI and run agy login.")))
  child.stdin.on("error",()=>fail(new Error("Antigravity input closed.")))
  child.on("close",()=>fail(new Error("Antigravity exited. Check agy login --status.")))
  turn.signal.addEventListener("abort",abort,{once:true})
  lines.on("line",line=>{
    if (stopped || !line.trim()) return
    try {
      const m = JSON.parse(line)
      if (!m.method) {
        if (!waiting || m.id !== waiting.id) return
        const job = waiting
        waiting = undefined
        if (m.error) job.reject(failure(String(m.error.message)))
        else job.resolve(m.result)
      } else if (m.id != null) {
        if (m.method==="session/request_permission") void permission(m.id,m.params).catch(()=>fail(new Error("Permission failed.")))
        else write({id:m.id,error:{code:-32601,message:"Unsupported client request"}})
      } else if (active && m.method==="session/update" && m.params.sessionId===sessionId) {
        const u = m.params.update
        if (u.sessionUpdate==="agent_message_chunk" && u.content?.type==="text") turn.emit(u.content.text)
        if (u.sessionUpdate==="tool_call" || u.sessionUpdate==="tool_call_update") turn.tool(u)
        if (u.sessionUpdate==="plan" && Array.isArray(u.entries)) {
          const plan=u.entries.slice(0,30).map((e:{content:string;status:string})=>
            `- [${e.status==="completed"?"x":" "}] ${e.status==="in_progress"?"**In progress:** ":""}${String(e.content).slice(0,400)}`).join("\n")
          if (plan && plan!==lastPlan) {lastPlan=plan;turn.emit(`\n\n${plan}\n\n`)}
        }
      }
    } catch { fail(new Error("Malformed Antigravity ACP response.")) }
  })
  try {
    const init = await request<{protocolVersion:number; agentCapabilities?:{
      promptCapabilities?:Record<string,boolean>;mcpCapabilities?:{http?:boolean}
    }}>("initialize",{
      protocolVersion:1,clientCapabilities:{},clientInfo:{name:"opencode-antigravity-agent",version:"0.2.0"}
    })
    if (init.protocolVersion!==1) throw new Error("Unsupported Antigravity ACP version.")
    for (const part of turn.prompt) {
      const kind=part.type==="resource"?"embeddedContext":part.type
      if (kind!=="text" && !init.agentCapabilities?.promptCapabilities?.[kind])
        throw Error(`This Antigravity CLI does not support ${kind} attachments.`)
    }
    const mcpServers=turn.servers??[]
    if (mcpServers.length && !init.agentCapabilities?.mcpCapabilities?.http) throw Error("Update agy for MCP over HTTP.")
    const info = await request<Session>(turn.prior ? "session/load" : "session/new", {
      cwd:turn.cwd,mcpServers,...(turn.prior ? {sessionId:turn.prior} : {})
    })
    sessionId = turn.prior || info.sessionId || ""
    if (!sessionId) throw new Error("Antigravity did not return a conversation ID.")
    let config = info.configOptions
    async function select(configId:string,value:string) {
      const item = config?.find(c=>c.id===configId)
      if (item?.currentValue===value) return
      if (!item?.options.some(o=>o.value===value)) throw new Error(`Antigravity does not offer ${configId}: ${value}.`)
      config = (await request<Session>("session/set_config_option",{sessionId,configId,value})).configOptions
      if (config.find(c=>c.id===configId)?.currentValue!==value) throw new Error(`Antigravity rejected ${configId}.`)
    }
    await select("model",turn.model)
    if (turn.effort) await select("thought_level",turn.effort)
    await select("mode",turn.mode)
    await turn.remember(sessionId)
    turn.signal.throwIfAborted()
    active = true
    const result = await request<{stopReason:string;usage?:{inputTokens:number;outputTokens:number}}>(
      "session/prompt",{sessionId,prompt:turn.prompt})
    if (result.stopReason!=="end_turn") throw new Error(`Antigravity stopped: ${result.stopReason}.`)
    return result.usage
  } finally {
    active = false
    turn.signal.removeEventListener("abort",abort)
    lines.close()
    child.stdin.end()
    const timer = setTimeout(()=>child.kill(),1500)
    timer.unref()
    child.once("close",()=>clearTimeout(timer))
  }
}
