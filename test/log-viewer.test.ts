import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "node:test";
import { DEFAULT_BRIDGE_CONFIG, resolveAgyAppDataDir } from "../src/config.ts";
import { readConversationLog } from "../src/ui/log-viewer.ts";
import { shellPreview } from "../src/tools/shell-preview.ts";

it("opens only regular output files in the right conversation and strips terminal control sequences", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-"));
	const config = { ...DEFAULT_BRIDGE_CONFIG, geminiDir: root };
	const dir = path.join(resolveAgyAppDataDir(config), "brain", "one", ".system_generated", "steps", "42");
	try {
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "output.txt");
		const url = pathToFileURL(file).href;
		const envelope = "The tool's output was truncated due to being too long. You can find the full output in a file at " + url +
			".\n\nHere is a preview with the middle of the output truncated:\npreview";
		const ref = shellPreview(envelope);
		assert.ok(ref);
		assert.equal(ref.step, "42");
		assert.equal(ref.body, "preview");
		assert.equal(shellPreview("Command output:\n" + envelope), undefined);
		assert.equal(readConversationLog(config, "one", ref), undefined);
		fs.writeFileSync(file, "\x1b[31mred\x1b[0m\r\n");
		assert.equal(readConversationLog(config, "one", ref), "red\n");
		assert.equal(readConversationLog(config, "two", ref), undefined);
		assert.equal(readConversationLog(config, "..", ref), undefined);
		assert.equal(readConversationLog(config, "one", { step: "42", url: pathToFileURL(root).href }), undefined);
		assert.equal(readConversationLog(config, "one", { task: "../42" }), undefined);
		const tasks = path.resolve(dir, "../../tasks");
		fs.mkdirSync(tasks);
		fs.writeFileSync(path.join(tasks, "task-7.log"), "prefix" + "x".repeat(1024 * 1024) + "end");
		const tail = readConversationLog(config, "one", { task: "task-7" });
		assert.ok(tail?.startsWith("[Showing the last 1 MiB]\nx"));
		assert.ok(tail?.endsWith("end"));
		fs.renameSync(file, file + ".old");
		fs.linkSync(file + ".old", file);
		assert.equal(readConversationLog(config, "one", ref), undefined);
		if (process.platform !== "win32") {
			fs.unlinkSync(file);
			fs.symlinkSync(file + ".old", file);
			assert.equal(readConversationLog(config, "one", ref), undefined);
		}
	} finally {
		fs.rmSync(root, { force: true, recursive: true });
	}
});
