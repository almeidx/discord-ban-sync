import {
	type Client,
	GatewayDispatchEvents,
	type GatewayGuildCreateDispatchData,
	PermissionFlagsBits,
	type Snowflake,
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

export function registerGuildTracking(client: Client, botUserId: Snowflake) {
	client.on(GatewayDispatchEvents.Ready, ({ data }) => {
		const joined = new Set(data.guilds.map((guild) => guild.id));
		const missing = [...GUILD_IDS].filter((guildId) => !joined.has(guildId));
		if (missing.length > 0) {
			warn(`Bot is not in ${missing.length} configured guild(s) - bans will not sync there: ${missing.join(", ")}`);
		}
	});

	client.on(GatewayDispatchEvents.GuildCreate, ({ data }) => {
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

		warnMissingPermissions(data, botUserId);
	});

	client.on(GatewayDispatchEvents.GuildDelete, ({ data }) => {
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
	});

	client.on(GatewayDispatchEvents.GuildUpdate, ({ data }) => {
		const guild = guilds.get(data.id);

		if (guild?.name !== undefined) {
			guilds.set(data.id, { ...guild, name: data.name });
		}
	});
}

function warnMissingPermissions(guild: GatewayGuildCreateDispatchData, botUserId: Snowflake) {
	const botMember = guild.members.find((member) => member.user?.id === botUserId);
	if (!botMember) return;

	const permissions = computeBasePermissions(guild, botUserId, botMember.roles);

	if ((permissions & PermissionFlagsBits.BanMembers) === 0n) {
		warn(`${guild.name}: bot is missing BAN_MEMBERS permission - ban sync will not work`);
	}

	if ((permissions & PermissionFlagsBits.ManageGuild) === 0n) {
		warn(`${guild.name}: bot is missing MANAGE_GUILD permission - bulk ban backfill will not work`);
	}
}

function computeBasePermissions(
	guild: GatewayGuildCreateDispatchData,
	userId: Snowflake,
	memberRoleIds: Snowflake[],
): bigint {
	if (userId === guild.owner_id) return ~0n;

	const everyoneRole = guild.roles.find((role) => role.id === guild.id);
	let permissions = BigInt(everyoneRole?.permissions ?? "0");

	for (const roleId of memberRoleIds) {
		const role = guild.roles.find((r) => r.id === roleId);
		if (role) {
			permissions |= BigInt(role.permissions);
		}
	}

	return (permissions & PermissionFlagsBits.Administrator) === 0n ? permissions : ~0n;
}
