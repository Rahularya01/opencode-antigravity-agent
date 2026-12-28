import { expect,test } from "bun:test"
import { activityStream } from "../src/activity"

test("native cards for hosted tools never ask OpenCode to run them",()=>{
  const parts:any[]=[]
  const stream=activityStream(part=>parts.push(part))
  const examples=[
    ["view_file","read",{Path:"src/example.ts"}],
    ["list_dir","read",{DirectoryPath:"src"}],
    ["find_by_name","glob",{SearchDirectory:"src",Pattern:"*.ts"}],
    ["grep_search","grep",{SearchPath:"src",Query:"function"}],
    ["run_command","shell",{CommandLine:"echo test"}],
    ["replace_file_content","patch",{TargetFile:"sample.md"}],
    ["search_web","websearch",{Query:"OpenCode"}],
    ["read_url_content","webfetch",{Url:"https://example.org"}],
    ["invoke_subagent","subagent",{Description:"Check files"}],
    ["custom","antigravity_custom",{secret:"hidden-value"}]
  ] as const
  for (const [name,expected,rawInput] of examples) {
    stream.tool({toolCallId:name,name,rawInput,status:"in_progress"})
    const call=parts.at(-1)
    expect(call).toMatchObject({type:"tool-call",toolName:expected,providerExecuted:true})
    expect(call.input).not.toContain("hidden-value")
    stream.tool({toolCallId:name,status:"completed",rawOutput:"ok"})
    stream.tool({toolCallId:name,status:"completed",rawOutput:"duplicate"})
    expect(parts.at(-1)).toMatchObject({type:"tool-result",toolName:expected,result:"ok"})
  }
  stream.finish()
  expect(parts.length).toBe(examples.length*2)
})

test("interleaved text and parallel tools keep their order and failure states",()=>{
  const parts:any[]=[]
  const stream=activityStream(part=>parts.push(part))
  stream.text("Before")
  stream.tool({toolCallId:"a",name:"read_file"})
  stream.tool({toolCallId:"b",name:"grep",status:"failed"})
  stream.text("After")
  stream.finish()
  expect(parts.map(p=>p.type)).toEqual([
    "text-start","text-delta","text-end","tool-call","tool-call","tool-result",
    "text-start","text-delta","text-end","tool-result"
  ])
  expect(parts[5]).toMatchObject({toolCallId:"b",isError:true})
  expect(parts[9]).toMatchObject({toolCallId:"a",isError:true})
})
