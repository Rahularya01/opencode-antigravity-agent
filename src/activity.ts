import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

export type Activity = {
  toolCallId: string
  name?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: unknown
  args?: unknown
  locations?: {path:string}[]
  rawOutput?: unknown
  content?: {type:string;path?:string;oldText?:string|null;newText?:string;content?:{type:string;text?:string}}[]
}

function clip(value:string, limit=16000) {
  return value.length>limit ? value.slice(0,limit)+"\n… (truncated)" : value
}

export function mcpInvocation(u:Activity) {
  const args=(u.rawInput??u.args) as Record<string,unknown>|undefined
  if (u.name!=="call_mcp_tool" || args?.ServerName!=="opencode" || typeof args.ToolName!=="string") return
  return {name:args.ToolName,input:args.Arguments??{}}
}

// Only use changes supplied by the agent. Never reopen a file to infer its
// old contents or apply a reported patch locally.
export function patchPreview(u:Activity) {
  const chunks:string[]=[]
  for (const item of u.content??[]) {
    if (item.type!=="diff" || !item.path || /[\n\r]/.test(item.path) || typeof item.newText!=="string") continue
    const oldText=item.oldText??""
    if (oldText===item.newText || oldText.length+item.newText.length>1_000_000) continue
    const old=oldText.split(/\r?\n/), next=item.newText.split(/\r?\n/)
    let start=0,end=0
    while (start<Math.min(old.length,next.length) && old[start]===next[start]) start++
    while (end<Math.min(old.length,next.length)-start && old[old.length-1-end]===next[next.length-1-end]) end++
    const lines=item.oldText==null ? [`*** Add File: ${item.path}`,...next.map(s=>"+"+s)] :
      [`*** Update File: ${item.path}`,"@@",
        ...old.slice(Math.max(0,start-2),start).map(s=>" "+s),
        ...old.slice(start,old.length-end).map(s=>"-"+s),
        ...next.slice(start,next.length-end).map(s=>"+"+s),
        ...next.slice(next.length-end,next.length-end+2).map(s=>" "+s)]
    chunks.push(lines.join("\n"))
  }
  if (!chunks.length) return
  return clip(["*** Begin Patch",...chunks,"*** End Patch"].join("\n"))
}

function describe(u:Activity) {
  const raw = u.rawInput ?? u.args
  const args = (raw && typeof raw==="object" && !Array.isArray(raw) ? raw : {}) as Record<string,unknown>
  const field = (...keys:string[]) => {
    for(const k of keys) if(typeof args[k]==="string") return clip(args[k] as string,4096)
  }
  const path = field("Path","path","filePath","AbsolutePath","FilePath","TargetFile","DirectoryPath","SearchPath","SearchDirectory","RootDirectory","Directory") ?? u.locations?.[0]?.path ?? u.content?.find(c=>c.type==="diff")?.path
  const query = field("Query","query","Pattern","pattern","SearchTerm","SearchQuery")
  const command = field("CommandLine","command","Command","cmd")
  const name = (u.name || "").replace(/([a-z])([A-Z])/g,"$1_$2").toLowerCase().replace(/[^\w-]/g,"_")
  const invocation=mcpInvocation(u)
  if (invocation && /^[\w-]+$/.test(invocation.name)) return {name:invocation.name,input:{title:u.title}}
  const mcp=/^(?:mcp_+)?opencode_+([\w-]+)$/.exec(name)
  if (mcp) return {name:mcp[1],input:{title:u.title}}
  if (/^(list_dir|list_directory|list_files|ls)$/.test(name))
    return {name:"read",input:{path}}
  if (/^(find_by_name|glob|find_files)$/.test(name))
    return {name:"glob",input:{path,pattern:query ?? field("GlobPattern") ?? "*"}}
  if (/^(invoke_subagent|delegate_to_agent|run_subagent|subagent)$/.test(name))
    return {name:"subagent",input:{agent:field("Agent","AgentName","agent") ?? "Antigravity",description:field("Description","TaskName","Title","description") ?? u.title}}
  if (/^(search_web|web_search|websearch)$/.test(name)) return {name:"websearch",input:{query}}
  if (/^(read_url_content|web_fetch|webfetch)$/.test(name) || u.kind==="fetch")
    return {name:"webfetch",input:{url:field("Url","URL","url")}}
  if (/^(grep_search|grep|search_files|search_code)$/.test(name) || u.kind==="search")
    return {name:"grep",input:{pattern:query,path}}
  if (/^(run_command|shell|run_shell_command|execute_command)$/.test(name) || (u.kind==="execute" && command))
    return {name:"shell",input:{command,workdir:field("Cwd","cwd","WorkingDirectory")}}
  if (/^(read|read_file|view_file|view_file_outline)$/.test(name) || (u.kind==="read" && path))
    return {name:"read",input:{path,offset:args.StartLine,limit:typeof args.EndLine==="number" ? args.EndLine-Number(args.StartLine??1)+1 : undefined}}
  if (/^(write_to_file|replace_file_content|multi_replace_file_content|edit_file|write_file)$/.test(name) || u.kind==="edit" || u.content?.some(c=>c.type==="diff"))
    return {name:"patch",input:{path,title:u.title,patchText:patchPreview(u)}}
  // Avoid storing arbitrary MCP arguments, tokens, or encoded media in chat.
  return {name:`antigravity_${(name || u.kind || "action").replace(/[^\w-]/g,"_").slice(0,96)}`,input:{title:u.title,path}}
}

function result(u:Activity) {
  const patch=patchPreview(u)
  if (patch) return patch
  const text = u.content?.filter(c=>c.type==="content" && c.content?.type==="text")
    .map(c=>c.content?.text).join("\n")
  return clip(text || (typeof u.rawOutput==="string" ? u.rawOutput : "") || u.title || u.status || "Completed")
}

export function activityStream(push:(part:LanguageModelV3StreamPart)=>void) {
  const calls = new Map<string,{name:string;done:boolean;output?:string;patch?:string}>()
  let serial=0
  let textID=""
  function endText() {
    if (textID) push({type:"text-end",id:textID})
    textID=""
  }
  function tool(u:Activity) {
    const toolCallId=u.toolCallId
    if (!toolCallId) return
    let call=calls.get(toolCallId)
    if (call?.done) return
    endText()
    if (!call) {
      const {name,input}=describe(u)
      call={name,done:false}
      calls.set(toolCallId,call)
      // This flag keeps the OpenCode runner from dispatching a local tool.
      push({type:"tool-call",toolCallId,toolName:name,input:JSON.stringify(input),providerExecuted:true})
    }
    if (u.content?.some(c=>c.type==="diff")) call.patch=patchPreview(u)
    if (u.content?.length || typeof u.rawOutput==="string") call.output=result(u)
    if (!["completed","failed","cancelled","canceled"].includes(u.status ?? "")) return
    call.done=true
    push({type:"tool-result",toolCallId,toolName:call.name,result:call.patch || call.output || result(u),isError:u.status!=="completed"})
  }
  return {
    tool,
    text(delta:string) {
      if (!delta) return
      if (!textID) {
        textID=`reply-${++serial}`
        push({type:"text-start",id:textID})
      }
      push({type:"text-delta",id:textID,delta})
    },
    finish() {
      endText()
      for (const [toolCallId,c] of calls) if (!c.done)
        tool({toolCallId,status:"failed",rawOutput:"Antigravity ended the turn without reporting a result."})
    }
  }
}
