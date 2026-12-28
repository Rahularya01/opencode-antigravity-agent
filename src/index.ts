import { Plugin, Provider, Model } from "@opencode/plugin"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { randomUUID } from "node:crypto"
import { catalog, discover, runTurn } from "./acp"
import { activityStream, mcpInvocation } from "./activity"
import { blocks, type Block } from "./context"
import { bridge } from "./mcp"

const id = Provider.ID.make("antigravity-agent")
const scope = {providerID:id}
const name = "Antigravity Agent"
const pkg = "@local/antigravity-acp"
const header = "x-antigravity-turn"
const unsupported = "Antigravity accepts one direct user message at a time. Start a new text turn in the main chat."
type Ticket = {sessionID:string; agent:string; model:string; effort?:string; messageID:string; prompt:Block[]}

export default Plugin.define({
  id:"local.provider.antigravity",
  async setup(ctx) {
    const lifetime = new AbortController()
    const cwd = ctx.location.directory
    const admissions = new Map<string,string>()
    const tickets = new Map<string,Ticket>()
    const busy = new Set<string>()
    let models = catalog("")
    await ctx.integration.transform(editor=>{
      editor.update(id, integration=>{ integration.name = name })
      editor.method.update({integrationID:id,method:{type:"external",id:"agy-login",label:"Antigravity CLI · agy login"}})
    })
    await ctx.provider.transform(editor=>{
      editor.add({
        info:{...Provider.Info.empty(id),name,package:"aisdk:"+pkg,activation:models.size ? "enabled":"auto"},
        models:Array.from(models,([key,model])=>({
          ...Model.Info.default(id,Model.ID.make(key)),name:model.name,
          capabilities:{tools:true,input:["text","image","pdf","audio"],output:["text"]},
          limit:{context:1_000_000,output:0},cost:[],
          variants:model.efforts.map(effort=>({id:Model.VariantID.make(effort),settings:{effort}}))
        }))
      })
    })
    async function refresh() {
      try { models = await discover(lifetime.signal) } catch { models = catalog("") }
      if (lifetime.signal.aborted) return
      await ctx.provider.reload()
      const connection = await ctx.integration.connection.active(id)
      if (connection) await ctx.integration.connection.status({integrationID:id,connection,status:models.size ?
        undefined : {status:"needs_auth",message:"Install Google Antigravity CLI, run agy login, then /reload."}})
    }
    // Retain only admission IDs, never text from unrelated providers. A session
    // snapshot alone cannot authorize another turn after a retry or a reload.
    await ctx.session.hook("prompt",e=>{
      if (admissions.size>=1024) admissions.delete(admissions.keys().next().value!)
      admissions.set(e.messageID,e.sessionID)
    })
    await ctx.session.hook("title",async e=>{
      const messages = await ctx.session.context({sessionID:e.sessionID})
      const first = messages.find(m=>m.type==="user")
      e.result=first?.text.trim().split(/\r?\n/)[0].slice(0,72) || "Antigravity chat"
    },scope)
    await ctx.session.hook("compaction",()=>{
      throw new Error("Antigravity manages its own context. Start a new chat instead of compacting OpenCode history.")
    },scope)
    await ctx.session.hook("retry",e=>{e.decision={retry:false}},scope)
    await ctx.session.hook("context",e=>{ e.tools={} },scope)
    await ctx.session.hook("model.request",async e=>{
      if (e.kind!=="primary") throw new Error(`Unsupported Antigravity request: ${e.kind}.`)
      const {sessionID,agent,model} = e
      const session = await ctx.session.get({sessionID})
      if (session.parentID || session.model?.providerID!==id || session.model.id!==model.id)
        throw new Error("Select Antigravity Agent in a top-level OpenCode session.")
      const history = await ctx.session.context({sessionID})
      let n=history.length-1
      if (history[n]?.type==="assistant") n--
      while (history[n]?.type==="skill") n--
      const user=history[n]
      if (user?.type!=="user") throw new Error(`Expected a direct user message; received ${user?.type ?? "no message"}.`)
      if (admissions.get(user.id)!==sessionID) throw new Error("This user message is no longer pending. Send a fresh message.")
      if (busy.has(sessionID)) throw new Error("Antigravity is already working in this session.")
      admissions.delete(user.id)
      if (user.agents?.length) throw new Error("OpenCode agent mentions cannot run in an Antigravity conversation.")
      const prompt=blocks(user,user.skills?.length ? (await ctx.skill.list()).data : [])
      const key = randomUUID()
      tickets.set(key,{sessionID,agent,model:model.id,effort:model.variant,messageID:user.id,prompt})
      e.headers[header]=key
      setTimeout(()=>tickets.delete(key),60_000).unref()
    },scope)
    await ctx.permission.hook("evaluate",e=>{
      if (e.action==="antigravity.approve" && e.effect==="allow") e.effect="ask"
    })
    function language(modelId:string):LanguageModelV3 {
      return {
        specificationVersion:"v3",provider:id,modelId,supportedUrls:{},
        async doGenerate(){ throw new Error(unsupported) },
        async doStream(options) {
          const key = options.headers?.[header] ?? ""
          const ticket = tickets.get(key)
          tickets.delete(key)
          if (!ticket) throw new Error(key ? "Antigravity turn expired or already used." : unsupported)
          if (ticket.model!==modelId || busy.has(ticket.sessionID)) throw new Error("Antigravity model changed or session already busy.")
          const {sessionID,messageID,prompt,agent,effort} = ticket
          const record = `chat/${sessionID}`
          const cancel = new AbortController()
          const signal = AbortSignal.any([lifetime.signal,cancel.signal,...(options.abortSignal?[options.abortSignal]:[])])
          busy.add(sessionID)
          const stream = new ReadableStream<LanguageModelV3StreamPart>({
            async start(out) {
              let mcp:Awaited<ReturnType<typeof bridge>>|undefined
              try {
                const saved = await ctx.storage.get(record)
                const state = saved && typeof saved==="object" && !Array.isArray(saved) ? saved as Record<string,unknown> : undefined
                if (state?.messageID===messageID) throw new Error("This Antigravity turn has already been sent.")
                const prior = state?.cwd===cwd && typeof state.sessionId==="string" ? state.sessionId : undefined
                out.enqueue({type:"stream-start",warnings:[]})
                const activity = activityStream(part=>out.enqueue(part))
                mcp=await bridge(ctx,{sessionID,messageID,agent,signal})
                const usage = await runTurn({
                  cwd,prior,model:modelId,effort,mode:agent==="plan"?"plan":"default",prompt,signal,servers:mcp.servers,
                  remember:sessionId=>ctx.storage.set(record,{cwd,sessionId,messageID}),
                  permission:(detail,tool)=>{
                    const call=mcpInvocation(tool)
                    if (call && mcp?.names.has(call.name)) return ctx.permission.assert({
                      sessionID,agent,action:call.name,resources:["*"],save:[],metadata:{input:call.input}
                    })
                    return ctx.permission.assert({sessionID,agent,action:"antigravity.approve",resources:[detail],save:[]})
                  },
                  emit:activity.text,tool:activity.tool
                })
                activity.finish()
                out.enqueue({type:"finish",finishReason:{unified:"stop",raw:"end_turn"},usage:{
                  inputTokens:{total:usage?.inputTokens,noCache:undefined,cacheRead:undefined,cacheWrite:undefined},
                  outputTokens:{total:usage?.outputTokens,text:undefined,reasoning:undefined}
                }})
                out.close()
              } catch(error) { out.error(error) }
              finally { mcp?.close(); busy.delete(sessionID) }
            },
            cancel(){cancel.abort()}
          })
          return {stream}
        }
      }
    }
    await ctx.aisdk.hook("sdk",event=>{
      if (event.model.providerID===id) event.sdk={languageModel:language}
    },scope)
    await refresh()
    void (async()=>{
      for await (const event of ctx.event.subscribe({types:["session.deleted"],signal:lifetime.signal})) {
        await ctx.storage.remove(`chat/${event.data.sessionID}`)
      }
    })().catch(()=>{if (!lifetime.signal.aborted) console.warn("Antigravity session cleanup subscription stopped.")})
    return ()=>{lifetime.abort();tickets.clear();admissions.clear()}
  }
})
