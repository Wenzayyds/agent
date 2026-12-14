import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect,it } from "vitest";
import { runMultiLocal } from "../../src/multi-local/coordinator.ts";
import { close,dockerImageAvailable,sandboxConfigForTesting,startStubProvider,textSse,toolCallSse } from "../fixtures/runner-support.ts";

const image=process.env.PI_TEST_PYTEST_IMAGE ?? "sha256:309133b814f07b1ec715984cdaf5c35f26cf1e0500bc85732442b69af5ca753f";
it.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))("resumes exactly one rejected proposal, reads it, then diagnoses only the current frozen suite",async()=>{
 const root=mkdtempSync(join(realpathSync.native(tmpdir()),"ma-stage-"));
 const workspace=join(root,"work"),agentDir=join(root,"agent");
 mkdirSync(workspace);mkdirSync(agentDir);
 writeFileSync(join(workspace,"calc.py"),"def advance(value):\n    return value\n");
 const rejected=JSON.stringify({kind:"draft",draft:{criteria:[],cases:[]},marker:"archived-only"});
 const source="from calc import advance\n\ndef test_advance_zero():\n    assert advance(0) == 1\n";
 const fixed=JSON.stringify({kind:"generated",source});
 const messages: string[]=[];
 const edit=(oldText:string,newText:string)=>toolCallSse("edit",{path:"calc.py",edits:[{oldText,newText}]},70+oldText.length,24);
 const stub=await startStubProvider((body,res)=>{
  const whole=JSON.stringify(body.messages);
  messages.push(whole);
  const revisionPath=/pi_task_[\w-]+\/draft_1_[a-f0-9]{64}\.txt/.exec(whole)?.[0];
  const responses=[textSse(rejected,70,24),toolCallSse("read",{path:revisionPath??"missing",offset:1,limit:5},70,24),textSse(fixed,70,24),edit("return value","return value + 2"),textSse("first patch",70,24),textSse(JSON.stringify({cause:"implementation",recommendation:"inspect-implementation",file:"calc.py"}),70,24),edit("return value + 2","return value + 1"),textSse("fixed",70,24)];
  res.writeHead(200,{"Content-Type":"text/event-stream"}).end(responses[messages.length-1]??textSse("unexpected",70,24));
 });
 try {
  const options={candidateStandard90k:true as const,testContext:true as const,agentDir,sandbox:sandboxConfigForTesting({workspace,runId:randomUUID(),containerOwner:randomUUID()}),pytest:{image,files:["calc.py"],tests:[]},provider:{baseUrl:stub.url,apiKey:"mock-upstream-key",modelId:"deepseek-flash",pricing:{inputUsdPerMillion:.3,outputUsdPerMillion:1.2}}};
  const task={goal:"Advance each value by one",testSource:"generated",intent:"bug",editFiles:["calc.py"],diagnose:true};
  const child=fork(fileURLToPath(new URL("../fixtures/multi-local-child.ts",import.meta.url)),[JSON.stringify(options),JSON.stringify(task),"revision_input_saved"],{execArgv:["--experimental-strip-types"],stdio:["ignore","ignore","inherit","ipc"]});
  const exit=once(child,"exit");
  const [receipt]=await Promise.race([once(child,"message"),exit.then(()=>{throw Error("missing checkpoint");})]);
  expect((await exit)[0]).toBe(79);
  const resumed=await runMultiLocal({...options,testContext:undefined},{resume:receipt.taskId});
  expect(resumed.state.phase,resumed.state.reason).toBe("completed");
  expect(resumed.budget?.requestsCompleted).toBe(8);
  expect(messages[1]).not.toContain("archived-only");
  expect(messages[2]).toContain("archived-only");
  expect(messages[5]).toContain("criteriaVersion");
  expect(messages[5]).toContain(task.goal);
  expect(resumed.state.preparation?.suite?.files.at(-1)?.content).toBe(source);
  expect(messages[5]).toContain("failed");
  expect(messages[5]).not.toContain("archived-only");
  expect(resumed.state.preparation?.suite?.frozen).toBe(true);
 } finally {await close(stub.server);rmSync(root,{recursive:true,force:true});}
},90000);

it.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"Coordinator revises a supplement without spending a third baseline",
	async () => {
		const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma-supplement-"));
		const workspace = join(root, "work"), agentDir = join(root, "agent");
		mkdirSync(workspace);
		mkdirSync(agentDir);
		writeFileSync(join(workspace, "calc.py"), "def advance(n): return n\n");
		writeFileSync(join(workspace, "test_calc.py"), "from calc import advance\ndef test_positive(): assert advance(1)>0\n");
		const messages: string[] = [];
		const replies = [
			textSse("```python\nfrom calc import advance\ndef test_value(): assert advance(0) != 0\n```", 70, 25),
			textSse("```python\nfrom calc import advance\ndef test_value(): assert advance(0) == 1\n```", 72, 25),
			toolCallSse("edit", {path:"calc.py", edits:[{oldText:"return n", newText:"return n + 1"}]}, 80, 25),
			textSse("Fixed", 75, 5),
		];
		const stub = await startStubProvider((body, response) => {
			messages.push(JSON.stringify(body.messages));
			response.writeHead(200, {"Content-Type":"text/event-stream"}).end(replies[messages.length-1] ?? textSse("Stop", 50, 5));
		});
		try {
			const result = await runMultiLocal({
				candidateStandard90k: true, testContext: true, agentDir,
				sandbox: sandboxConfigForTesting({workspace, runId: randomUUID(), containerOwner: randomUUID()}),
				pytest: {image, files:["calc.py", "test_calc.py"], tests:[]},
				provider: {baseUrl:stub.url,apiKey:"mock-upstream-key",modelId:"deepseek-flash",pricing:{inputUsdPerMillion:0.3,outputUsdPerMillion:1.2}},
			}, {goal:"Advance each value by one",testSource:"auto",intent:"bug",editFiles:["calc.py"],diagnose:true});
			expect(result.state.phase, result.state.reason).toBe("completed");
			expect(result.state.preparation).toMatchObject({attempt:2, runs:2, suite:{version:2, frozen:true}});
			expect(result.state.preparation?.suite?.passToPass).toContain("test_calc.py::test_positive");
			expect(result.state.report?.receipt).toMatchObject({status:"passed", passed:2});
			expect(messages[1]).toContain("MA4_GENERATED_SOURCE_REJECTED");
			expect(result.budget?.requestsCompleted).toBe(4);
		} finally {
			await close(stub.server);
			rmSync(root, {recursive:true, force:true});
		}
	}, 90000,
);
