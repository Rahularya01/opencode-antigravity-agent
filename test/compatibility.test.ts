import { expect,test } from "bun:test"
import { bridge } from "../src/mcp"
import { blocks } from "../src/context"
import { activityStream,patchPreview } from "../src/activity"

test("native selection sends only chosen skills and resolved file data",()=>{
  const parts=blocks({text:"Check",skills:[{id:"x",name:"Review"}],files:[
    {name:"sample.txt",mime:"text/plain",data:"aGk=",source:{type:"uri",uri:"file:///not/read"}},
    {name:"img.png",mime:"image/png",data:"AQ=="},
    {name:"test.pdf",mime:"application/pdf",data:"Ag=="}
  ]} as any,[{id:"unused",content:"hidden"},{id:"x",content:"Review changes"}])
  expect(parts.map(p=>p.type)).toEqual(["text","resource","image","resource","text"])
  expect(JSON.stringify(parts)).not.toContain("hidden")
  expect(JSON.stringify(parts)).not.toContain("file:///not/read")
  expect(parts[1]).toMatchObject({resource:{text:"hi"}})
  expect(()=>blocks({text:"x",files:[{mime:"application/octet-stream",data:"AA=="}]} as any)).toThrow("Unsupported binary")
})

test("ACP changes reach the patch card and late results",()=>{
  const content=[{type:"diff",path:"sample.ts",oldText:"a\nold\nz",newText:"a\nnew\nz"}]
  const event={toolCallId:"1",content}
  expect(patchPreview(event)).toContain("-old\n+new")
  const parts:any[]=[]
  const s=activityStream(p=>parts.push(p))
  s.tool({toolCallId:"1",kind:"edit"})
  s.tool({...event,status:"completed"})
  expect(parts[1].result).toContain("*** Update File: sample.ts")
  expect(parts[0].providerExecuted).toBe(true)
})

test("MCP relay requires a per-turn token, honors toggles and excludes local tools",async()=>{
  let status="connected",calls=0
  const ctx={
    mcp:{list:async()=>({data:[{name:"example",status:{status}}]})},
    tool:{list:async()=>[{id:"shell"},{id:"example_safe",input:{type:"object"},options:{namespace:"example"},execute:async()=>{calls++;return {content:"ok"}}}]}
  }
  const stop=new AbortController()
  const relay=await bridge(ctx as any,{agent:"build",sessionID:"test",messageID:"id",signal:stop.signal})
  try {
    const server=relay.servers[0]
    const rpc=(method:string,token=server.headers[0].value)=>fetch(server.url,{method:"POST",headers:{Authorization:token},
      body:JSON.stringify({id:1,method,params:{name:"example_safe"}})})
    expect((await rpc("tools/list","bad")).status).toBe(403)
    expect((await (await rpc("tools/list")).json()).result.tools.map((t:any)=>t.name)).toEqual(["example_safe"])
    expect((await (await rpc("tools/call")).json()).result.content[0].text).toBe("ok")
    status="disabled"
    expect((await (await rpc("tools/call")).json()).error.code).toBe(-32602)
    expect(calls).toBe(1)
  } finally { relay.close() }
})
