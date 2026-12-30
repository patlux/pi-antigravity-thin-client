export const NETWORK_BANNER = "There was a network issue connecting to the server, please try again.";
export const NETWORK_ERROR = "Antigravity could not reach Google. This turn stopped. Your prompt was not resent.";

// Only a failed connection *before* a generation request qualifies. Never take
// an arbitrary probe destination from a log, tool output or assistant text.
const GENERATION_DIAL = /request failed: Post "https:\/\/((?:daily-)?cloudcode-pa\.googleapis\.com)\/v1internal:streamGenerateContent(?:\?alt=sse)?": dial tcp(?:4|6)?[^\r\n"]{0,240}?\b(?:no such host|network is unreachable|no route to host|i\/o timeout|temporary failure in name resolution)\b/i;

export function failedGenerationHost(payload: string): string | undefined {
	return GENERATION_DIAL.exec(payload)?.[1].toLowerCase();
}
