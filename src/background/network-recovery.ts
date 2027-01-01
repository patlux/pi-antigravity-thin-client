import { once } from "node:events";
import timers from "node:timers/promises";
import tls from "node:tls";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/catalog-cache.ts";
import { inspectAntigravityTurnOutcome } from "../session/agy-turn-outcome.ts";
import { type AgySessionAnchor, captureSqliteCheckpoint, type SqliteDbCheckpoint } from "../session/checkpoint-sync.ts";
import { agyHasPendingWork } from "../session/idle-release.ts";
import { NETWORK_ERROR } from "../session/network-error.ts";
import type { TurnCoordinator } from "../session/turn-coordinator.ts";

const WATCH_MS = 30 * 60_000;
const POLL_MS = 30_000;
const STATUS = "agy-network";

interface Interruption {
	piSessionId: string;
	messageId: string;
	agySessionId: string;
	checkpoint: SqliteDbCheckpoint;
	host: string;
}

// A verified handshake, not a Google API request. No HTTP, credentials or user data.
async function reachable(host: string, signal: AbortSignal): Promise<boolean> {
	const socket = tls.connect({ host, servername: host, port: 443, rejectUnauthorized: true });
	try {
		socket.unref();
		await once(socket, "secureConnect", { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
		return socket.authorized;
	} catch {
		return false;
	} finally {
		socket.destroy();
	}
}

/** A one-shot, user-authored follow-up, scoped to one interactive Pi run. */
export class NetworkRecovery {
	private readonly pi: Pick<ExtensionAPI, "sendUserMessage">;
	private readonly coordinator: TurnCoordinator;
	private followUp?: string;
	private pending?: Interruption;
	private watch?: AbortController;

	constructor(pi: Pick<ExtensionAPI, "sendUserMessage">, coordinator: TurnCoordinator) {
		this.pi = pi;
		this.coordinator = coordinator;
	}

	get status(): string {
		if (this.followUp) return this.watch ? "queued, waiting for connectivity" : "queued";
		return this.watch ? "checking connectivity, no message queued" : "not queued";
	}

	command(ctx: ExtensionContext, text: string): void {
		if (text === "--cancel") {
			this.cancel();
			ctx.ui.notify("Antigravity recovery cancelled.", "info");
			return;
		}
		if (
			!text ||
			ctx.mode !== "tui" ||
			ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID ||
			(ctx.isIdle() && !this.watch) ||
			ctx.hasPendingMessages()
		) {
			ctx.ui.notify("Use /agy recover <new message> during an Antigravity run or while waiting for connectivity.", "warning");
			return;
		}
		this.followUp = text;
		ctx.ui.notify("Recovery message queued for this run only. Cancel with /agy recover --cancel.", "info");
	}

	cancel(): void {
		this.followUp = undefined;
		this.pending = undefined;
		this.watch?.abort();
		this.watch = undefined;
	}

	noteFailure(ctx: ExtensionContext, event: TurnEndEvent, anchor: AgySessionAnchor | undefined): void {
		if (
			ctx.mode !== "tui" ||
			event.message.role !== "assistant" ||
			event.message.stopReason !== "error" ||
			event.message.errorMessage !== NETWORK_ERROR ||
			!anchor?.dbCheckpoint
		) return;
		// A banner alone is not proof. Require the exact final step of the anchored turn.
		const { agySessionId, dbCheckpoint: checkpoint } = anchor;
		if (this.coordinator.getLastAgyTurnEndStep(agySessionId) !== checkpoint.steps - 1) return;
		const outcome = inspectAntigravityTurnOutcome({
			config: this.coordinator.config,
			sessionId: agySessionId,
			startStepIdx: checkpoint.steps - 2,
			stopReason: "end_turn",
		});
		if (!outcome?.networkHost) return;
		this.pending = {
			piSessionId: ctx.sessionManager.getSessionId(),
			messageId: event.messageEntryId,
			agySessionId,
			checkpoint,
			host: outcome.networkHost,
		};
	}

	settled(ctx: ExtensionContext, aborted: boolean): void {
		const failure = this.pending;
		this.pending = undefined;
		if (aborted || !failure || !this.isCurrent(ctx, failure)) {
			this.cancel();
			return;
		}
		const controller = new AbortController();
		this.watch = controller;
		const { signal } = controller;
		ctx.ui.setStatus(STATUS, "agy · offline");
		signal.addEventListener("abort", () => ctx.ui.setStatus(STATUS, undefined), { once: true });
		ctx.ui.notify(
			this.followUp
				? "Waiting up to 30 minutes to send your recovery message. Cancel with /agy recover --cancel."
				: "Checking connectivity for up to 30 minutes. Use /agy recover <new message> to queue a follow-up.",
			"info",
		);
		this.wait(ctx, failure, signal).catch(() => {
			if (!signal.aborted) ctx.ui.notify("Recovery stopped. Check the conversation before continuing.", "warning");
		}).finally(() => {
			if (this.watch === controller) this.cancel();
		});
	}

	private isCurrent(ctx: ExtensionContext, failure: Interruption): boolean {
		const session = ctx.sessionManager;
		const boundId = this.coordinator.getTelemetrySnapshot(failure.piSessionId).agySessionId;
		return (
			ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID &&
			ctx.isIdle() &&
			!ctx.hasPendingMessages() &&
			session.getSessionId() === failure.piSessionId &&
			(!boundId || boundId === failure.agySessionId) &&
			!this.coordinator.isAgyTurnActive(failure.agySessionId) &&
			session.getBranch().findLast((entry) => entry.type === "message")?.id === failure.messageId
		);
	}

	private async wait(ctx: ExtensionContext, failure: Interruption, signal: AbortSignal): Promise<void> {
		const deadline = Date.now() + WATCH_MS;
		while (!signal.aborted && Date.now() < deadline) {
			const online = await reachable(failure.host, signal);
			if (signal.aborted) return;
			if (online) {
				const current = await captureSqliteCheckpoint(this.coordinator.config, failure.agySessionId);
				if (signal.aborted) return;
				if (Date.now() >= deadline) break;
				this.onReconnect(ctx, failure, current);
				return;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await timers.setTimeout(Math.min(POLL_MS, remaining), undefined, { signal, ref: false });
		}
		if (!signal.aborted) ctx.ui.notify("Stopped checking connectivity after 30 minutes. No recovery message sent.", "warning");
	}

	private onReconnect(ctx: ExtensionContext, failure: Interruption, current: SqliteDbCheckpoint | undefined): void {
		const { agySessionId, checkpoint } = failure;
		if (
			!this.isCurrent(ctx, failure) ||
			current?.steps !== checkpoint.steps ||
			current.generations !== checkpoint.generations ||
			current.executions !== checkpoint.executions ||
			current.fingerprint !== checkpoint.fingerprint
		) {
			ctx.ui.notify("Could not verify the same conversation state. No recovery message sent.", "warning");
			return;
		}
		const message = this.followUp;
		this.followUp = undefined;
		if (!message) {
			ctx.ui.notify("Google is reachable again. Send a new message to continue. Nothing was resent.", "info");
			return;
		}
		// A failed timer wake can still look like a running turn in the transcript.
		// The checkpoint guards against new turns; check unfinished tasks separately.
		if (agyHasPendingWork(this.coordinator.config, agySessionId, {
			includeDaemons: false,
			includeParkedSwarm: false,
			includeRunningTurns: false,
		})) {
			ctx.ui.notify("Antigravity may still have background work. No recovery message sent.", "warning");
			return;
		}
		this.pi.sendUserMessage(message);
	}
}
