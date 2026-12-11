import {expect,it} from "vitest";
import {estimateContextMessages} from "../../src/context/budget.ts";
import {createOutputPayloadCheck} from "../../src/context/output-dispatch.ts";
import {selectWithReferenceCatalog} from "../../src/context/reference-catalog.ts";
import {processToolOutputs,hasValidToolPairing} from "../../src/context/tool-output.ts";
import type {ContextMessage} from "../../src/context/contracts.ts";

const ref="v1:"+"a".repeat(64);
const raw="never-copy-raw ".repeat(500);
const user=(content:string):ContextMessage=>({role:"user",content,timestamp:1});
const result={role:"toolResult" as const,toolCallId:"call",toolName:"read",content:[{type:"text" as const,text:raw}],isError:false,timestamp:3};
const call={role:"assistant",api:"openai-completions",model:"test",provider:"test",stopReason:"toolUse",content:[{type:"toolCall",id:"call",name:"read",arguments:{}}],timestamp:2} as ContextMessage;
const stored=[{reference:ref,entryId:"entry",message:result,text:raw}];
const prepared=(registered=true)=>processToolOutputs([user("older"),call,result,user("active "+"z".repeat(2500))],{config:{enabled:true,maximumTextCharacters:1200,offload:true},stored:registered?stored:[],taskId:"task",channel:"tool"});
const opts={budget:{maximumEstimatedTokens:900,reserveEstimatedTokens:0,recentMessagesToKeep:1}};
it("replaces an eligible protected pair with a bounded authorized Catalog and guards the actual payload",()=>{
 const view=prepared();
 const {selection,protections}=selectWithReferenceCatalog(view,opts,0,{maxEntries:2,maxCharacters:400});
 const catalog=selection.messages.find(m=>m.role==="custom"&&m.customType==="pi-enhanced-context-reference-catalog");
 expect(catalog?.content).toContain(ref);
 expect(catalog?.content).not.toContain("never-copy-raw");
 expect(selection.messages.some(m=>m.role==="toolResult")).toBe(false);
 expect(hasValidToolPairing(selection.messages)).toBe(true);
 expect(estimateContextMessages(selection.messages)).toBeLessThanOrEqual(900);
 const check=createOutputPayloadCheck(protections,selection.messages);
 const payload={messages:[{role:"user",content:catalog?.content}],tools:[{type:"function",function:{name:"enhanced_context_restore"}}]};
 expect(()=>check(payload,"openai-completions")).not.toThrow();
 expect(()=>check({...payload,messages:[]},"openai-completions")).toThrow();
 expect(()=>check({...payload,tools:[]},"openai-completions")).toThrow();
});
it("keeps the original discovery when the Catalog is full or has no trusted source",()=>{
 const view=prepared();
 const blocked=selectWithReferenceCatalog(view,opts,0,{maxEntries:1,maxCharacters:30});
 expect(blocked.selection.messages.some(m=>m.role==="toolResult")).toBe(true);
 const absent=selectWithReferenceCatalog(prepared(false),opts,0,{maxEntries:2,maxCharacters:400});
 expect(absent.protections).toEqual([]);
});

it("discovers from the authorized registry when a prior Session compaction omitted the pair",()=>{
 const view=processToolOutputs([user("remaining request")],{config:{enabled:true,offload:true,maximumTextCharacters:1200}});
 const pair=selectWithReferenceCatalog(view,opts,0,{maxEntries:2,maxCharacters:400,taskId:"task",taskRevision:7,historical:stored});
 expect(pair.protections).toMatchObject([{reference:ref,taskRevision:7,taskId:"task"}]);
 expect(pair.selection.messages.some(m=>m.role==="custom"&&String(m.content).includes(ref))).toBe(true);
 expect(pair.selection.messages.at(-1)).toBe(view.messages[0]);
 const unbound=selectWithReferenceCatalog(view,opts,0,{maxEntries:2,maxCharacters:400,historical:stored});
 expect(unbound.selection.messages).toEqual(view.messages);
});
