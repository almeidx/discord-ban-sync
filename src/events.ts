import { defineEvent, type EventDefinition } from "@almeidx/discore";
import { GatewayDispatchEvents, type Snowflake } from "@discordjs/core";
import { recordUnban } from "./backfill.ts";
import { answerUnknownCommand, registerCommands } from "./commands.ts";
import { trackGuildCreate, trackGuildDelete, trackGuildUpdate, warnMissingGuilds } from "./guilds.ts";
import { syncEntry } from "./liveSync.ts";
import { info } from "./logger.ts";
import { createPermissionChecks } from "./permissions.ts";

/**
 * Only one definition per event. Discore awaits each before it runs the next, and a newer event or a running backfill
 * could get in between: the backfill would then ban a user whose unban it has not recorded yet.
 */
export function createEvents(botUserId: Snowflake): EventDefinition[] {
	const permissions = createPermissionChecks(botUserId);

	return [
		defineEvent({
			event: GatewayDispatchEvents.Ready,
			async handler({ api, bot, event }) {
				info(`Logged in as ${event.user.username}`);
				warnMissingGuilds(event);
				await registerCommands(api, bot, event.application.id);
			},
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildCreate,
			handler({ event }) {
				trackGuildCreate(event);
				permissions.load(event);
			},
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildUpdate,
			handler({ event }) {
				trackGuildUpdate(event);
				permissions.setOwner(event.id, event.owner_id);
			},
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildDelete,
			handler: ({ event }) => trackGuildDelete(event),
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildMemberUpdate,
			handler: ({ event }) => permissions.setMemberRoles(event.guild_id, event.user.id, event.roles),
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildRoleCreate,
			handler: ({ event }) => permissions.setRole(event.guild_id, event.role),
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildRoleUpdate,
			handler: ({ event }) => permissions.setRole(event.guild_id, event.role),
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildRoleDelete,
			handler: ({ event }) => permissions.deleteRole(event.guild_id, event.role_id),
		}),
		defineEvent({
			event: GatewayDispatchEvents.GuildAuditLogEntryCreate,
			handler({ api, event }) {
				syncEntry(api, event, botUserId);
				recordUnban(event);
			},
		}),
		defineEvent({
			event: GatewayDispatchEvents.InteractionCreate,
			handler: answerUnknownCommand,
		}),
	];
}
