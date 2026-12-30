import { setTimeout as sleep } from "node:timers/promises";
import { finishSyncing, warnIncompleteJobs } from "./liveSync.ts";
import { info } from "./logger.ts";

// Docker and PM2 are configured to kill the bot after 30 seconds.
const MAX_WAIT_MS = 25_000;

/** On the signals that ask the bot to stop, finishes the bans and unbans that live sync has begun, then exits. */
export function registerShutdown() {
	let isStopping = false;

	const stop = async (signal: NodeJS.Signals) => {
		// Ctrl+C can reach the process twice, directly and through a package manager.
		if (isStopping) return;
		isStopping = true;

		info(`Received ${signal}, stopping`);
		// The gateway stays connected, so bans and unbans made in the meantime are synced as well.
		await Promise.race([finishSyncing(), sleep(MAX_WAIT_MS)]);
		warnIncompleteJobs();
		// If the logs are read slowly, exiting right away would lose the warnings that are still buffered.
		const { promise: flushed, resolve } = Promise.withResolvers<unknown>();
		process.stderr.write("", resolve);
		await flushed;
		process.exit(0);
	};

	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}
