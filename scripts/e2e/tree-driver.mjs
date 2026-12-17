// Test-only command: use Pi's actual tree navigation without depending on TUI row positions.
export default function treeDriver(pi) {
	pi.registerCommand("goto-test-node", {
		description: "Navigate to a known mock turn",
		async handler(args, ctx) {
			const target = ctx.sessionManager.getEntries().find(e => e.type === "message" &&
				e.message.role === (args.startsWith("reply:") ? "assistant" : "user") &&
				JSON.stringify(e.message.content).includes(args.replace(/^reply:/, "")));
			if (!target) throw new Error("Test node not found");
			const result = await ctx.navigateTree(target.id, { summarize: false });
			if (result.cancelled) throw new Error("Test navigation cancelled");
			ctx.ui.setEditorText("");
			ctx.ui.notify(`Navigated: ${args}`, "info");
		},
	});
}
