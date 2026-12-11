import type { EventBus, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEvidenceJudge, EvidenceJudgeError, type EvidenceModelOptions } from "../memory/evidence-judge.ts";

export type SessionEvidenceFactory = (options: EvidenceModelOptions, check?: () => void) => ReturnType<typeof createEvidenceJudge>;
type Open = (ctx: ExtensionContext, model: string, endpoint: string, check: () => void) => Promise<{
	options: Pick<EvidenceModelOptions, "endpoint" | "gateway">;
	release(): void;
}>;
const channel = "pi-enhanced:session-evidence-budget";

export function registerSessionEvidenceBudget(events: EventBus, open: Open): void {
	events.on(channel, (claim) => {
		if (typeof claim === "function") claim((ctx: ExtensionContext) => managedFactory(ctx, open));
	});
}

export function sessionEvidenceJudgeFactory(events: EventBus, ctx: ExtensionContext): SessionEvidenceFactory {
	let factory: SessionEvidenceFactory | undefined;
	events.emit(channel, (bind: (ctx: ExtensionContext) => SessionEvidenceFactory) => { factory = bind(ctx); });
	return factory ?? managedFactory(ctx);
}

function managedFactory(ctx: ExtensionContext, open?: Open): SessionEvidenceFactory {
	return (options, check) => {
		async function run<T>(invoke: (judge: ReturnType<typeof createEvidenceJudge>) => Promise<T>): Promise<T> {
			if (!open || !check) throw new EvidenceJudgeError("unavailable");
			check();
			const permit = await open(ctx, options.model, options.endpoint, check);
			try {
				check();
				return await invoke(createEvidenceJudge({ ...options, ...permit.options }));
			} finally {
				permit.release();
			}
		}
		return {
			understand: (query, signal) => run(judge => judge.understand(query, signal)),
			judge: (plan, rows, signal) => run(judge => judge.judge(plan, rows, signal)),
		};
	};
}
