import {expect,it} from "vitest";
import {writeFileSync} from "node:fs";
import {performance} from "node:perf_hooks";
import {selectWithReferenceCatalog} from "../../src/context/reference-catalog.ts";
import {estimateContextMessages} from "../../src/context/budget.ts";
import type {ContextMessage,ToolOutputState} from "../../src/context/contracts.ts";
import {hasValidToolPairing} from "../../src/context/tool-output.ts";

it("bounds the Catalog and records controlled Selection cost over three transcript scales",()=>{
 const measurements=[];
 for(const n of [100,1000,10000]){
  for(const compact of [false,true]){
   const messages:ContextMessage[]=[];
   const states=new Map<ContextMessage,ToolOutputState>();
   for(let i=0;i<n;i++){
    const toolCallId="call-"+i;
    messages.push({role:"user",content:"Prior task turn "+i,timestamp:i*3});
    messages.push({role:"assistant",api:"openai-completions",model:"stub",provider:"stub",stopReason:"toolUse",content:[{
     type:"toolCall",id:toolCallId,name:"read",arguments:{},
    }],timestamp:i*3+1} as ContextMessage);
    const reference="v1:"+i.toString(16).padStart(64,"0");
    const result:ContextMessage={role:"toolResult",toolCallId,toolName:"read",content:[{type:"text",text:"Authorized preview. "+reference+" ".repeat(520)}],timestamp:i*3+2,isError:false};
    messages.push(result);
    states.set(result,{representation:"offloaded",retention:"recoverable",recoveryAvailable:true,catalogEligible:true,originalCharacters:16384,
     protection:{toolCallId,toolName:"read",entryId:"entry-"+i,taskId:"task",reference,textDigest:"synthetic"}});
   }
   messages.push({role:"user",content:"Current task constraints",timestamp:n*3+1});
   const prepared={messages,states,truncated:0};
   const before=estimateContextMessages(messages);
   for(const maxEntries of [2,8]){
    const options={compact,budget:{maximumEstimatedTokens:before-100,reserveEstimatedTokens:0,recentMessagesToKeep:1}};
    for(const mode of ["v23","v24"] as const){
     const samples:number[]=[];
     let observed:ReturnType<typeof selectWithReferenceCatalog>|undefined;
     const heapBefore=process.memoryUsage().heapUsed;
     for(let i=0;i<11;i++){
      const start=performance.now();
      observed=selectWithReferenceCatalog(prepared,options,before,mode==="v24"?{maxEntries,maxCharacters:1100}:undefined);
      const elapsed=performance.now()-start;
      if(i>=3)samples.push(elapsed);
     }
     const r=observed!;
     expect(r.protections.length).toBeLessThanOrEqual(maxEntries);
     expect(hasValidToolPairing(r.selection.messages)).toBe(true);
     const catalog=r.selection.messages.find(m=>m.role==="custom"&&m.customType==="pi-enhanced-context-reference-catalog");
     const wireCharacters=catalog&&typeof catalog.content==="string"?catalog.content.length:0;
     expect(wireCharacters).toBeLessThanOrEqual(1100);
     if(mode==="v24") {
      if(catalog)expect(r.selection.afterEstimatedTokens).toBeLessThanOrEqual(options.budget.maximumEstimatedTokens);
      expect(r.selection.messages.at(-1)).toBe(messages.at(-1));
     }
     samples.sort((a,b)=>a-b);
     measurements.push({historyToolGroups:n,compact,maxEntries,mode,
      p50Ms:samples[Math.ceil(samples.length*0.50)-1],p95Ms:samples[Math.ceil(samples.length*0.95)-1],
      immediateHeapDelta:process.memoryUsage().heapUsed-heapBefore,
      estimatedTokens:r.selection.afterEstimatedTokens,removedMessages:r.selection.removedMessages,
      removedToolGroups:n-r.selection.messages.filter(m=>m.role==="toolResult").length,
      catalogCharacters:wireCharacters,catalogItems:r.protections.length,contextMessages:messages.length,
      fullSessionHistoryReads:0,sampleCount:samples.length});
    }
   }
  }
 }
 expect(measurements.some(x=>x.mode==="v24"&&x.catalogItems>0&&x.removedToolGroups>0)).toBe(true);
 if(process.env.PI_CTX_CATALOG_BENCH) writeFileSync(process.env.PI_CTX_CATALOG_BENCH,JSON.stringify(measurements,null,2));
},90000);
