import { createInterface } from "node:readline"
import { appendFileSync } from "node:fs"

const [command] = process.argv.slice(2)
process.on("uncaughtException",e=>{
  if (process.env.FIXTURE_RECORD) appendFileSync(process.env.FIXTURE_RECORD+".error",e.message)
  process.exit(1)
})
if (command === "login") process.exit(0)
if (command === "models") {
  console.log("example-low\tExample (Low)\nexample-high\tExample (High)")
  process.exit(0)
}
if (command !== "acp") process.exit(1)
const configOptions = [
  {id:"model",currentValue:"example",options:[{value:"example"}]},
  {id:"mode",currentValue:"default",options:[{value:"plan"},{value:"default"}]},
  {id:"thought_level",currentValue:"high",options:[{value:"high"},{value:"low"}]}
]
const send = body => console.log(JSON.stringify({jsonrpc:"2.0",...body}))
let active
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line)
  const {id,method,params:p} = m
  if (process.env.FIXTURE_RECORD) appendFileSync(process.env.FIXTURE_RECORD,JSON.stringify(m,(key,val)=>key==="headers"?[]:val)+"\n")
  const reply = result => send({id,result})
  const update = update => send({method:"session/update",params:{sessionId:"fixture",update}})
  switch(method) {
    case "initialize": reply({protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true},promptCapabilities:{embeddedContext:true,image:true,audio:true}}}); break
    case "session/load":
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"STALE_OUTPUT"}})
      reply({configOptions}); break
    case "session/new":
      if(process.env.FIXTURE_RECORD){
        const endpoint=p.mcpServers[0]
        if(!endpoint) throw Error("No connected MCP tools")
        async function rpc(method,params){
          const res=await fetch(endpoint.url,{method:"POST",headers:{Authorization:endpoint.headers[0].value,"Content-Type":"application/json"},
            body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})
          return (await res.json()).result
        }
        const list=await rpc("tools/list",{})
        if(!list.tools.some(t=>t.name==="example_check")) throw Error("test MCP missing")
        const result=await rpc("tools/call",{name:"example_check",arguments:{}})
        if(!JSON.stringify(result).includes("NATIVE_MCP_OK")) throw Error("MCP execution failed")
      }
      reply({sessionId:"fixture",configOptions}); break
    case "session/set_config_option":
      configOptions.find(c=>c.id===p.configId).currentValue=p.value
      reply({configOptions}); break
    case "session/prompt":{
      const text = p.prompt[0].text
      if (text==="quota") {send({id,error:{code:-1,message:"quota exhausted"}});break}
      if (text==="wait") break
      if (text==="approve") {
        active=id
        send({id:900,method:"session/request_permission",params:{sessionId:"fixture",toolCall:{title:"Check example"},options:[
          {kind:"allow_always",optionId:"always"},{kind:"allow_once",optionId:"once"}]}})
        break
      }
      update({sessionUpdate:"tool_call",toolCallId:"call-1",kind:"read",rawInput:{Path:"fixture.md"},title:"Read example"})
      update({sessionUpdate:"tool_call_update",toolCallId:"call-1",status:"completed",rawOutput:"fixture contents"})
      for(const word of ["ACP","_OK"]) update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:word}})
      reply({stopReason:"end_turn",usage:{inputTokens:5,outputTokens:3}})
      break
    }
    default:
      if (id===900) {
        const result=m.result.outcome
        update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:result.optionId || result.outcome}})
        send({id:active,result:{stopReason:"end_turn"}})
      }
  }
}
