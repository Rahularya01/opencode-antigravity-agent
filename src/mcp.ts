import type { Plugin } from "@opencode/plugin"
import { createServer } from "node:http"
import { randomBytes,randomUUID } from "node:crypto"
import {setTimeout as delay} from "node:timers/promises"

export type Endpoint={type:"http";name:string;url:string;headers:{name:string;value:string}[]}
type Invocation={sessionID:string;agent:string;messageID:string;signal:AbortSignal}

// Offer only tools belonging to connected MCP servers. The real executors
// remain in OpenCode; the ACP child never receives the server credentials.
export async function bridge(ctx:Plugin.Context,turn:Invocation) {
  let loading=false
  const available=async()=>{
    const {data}=await ctx.mcp.list()
    const connected=new Set(data.filter(s=>s.status.status==="connected").map(s=>s.name))
    const list=(await ctx.tool.list()).filter(t=>{
      const ns=t.options?.namespace
      return ns && connected.has(ns) && t.id.startsWith(ns+"_") && typeof t.input==="object" &&
        "type" in t.input && t.input.type==="object"
    })
    loading=data.some(s=>s.status.status==="pending" || (connected.has(s.name) && !list.some(t=>t.options?.namespace===s.name)))
    return list
  }
  let tools=await available()
  // A cold server can report connected before its debounced tool registry
  // has published the catalog. Bound the startup wait; never retry a call.
  for (const ms of [100,200,400,800]) {
    if (!loading) break
    await delay(ms,undefined,{signal:turn.signal})
    tools=await available()
  }
  if (!tools.length) return {servers:[],names:new Set<string>(),close(){}}
  const token="Bearer "+randomBytes(32).toString("hex")
  const controller=new AbortController()
  const signal=AbortSignal.any([turn.signal,controller.signal])
  const names=new Set(tools.map(t=>t.id))
  const server=createServer(async(req,res)=>{
    const reject=(status:number)=>{res.writeHead(status);res.end()}
    if (signal.aborted || req.headers.origin || req.headers.authorization!==token || req.url!=="/mcp") return reject(403)
    if (req.method!=="POST") return reject(405)
    let id:unknown=null
    const send=(data:unknown)=>{
      res.writeHead(200,{"Content-Type":"application/json"})
      res.end(JSON.stringify({jsonrpc:"2.0",id,...data as object}))
    }
    try {
      let body=""
      req.setEncoding("utf8")
      for await(const chunk of req) {
        body+=chunk
        if(body.length>2_000_000) return reject(413)
      }
      const m=JSON.parse(body)
      id=m.id
      if (id==null) return reject(202)
      if (m.method==="initialize") return send({result:{
        protocolVersion:["2025-11-25","2025-06-18","2025-03-26"].includes(m.params?.protocolVersion)?m.params.protocolVersion:"2025-06-18",
        capabilities:{tools:{}},serverInfo:{name:"OpenCode MCP",version:"0.2.0"}
      }})
      if (m.method==="ping") return send({result:{}})
      if (m.method==="tools/list") return send({result:{tools:tools.map(t=>({
        name:t.id,description:t.description,inputSchema:t.input
      }))}})
      if (m.method!=="tools/call") return send({error:{code:-32601,message:"Unsupported method"}})
      const name=m.params?.name
      const args=m.params?.arguments??{}
      const tool=names.has(name) && (await available()).find(t=>t.id===name)
      if (!tool || typeof args!=="object" || Array.isArray(args)) return send({error:{code:-32602,message:"MCP tool unavailable"}})
      signal.throwIfAborted()
      // OpenCode's MCP executor performs its own permission.assert with the
      // original action name, arguments, session and agent.
      const context:Parameters<typeof tool.execute>[1]={
        sessionID:turn.sessionID as never,agent:turn.agent as never,messageID:turn.messageID as never,
        id:randomUUID() as never,signal,progress:async()=>{},
        tool:{call:()=>{throw Error("Nested tools are unavailable")}}
      }
      const answer=await tool.execute(args,context)
      const content=typeof answer.content==="string" ? [{type:"text",text:answer.content}] :
        (answer.content??[]).filter(c=>c.type==="text").map(c=>({type:"text",text:c.text}))
      if (!content.length) content.push({type:"text",text:JSON.stringify(answer.output??"Completed")})
      send({result:{content}})
    } catch {
      if (!res.headersSent) send({result:{isError:true,content:[{type:"text",text:"OpenCode MCP request failed or was denied."}]}})
    }
  })
  await new Promise<void>((resolve,reject)=>{
    server.once("error",reject)
    server.listen(0,"127.0.0.1",resolve)
  })
  const addr=server.address()
  if (!addr || typeof addr==="string") {server.close();throw Error("Cannot bind local MCP bridge")}
  const servers:Endpoint[]=[{type:"http",name:"opencode",url:`http://127.0.0.1:${addr.port}/mcp`,headers:[{name:"Authorization",value:token}]}]
  const close=()=>{
    if (controller.signal.aborted) return
    controller.abort()
    turn.signal.removeEventListener("abort",close)
    server.close()
    server.closeAllConnections?.()
  }
  if (turn.signal.aborted) close()
  else turn.signal.addEventListener("abort",close,{once:true})
  return {servers,names,close}
}
