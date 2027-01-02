import { createBot } from "@almeidx/discore";
import { Client, GatewayIntentBits } from "@discordjs/core";
import { REST } from "@discordjs/rest";
import { WebSocketManager } from "@discordjs/ws";
import { backfillStatusCommand, createBackfillBansCommand } from "./backfill.ts";
import { hooks } from "./commands.ts";
import { DISCORD_TOKEN, HEALTH_FILE } from "./config.ts";
import { createEvents } from "./events.ts";
import { registerHealthFile } from "./health.ts";
import { error } from "./logger.ts";
import { pingCommand } from "./ping.ts";
import { registerShutdown } from "./shutdown.ts";

process.on("unhandledRejection", (reason) => {
	error("Unhandled promise rejection", reason);
});

process.on("uncaughtException", (error_) => {
	error("Uncaught exception, exiting", error_);
	process.exit(1);
});

registerShutdown();

const BULK_BAN_ROUTE = "/guilds/:id/bulk-ban";

const rest = new REST({
	// Without a proper answer, Discord may still be banning the users, so the backfill goes on with others instead.
	retryBackoff: (route) => (route === BULK_BAN_ROUTE ? null : 0),
	// Discord can take longer than the default of 15 seconds for a bulk ban.
	timeout: (route) => (route === BULK_BAN_ROUTE ? 120_000 : 15_000),
}).setToken(DISCORD_TOKEN);
const gateway = new WebSocketManager({
	intents:
		GatewayIntentBits.Guilds | // GUILD_CREATE, GUILD_DELETE, GUILD_UPDATE, GUILD_ROLE_*
		GatewayIntentBits.GuildModeration, // GUILD_AUDIT_LOG_ENTRY_CREATE
	token: DISCORD_TOKEN,
});

if (HEALTH_FILE) registerHealthFile(gateway, HEALTH_FILE);

// Only the backfill needs it, to look up members through the gateway, which discore cannot do.
const client = new Client({ gateway, rest });
const botUser = await client.api.users.getCurrent();

createBot({
	commands: [pingCommand, createBackfillBansCommand(client, botUser.id), backfillStatusCommand],
	events: createEvents(botUser.id),
	gateway,
	hooks,
	rest,
});

await gateway.connect({
	gatewayInformation: await client.api.gateway.getBot(),
});
