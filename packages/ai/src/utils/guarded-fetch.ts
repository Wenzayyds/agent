import type { FetchFunction, ProviderRequestOptions } from "../types.ts";

/** Check each HTTP attempt immediately before handing it to the transport. */
export function guardedFetch(
	fetch: FetchFunction | undefined,
	beforeSend: ProviderRequestOptions["beforeSend"],
) {
	if (!beforeSend) return fetch;
	return (input: Parameters<FetchFunction>[0], init?: Parameters<FetchFunction>[1]) => {
		if (beforeSend.requiresFinalPayload) {
			if (typeof init?.body !== "string") throw new Error("Protected provider request requires a JSON body");
			let payload: unknown;
			try {
				payload = JSON.parse(init.body);
			} catch {
				throw new Error("Protected provider request requires a JSON body");
			}
			beforeSend(payload);
		} else beforeSend();
		return (fetch ?? globalThis.fetch)(input, { ...init, redirect: "error" });
	};
}
