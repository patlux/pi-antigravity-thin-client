/** Only recognize agy's leading envelope, never a URL embedded in command output. */
const HEADER = /^The tool's output was truncated due to being too long\. You can find the full output in a file at (file:\/\/[^\r\n]+?\/\.system_generated\/steps\/(\d+)\/output\.txt)\.\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n/;

export function shellPreview(text: string): { url: string; step: string; body: string } | undefined {
	const match = HEADER.exec(text);
	if (match) return { url: match[1], step: match[2], body: text.slice(match[0].length) };
	return undefined;
}
