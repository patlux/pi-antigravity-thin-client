import { AcpRequestTimeoutError, AcpRpcError } from "../acp/process-manager.ts";

// Closed vocabulary only: never copy an ACP error message, tool data or an arbitrary error name.
type Phase = "session/new" | "session/resume" | "session/prompt" | "connection" | "history";
type Outcome = "ok" | "cancelled" | "timeout" | "RPC error" | "request error" | "disconnected" |
	"inactivity timeout" | "network failure" | "backend error" | "refused" | "permission declined" |
	"missing metadata" | "checkpoint lost" | "no verifiable checkpoint" | "resume unsupported" |
	"later user prompts" | "replay refused";
interface Event {
	phase: Phase;
	outcome: Outcome;
	at: number;
	elapsed?: number;
}

function describe(event: Event): string {
	const duration = event.elapsed === undefined ? "" : ` · ${event.elapsed} ms`;
	return `${new Date(event.at).toLocaleTimeString()} · ${event.phase} · ${event.outcome}${duration}`;
}

/** A bounded process-local record of technical events, independent of opt-in full tracing. */
export class SessionDiagnostics {
	private readonly events = new Map<string, Event[]>();

	record(session: string, phase: Phase, outcome: Outcome, elapsed?: number): void {
		const list = this.events.get(session) ?? [];
		list.unshift({ phase, outcome, at: Date.now(), elapsed });
		if (list.length > 32) list.pop();
		this.events.delete(session);
		this.events.set(session, list);
		if (this.events.size > 8) {
			const oldest = this.events.keys().next().value;
			if (oldest !== undefined) this.events.delete(oldest);
		}
	}

	async measure<T>(session: string, phase: "session/new" | "session/resume", signal: AbortSignal | undefined, request: () => Promise<T>): Promise<T> {
		const start = Date.now();
		try {
			const result = await request();
			this.record(session, phase, "ok", Date.now() - start);
			return result;
		} catch (error) {
			this.record(session, phase, signal?.aborted ? "cancelled" : this.category(error), Date.now() - start);
			throw error;
		}
	}

	category(error: unknown): Outcome {
		if (error instanceof AcpRequestTimeoutError) return "timeout";
		if (error instanceof AcpRpcError) return "RPC error";
		return "request error";
	}

	lines(session: string): string[] {
		return (this.events.get(session) ?? []).map(describe);
	}

	lastError(session: string): string | undefined {
		const latest = this.events.get(session)?.find((e) => e.outcome !== "ok" && e.outcome !== "cancelled");
		return latest && describe(latest);
	}
}
