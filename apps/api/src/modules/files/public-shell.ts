import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";

const css = `
:root{color-scheme:light dark;font:100%/1.55 system-ui,sans-serif;color:CanvasText;background:Canvas}
*{box-sizing:border-box}
body{margin:0;padding:clamp(1rem,5vw,4rem) 1rem}
main{max-width:36rem;margin:auto;padding:clamp(1rem,4vw,2rem);border:1px solid color-mix(in srgb,CanvasText 21%,transparent);border-radius:1rem}
h1{font-size:1.5rem;margin:0 0 .75rem;line-height:1.25}
p{margin:.5rem 0 1rem}
button{font:inherit;font-weight:600;cursor:pointer;min-height:2.75rem;background:CanvasText;color:Canvas;border:1px solid CanvasText;border-radius:.5rem;padding:.5rem 1rem}
button:disabled{opacity:.65;cursor:progress}
button:focus-visible{outline:3px solid Highlight;outline-offset:4px}
ul{list-style:none;margin:0;padding:0}
li{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;padding:.875rem 0;border-top:1px solid color-mix(in srgb,CanvasText 20%,transparent)}
li span{display:grid;flex:1 1 12rem;min-width:0;overflow-wrap:anywhere} small{font-variant-numeric:tabular-nums}
`;
// The fragment exists only in the closure. No URL, executable content or
// markup comes from a file or an API result.
const js = `(()=>{
"use strict";
let token=location.hash.slice(1);
history.replaceState(null,"","/shared-file");
const start=document.querySelector("#start"),list=document.querySelector("#files"),status=document.querySelector("#status");
let busy=false;
function forget(){token="";list.replaceChildren();start.hidden=true;status.textContent="This link is unavailable.";}
function progress(active){busy=active;for(const button of document.querySelectorAll("button")) button.disabled=active;}
async function exchange(item){
 if(busy||!token){if(!token)forget();return;}
 progress(true);
 status.textContent=item?"Preparing download…":"Checking access…";
 try{
  const body=item?{action:"download",token,itemId:item.itemId}:{action:"list",token};
  const response=await fetch("/shared-file/exchange",{method:"POST",mode:"same-origin",credentials:"omit",cache:"no-store",redirect:"error",referrerPolicy:"no-referrer",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  if(!response.ok||!token)throw Error();
  if(item){
   const bytes=await response.blob();
   if(!token||bytes.size!==item.bytes)throw Error();
   const href=URL.createObjectURL(bytes),a=document.createElement("a");
   a.href=href;a.download=item.name;a.rel="noreferrer";document.body.append(a);
   try{a.click();}finally{a.remove();setTimeout(()=>URL.revokeObjectURL(href),1000);}
   status.textContent="Download requested.";
  }else{
   const result=await response.json();
   if(!token||!Array.isArray(result.items)||!result.items.length||result.items.length>25)throw Error();
   start.hidden=true;
   for(const file of result.items){
    const li=document.createElement("li"),text=document.createElement("span"),name=document.createElement("bdi"),size=document.createElement("small"),button=document.createElement("button");
    name.textContent=file.name;
    size.textContent=file.bytes.toLocaleString()+" bytes";
    text.append(name,size);
    button.type="button";button.textContent="Download";
    button.setAttribute("aria-label","Download "+file.name);
    button.addEventListener("click",()=>exchange(file));
    li.append(text,button);list.append(li);
   }
   status.textContent="Choose a file to download.";
  }
 }catch{forget();}
 finally{progress(false);}
}
start.addEventListener("click",()=>exchange(null));
window.addEventListener("pagehide",forget,{once:true});
})();`;
const hash = (source: string) => `'sha256-${createHash("sha256").update(source).digest("base64")}'`;
const csp = `default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; object-src 'none'`;
const shell = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Shared files</title><style>${css}</style></head><body><main><h1>Shared files</h1><p role="status" id="status">Check the files someone shared with you.</p><button type="button" id="start">View shared files</button><ul id="files"></ul></main><script>${js}</script></body></html>`;
export function showPublicShell(reply: FastifyReply) {
  return reply.header("Content-Security-Policy", csp).type("text/html; charset=utf-8").send(shell);
}
