import {createInterface} from "node:readline"
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line)
  if (m.id==null) continue
  const result=m.method==="initialize" ? {
    protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"example",version:"1.0.0"}
  } : m.method==="tools/list" ? {tools:[{
    name:"check",description:"Check local fixture",inputSchema:{type:"object",properties:{},additionalProperties:false}
  }]} : m.method==="tools/call" ? {content:[{type:"text",text:"NATIVE_MCP_OK"}]} : {}
  console.log(JSON.stringify({id:m.id,jsonrpc:"2.0",result}))
}
