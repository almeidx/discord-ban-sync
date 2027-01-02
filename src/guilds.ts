import type {
	GatewayGuildCreateDispatchData,
	GatewayGuildDeleteDispatchData,
	GatewayGuildUpdateDispatchData,
	GatewayReadyDispatchData,
	Snowflake,
} from "@discordjs/core";
import { GUILD_IDS } from "./config.ts";
import { info, warn } from "./logger.ts";

interface AvailableGuild {
	status: "available";
	name: string;
}

interface UnavailableGuild {
	status: "unavailable";
	/** The last known name, if the gateway has delivered one. */
	name: string | undefined;
}

type GuildState = AvailableGuild | UnavailableGuild;

/** Configured guilds only. No entry means the bot is not in the guild, or the gateway has not delivered it yet. */
const guilds = new Map<Snowflake, GuildState>();

/** The guild's last known name, or its id when none is known. */
export function guildName(guildId: Snowflake): string {
	return guilds.get(guildId)?.name ?? guildId;
}

export function warnMissingGuilds(data: GatewayReadyDispatchData) {
	const joined = new Set(data.guilds.map((guild) => guild.id));
	const missing = [...GUILD_IDS].filter((guildId) => !joined.has(guildId));
	if (missing.length > 0) {
		warn(`Bot is not in ${missing.length} configured guild(s) - bans will not sync there: ${missing.join(", ")}`);
	}
}

export function trackGuildCreate(data: GatewayGuildCreateDispatchData) {
	if (!GUILD_IDS.has(data.id)) return;

	const previous = guilds.get(data.id);

	if (data.unavailable) {
		guilds.set(data.id, { status: "unavailable", name: previous?.name });
		warn(`${data.id}: guild is unavailable - bans will not sync there until it recovers`);
		return;
	}

	guilds.set(data.id, { status: "available", name: data.name });

	if (previous?.status === "unavailable") {
		info(`${data.name}: guild is available again`);
	}
}

export function trackGuildDelete(data: GatewayGuildDeleteDispatchData) {
	if (!GUILD_IDS.has(data.id)) return;

	const previous = guilds.get(data.id);
	const name = previous?.name ?? data.id;

	if (data.unavailable) {
		guilds.set(data.id, { status: "unavailable", name: previous?.name });
		warn(`${name}: guild became unavailable - bans will not sync there until it recovers`);
		return;
	}

	guilds.delete(data.id);
	warn(`${name}: bot was removed from the guild - bans will not sync there`);
}

export function trackGuildUpdate(data: GatewayGuildUpdateDispatchData) {
	const guild = guilds.get(data.id);

	if (guild?.name !== undefined) {
		guilds.set(data.id, { ...guild, name: data.name });
	}
}
