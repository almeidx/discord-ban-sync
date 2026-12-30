import { rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { type WebSocketManager, WebSocketShardEvents, WebSocketShardStatus } from "@discordjs/ws";
import { error } from "./logger.ts";

/** Updates the file at `path` whenever Discord confirms the gateway connection, so that its age shows if the bot is connected. */
export function registerHealthFile(gateway: WebSocketManager, path: string) {
	// A restarted container still has the file of its last run.
	rmSync(path, { force: true });

	const update = async () => {
		try {
			await writeFile(path, new Date().toISOString());
		} catch (error_) {
			error(`Failed to update the health file ${path}`, error_);
		}
	};

	// The first heartbeat comes up to 41 seconds after connecting.
	gateway.on(WebSocketShardEvents.Ready, update);
	gateway.on(WebSocketShardEvents.Resumed, update);
	gateway.on(WebSocketShardEvents.HeartbeatComplete, async () => {
		// Discord also acknowledges heartbeats while the bot has no session and receives no events.
		const statuses = await gateway.fetchStatus();
		if (statuses.every((status) => status === WebSocketShardStatus.Ready)) await update();
	});
}
