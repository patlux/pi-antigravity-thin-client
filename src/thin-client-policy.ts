import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { BridgeConfig } from "./config.ts";

/**
 * Local thin-client policy aligned with Google's Antigravity Additional Terms of Service
 * (updated 1 December 2026) and FAQ.
 *
 * Google explicitly permits running the unmodified Antigravity harness through its
 * supported interfaces — including wrapping it with a third-party UI via ACP, calling it
 * as a tool or subagent from another harness, or running it in headless mode — while
 * prohibiting extracting OAuth credentials, modifying or bypassing the runtime, or
 * repurposing the harness as a raw model proxy for an external agent loop or inference
 * backend.
 *
 * This fork therefore pins the bridge to `agy-tools` (Antigravity owns its sign-in,
 * system prompt, tools, agent loop and session history), never bridges Pi's tools, MCP
 * servers, skills or rules, never writes into agy's private conversation databases,
 * never replays Pi's transcript or compaction summaries, never runs stateless auxiliary
 * inference requests (compaction, titles, recaps) and never fabricates prompts when no
 * new user message is present.
 */
export function enforceThinClientPolicy(config: BridgeConfig): BridgeConfig {
	return {
		...config,
		toolMode: "agy-tools",
		bridgePiMcp: false,
		bridgePiSkills: false,
		bridgePiAgentsMd: false,
		enableSqliteFork: false,
	};
}

export class ThinClientPolicyError extends Error {
	constructor(reason: string) {
		super(`Antigravity (thin client): ${reason}`);
		this.name = "ThinClientPolicyError";
	}
}

export const REPLAY_REFUSED =
	"refusing to replay earlier conversation into Antigravity (model switch, compaction, branch navigation or a lost agy session). Start a new Pi session (/new) and select the Antigravity model before the first message.";

export const RESUME_DIVERGED_REFUSED =
	"refusing to continue from this point. The Antigravity conversation got further prompts after it (from a later message on another branch, a forked Pi session or another client), and Antigravity cannot go back without rewriting its history. Continue from the latest message of this conversation, or start a new Pi session (/new).";

// Refusal texts stay outside Pi's retry classifier (no status codes or transport wording)
// so Pi does not schedule useless automatic retries on policy rejections.
export const AUXILIARY_REFUSED =
	"refusing auxiliary request (compaction summary, title, recap or similar). Antigravity is an agent harness, not a raw inference backend.";

export const NO_NEW_PROMPT_REFUSED =
	"refusing a request without a new prompt. Send a message to continue.";

/** User messages after the last assistant message or tool result: the new prompt. */
export function trailingUserMessages(
	messages: readonly (UserMessage | AssistantMessage | ToolResultMessage)[],
): UserMessage[] {
	const trailing: UserMessage[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") break;
		trailing.unshift(message);
	}
	return trailing;
}
