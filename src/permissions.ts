import {
	type APIRole,
	type Client,
	GatewayDispatchEvents,
	type GatewayGuildCreateDispatchData,
	PermissionFlagsBits,
	type Snowflake,
} from "@discordjs/core";
import { GUILD_IDS } from "./config.ts";
import { guildName } from "./guilds.ts";
import { info, warn } from "./logger.ts";

const REQUIRED_PERMISSIONS = [
	{ bit: PermissionFlagsBits.BanMembers, name: "BAN_MEMBERS", impact: "ban sync will not work" },
	{
		bit: PermissionFlagsBits.ViewAuditLog,
		name: "VIEW_AUDIT_LOG",
		impact: "bans and unbans made there will not be synced",
	},
	{ bit: PermissionFlagsBits.ManageGuild, name: "MANAGE_GUILD", impact: "bulk ban backfill will not work" },
];

/** What decides the bot's permissions in a guild. */
interface PermissionSources {
	botRoleIds: readonly Snowflake[];
	ownerId: Snowflake;
	/** The bot's permissions when they were last checked. */
	permissions: bigint;
	rolePermissions: Map<Snowflake, bigint>;
}

const guilds = new Map<Snowflake, PermissionSources>();

/** Warns about permissions that the bot lacks in a configured guild, when the guild loads and whenever it loses one. */
export function registerPermissionChecks(client: Client, botUserId: Snowflake) {
	client.on(GatewayDispatchEvents.GuildCreate, ({ data }) => {
		if (!GUILD_IDS.has(data.id) || data.unavailable) return;

		const sources = readSources(data, botUserId);
		if (!sources) return;

		guilds.set(data.id, sources);
		check(data.id, sources);
	});

	client.on(GatewayDispatchEvents.GuildUpdate, ({ data }) => {
		update(data.id, (sources) => {
			sources.ownerId = data.owner_id;
		});
	});

	// Without the GUILD_MEMBERS intent, this is only sent for the bot itself.
	client.on(GatewayDispatchEvents.GuildMemberUpdate, ({ data }) => {
		if (data.user.id !== botUserId) return;

		update(data.guild_id, (sources) => {
			sources.botRoleIds = data.roles;
		});
	});

	const setRole = (guildId: Snowflake, role: APIRole) => {
		update(guildId, ({ rolePermissions }) => rolePermissions.set(role.id, BigInt(role.permissions)));
	};

	client.on(GatewayDispatchEvents.GuildRoleCreate, ({ data }) => setRole(data.guild_id, data.role));
	client.on(GatewayDispatchEvents.GuildRoleUpdate, ({ data }) => setRole(data.guild_id, data.role));
	client.on(GatewayDispatchEvents.GuildRoleDelete, ({ data }) => {
		update(data.guild_id, ({ rolePermissions }) => rolePermissions.delete(data.role_id));
	});

	function update(guildId: Snowflake, change: (sources: PermissionSources) => void) {
		const sources = guilds.get(guildId);
		if (!sources) return;

		change(sources);
		check(guildId, sources);
	}

	/** Logs every required permission that the bot has lost or gained since the last check. */
	function check(guildId: Snowflake, sources: PermissionSources) {
		const previous = sources.permissions;
		sources.permissions = computeBasePermissions(guildId, sources, botUserId);

		for (const { bit, impact, name } of REQUIRED_PERMISSIONS) {
			const has = (sources.permissions & bit) !== 0n;
			if (has === ((previous & bit) !== 0n)) continue;

			if (has) {
				info(`${guildName(guildId)}: bot now has ${name} permission`);
			} else {
				warn(`${guildName(guildId)}: bot is missing ${name} permission - ${impact}`);
			}
		}
	}
}

function readSources(guild: GatewayGuildCreateDispatchData, botUserId: Snowflake): PermissionSources | undefined {
	const botMember = guild.members.find((member) => member.user?.id === botUserId);
	if (!botMember) return undefined;

	return {
		botRoleIds: botMember.roles,
		ownerId: guild.owner_id,
		// Assumes all of them, so that the first check warns about each one that is missing.
		permissions: ~0n,
		rolePermissions: new Map(guild.roles.map((role) => [role.id, BigInt(role.permissions)])),
	};
}

function computeBasePermissions(
	guildId: Snowflake,
	{ botRoleIds, ownerId, rolePermissions }: PermissionSources,
	botUserId: Snowflake,
): bigint {
	if (botUserId === ownerId) return ~0n;

	// The id of the @everyone role is that of the guild.
	let permissions = rolePermissions.get(guildId) ?? 0n;
	for (const roleId of botRoleIds) {
		permissions |= rolePermissions.get(roleId) ?? 0n;
	}

	return (permissions & PermissionFlagsBits.Administrator) === 0n ? permissions : ~0n;
}
