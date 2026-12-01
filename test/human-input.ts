import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

function isStubContext(value: object): value is ExtensionContext {
	return "hasUI" in value && "cwd" in value;
}

/**
 * Minimal interactive context: the coordinator reads `hasUI`, `cwd` and the status bar.
 * `extra` adds stubbed members such as `sessionManager`.
 */
export function interactiveContext(cwd: string, extra: object = {}): ExtensionContext {
	const stub = { ...extra, hasUI: true, cwd, ui: { setStatus() {} } };
	if (!isStubContext(stub)) {
		throw new Error("stub context lacks hasUI/cwd");
	}
	return stub;
}

function isStubToolContext(value: object): value is ExtensionToolContext {
	return "hasUI" in value && "cwd" in value;
}

/** Same stub for mirror tool `execute()`, which takes a tool context. */
export function interactiveToolContext(cwd: string): ExtensionToolContext {
	const stub = { hasUI: true, cwd, ui: { setStatus() {} } };
	if (!isStubToolContext(stub)) {
		throw new Error("stub context lacks hasUI/cwd");
	}
	return stub;
}
