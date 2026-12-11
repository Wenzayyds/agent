import { expect, it } from "vitest";
import { assessPytest, comparePytest } from "../../src/ccr/adaptive.ts";
const observation = (failures: Record<string,string>, tests = ["a","b","c"]) => ({complete:true,scope:"suite",tests,failures});
it("distinguishes progress, churn, regression and incomplete execution", () => {
 const prev = observation({a:"sig",b:"sig2"});
 for(const [next, expected] of [
 [observation({a:"sig"}),"improved"], [prev,"stalled"],[observation({a:"sig",b:"sig2",c:"sig"}),"regressed"],
 [observation({a:"sig",c:"sig"}),"mixed"],[observation({a:"sig"},["a"]),"unknown"],
 [{...prev,complete:false},"unknown"],[observation({a:"different",b:"sig2"}),"unknown"],
 [{...prev,scope:"different"},"unknown"]
 ] as const) expect(comparePytest(prev,next)).toBe(expected);
});
it("uses the baseline only for a comparable final verification opportunity", () => {
 const run = {status:"failed",canRunAgain:true,remainingRuns:2,comparison:observation({a:"sig",b:"sig2"})} as const;
 const base=assessPytest({failures:0,failedVersions:[]},run,"base","suite",false);
 expect(base.state.failures).toBe(0);
 const retry={...run,remainingRuns:1};
 expect(assessPytest(base.state,retry,"edit","suite",true)).toMatchObject({eligible:true,progress:"stalled",reason:"last_verification_opportunity"});
 expect(assessPytest(base.state,{...retry,comparison:observation({a:"sig"})},"edit","suite",true)).toMatchObject({eligible:false,progress:"improved"});
});
it("attributes two failed edits without a pre-edit baseline to repeated_failure", () => {
 const failure = {status:"failed", canRunAgain:true, comparison:observation({a:"same"})} as const;
 const first = assessPytest({failures:0,failedVersions:[]},failure,"first","suite",true);
 expect(assessPytest(first.state,{...failure,remainingRuns:1},"second","suite",true).reason).toBe("repeated_failure");
});
