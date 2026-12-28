import { expect, test } from "bun:test"
import plugin from "../src/index"

async function setup() {
  const hooks:Record<string,Function>={}
  let user:any={type:"user",id:"user1",text:"Review the project."}
  const session:any={model:{providerID:"antigravity-agent",id:"example"}}
  const hook=(key:string,fn:Function)=>{hooks[key]=fn}
  const ctx:any={
    location:{directory:process.cwd()},
    session:{hook,get:async()=>session,context:async()=>[user]},
    permission:{hook},aisdk:{hook},
    integration:{transform:()=>{},connection:{active:()=>undefined}},
    provider:{transform:()=>{},reload:()=>{}},
    event:{subscribe:async function*(){}}
  }
  // The loader checks CLI status and model discovery only; no inference.
  const cleanup=await plugin.setup(ctx)
  const event={sessionID:"s1",agent:"build",model:session.model,kind:"primary",headers:{}}
  const admit=()=>hooks.prompt({sessionID:event.sessionID,messageID:user.id})
  const request=(kind="primary")=>hooks["model.request"]({...event,kind})
  return {hooks,session,user,admit,request,cleanup}
}

test("rejects synthetic and auxiliary calls, duplicate dispatches and subagents",async()=>{
  const h=await setup()
  try {
    await expect(h.request()).rejects.toThrow("pending")
    h.admit()
    for(const kind of ["title","generate","compaction"]) await expect(h.request(kind)).rejects.toThrow("Unsupported")
    h.session.parentID="parent"
    await expect(h.request()).rejects.toThrow("top-level")
    delete h.session.parentID
    h.user.type="synthetic"
    await expect(h.request()).rejects.toThrow("direct user")
    h.user.type="user"
    await h.request()
    await expect(h.request()).rejects.toThrow("pending")
    const retry={decision:{retry:true}}
    h.hooks.retry(retry)
    expect(retry.decision.retry).toBe(false)
    const permission={action:"antigravity.approve",effect:"allow"}
    h.hooks.evaluate(permission)
    expect(permission.effect).toBe("ask")
    const sdk:any={model:h.session.model}
    h.hooks.sdk(sdk)
    const model=sdk.sdk.languageModel("example")
    await expect(model.doStream({})).rejects.toThrow("direct user")
    await expect(model.doGenerate({})).rejects.toThrow("direct user")
  } finally {await h.cleanup?.()}
},50000)
