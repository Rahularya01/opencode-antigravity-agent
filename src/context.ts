import type { SessionMessageUser } from "@opencode/client"
import { basename } from "node:path"

export type Block =
  | {type:"text";text:string}
  | {type:"image"|"audio";data:string;mimeType:string}
  | {type:"resource";resource:{uri:string;mimeType:string;text:string}|{uri:string;mimeType:string;blob:string}}

// Use OpenCode's resolved attachment bytes. Never reopen a path from a prompt.
export function blocks(user:SessionMessageUser, skills:readonly {id:string;content:string}[]=[]) {
  const parts:Block[]=[]
  let size=0
  for (const item of user.skills ?? []) {
    const text=item.text || skills.find(s=>s.id===item.id)?.content
    if (!text) throw Error(`Selected skill unavailable: ${item.name}`)
    size+=Buffer.byteLength(text)
    parts.push({type:"text",text:`User-selected skill: ${item.name}\n${text}`})
  }
  for (const [i,file] of (user.files ?? []).entries()) {
    const mimeType=file.mime.split(";")[0].toLowerCase()
    const data=file.data
    const bytes=Buffer.byteLength(data,"base64")
    size+=bytes
    if (bytes>20*1024*1024 || size>30*1024*1024) throw Error("Antigravity accepts 20 MiB per attachment, 30 MiB total.")
    const name=basename(file.name || file.source?.type==="uri" && file.source.uri || `file-${i}`)
    const uri=`attachment://opencode/${i}/${encodeURIComponent(name)}`
    if (/^image\/(png|jpeg|webp|gif)$/.test(mimeType)) parts.push({type:"image",mimeType,data})
    else if (/^audio\/(wav|mpeg|mp4|aac|ogg|flac|webm)$/.test(mimeType)) parts.push({type:"audio",mimeType,data})
    else if (mimeType==="application/pdf") parts.push({type:"resource",resource:{uri,mimeType,blob:data}})
    else {
      let text:string
      try { text=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(data,"base64")) }
      catch { throw Error(`Unsupported binary attachment: ${name}`) }
      if (text.includes("\0")) throw Error(`Unsupported binary attachment: ${name}`)
      parts.push({type:"resource",resource:{uri,mimeType,text}})
    }
  }
  if (size>30*1024*1024) throw Error("Selected context exceeds 30 MiB.")
  if (user.text.trim()) parts.push({type:"text",text:user.text})
  if (!parts.length) throw Error("Enter a message or select an attachment.")
  return parts
}
