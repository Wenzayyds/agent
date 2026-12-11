import {expect,it} from "vitest";
import {planPeriodicMemory,PERIODIC_MEMORY_ENTRY} from "../../src/context/periodic-memory.ts";
const task={taskId:"t",sessionId:"s",branchLeafId:null,goal:"fix parser",status:"running" as const,steps:[]};
const turn=(id:string)=>({type:"message",id,message:{role:"assistant"}} as const);
const opts={task,sessionId:"s",periodRounds:2,cooldownRounds:1,branch:[turn("1"),{type:"message",id:"a",message:{role:"toolResult"}},turn("2"),{type:"message",id:"b",message:{role:"toolResult"}}]};
it("resumes on branch without repeating the same query and stops while paused",()=>{
 const plan=planPeriodicMemory(opts)!;
 expect(plan.query).toContain("fix parser");
 const branch=[...opts.branch,{type:"custom",id:"r",customType:PERIODIC_MEMORY_ENTRY,data:plan.record},turn("3"),{type:"message",id:"c",message:{role:"toolResult"}},turn("4")];
 expect(planPeriodicMemory({...opts,branch})).toBeUndefined();
 expect(planPeriodicMemory({...opts,task:{...task,status:"paused"}})).toBeUndefined();
 expect(planPeriodicMemory({...opts,branch,task:{...task,status:"verifying"}})?.record.trigger).toBe("transition");
});

it.each(["paused","cancelled","completed","failed","budget_exhausted","blocked"] as const)("stops %s task",status=>{
	expect(planPeriodicMemory({...opts,task:{...task,status}})).toBeUndefined();
});

it("counts one round for parallel tool results and only work after the task binding",()=>{
	const branch=[...opts.branch,{type:"custom",id:"bind"},turn("3"),{type:"message",id:"x",message:{role:"toolResult",toolName:"read"}},{type:"message",id:"y",message:{role:"toolResult",toolName:"read"}}];
	expect(planPeriodicMemory({...opts,branch,task:{...task,branchLeafId:"bind"}})).toBeUndefined();
	const next=planPeriodicMemory({...opts,branch:[...branch,turn("4"),{type:"message",id:"z",message:{role:"toolResult",toolName:"edit",isError:true}}],task:{...task,branchLeafId:"bind"}});
	expect(next?.query).toContain("edit failed");
});

it("retains revision keys, the spent attempt and cooldown across a recovered task transition",()=>{
	const initial=planPeriodicMemory(opts)!;
	const start={type:"custom",id:"start",customType:PERIODIC_MEMORY_ENTRY,data:initial.record};
	const done={...start,id:"end",data:{...initial.record,recordIds:["row@2"]}};
	const branch=[...opts.branch,start,done];
	const verifying={...task,status:"verifying" as const};
	expect(planPeriodicMemory({...opts,branch,task:verifying})).toBeUndefined();
	const after=[...branch,turn("3"),{type:"message",id:"r3",message:{role:"toolResult"}}];
	expect(planPeriodicMemory({...opts,branch:after,task:verifying})?.priorRecordIds).toEqual(["row@2"]);
	expect(planPeriodicMemory({...opts,branch:after,task:verifying,maximumQueries:1})).toBeUndefined();
});
