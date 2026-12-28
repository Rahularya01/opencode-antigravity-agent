import { test, expect } from "bun:test"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { catalog, runTurn, type Turn } from "../src/acp"

const fixture=join(import.meta.dir,"fixture.mjs")
function simulate(changes:Partial<Turn>&{text?:string}={}) {
  const parts:string[]=[]
  const remembered:string[]=[]
  const cancel=new AbortController()
  const request:Turn={
    cwd:process.cwd(),model:"example",prompt:[{type:"text",text:changes.text??"first"}],mode:"plan",effort:"low",
    remember:async id=>{remembered.push(id)},emit:t=>parts.push(t),tool:()=>{},
    permission:async()=>{throw new Error("denied")},signal:cancel.signal,...changes
  }
  const done=runTurn(request,()=>spawn(process.execPath,[fixture,"acp"],{stdio:"pipe"}))
  return {done,cancel,parts,remembered}
}

test("group effort suffixes without rewriting orchestrator names",()=>{
  const list=catalog("Fetching...\nexample-high\tExample (High)\r\nexample-low\tExample (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)")
  expect(list.get("example")).toEqual({name:"Example",efforts:["high","low"]})
  expect(list.get("gemini-pro-orchestrator-neon")?.name).toBe("Orchestrator (Neon)")
})
test("session reload skips replay, streams chunks and reports usage",async()=>{
  const h=simulate({prior:"fixture"})
  expect(await h.done).toEqual({inputTokens:5,outputTokens:3})
  expect(h.remembered).toEqual(["fixture"])
  expect(h.parts).toEqual(["ACP","_OK"])
})
test("failed permission check cancels, never chooses allow-always",async()=>{
  const h=simulate({text:"approve"})
  await h.done
  expect(h.parts).toEqual(["cancelled"])
})
test("permission approval is limited to one action",async()=>{
  const h=simulate({text:"approve",permission:async detail=>{expect(detail).toContain("Check example")}})
  await h.done
  expect(h.parts).toEqual(["once"])
})
test("unknown effort aborts before persisting or sending",async()=>{
  const h=simulate({effort:"unavailable"})
  await expect(h.done).rejects.toThrow("does not offer")
  expect(h.remembered).toHaveLength(0)
})
test("quota error is terminal",async()=>{
  const h=simulate({text:"quota"})
  await expect(h.done).rejects.toThrow("agy usage")
  expect(h.remembered).toHaveLength(1)
})
test("stop aborts a pending turn",async()=>{
  const h=simulate({text:"wait",remember:async()=>{setTimeout(()=>h.cancel.abort(),10)}})
  await expect(h.done).rejects.toThrow("cancelled")
})
