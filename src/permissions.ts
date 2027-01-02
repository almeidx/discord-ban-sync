import {
	type APIRole,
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
export function createPermissionChecks(botUserId: Snowflake) {
	return {
		load(guild: GatewayGuildCreateDispatchData) {
			if (!GUILD_IDS.has(guild.id) || guild.unavailable) return;

			const sources = readSources(guild, botUserId);
			if (!sources) return;

			guilds.set(guild.id, sources);
			check(guild.id, sources);
		},

		setOwner(guildId: Snowflake, ownerId: Snowflake) {
			update(guildId, (sources) => {
				sources.ownerId = ownerId;
			});
		},

		/** Without the GUILD_MEMBERS intent, Discord only sends updates of the bot itself. */
		setMemberRoles(guildId: Snowflake, userId: Snowflake, roleIds: readonly Snowflake[]) {
			if (userId !== botUserId) return;

			update(guildId, (sources) => {
				sources.botRoleIds = roleIds;
			});
		},

		setRole(guildId: Snowflake, role: APIRole) {
			update(guildId, ({ rolePermissions }) => rolePermissions.set(role.id, BigInt(role.permissions)));
		},

		deleteRole(guildId: Snowflake, roleId: Snowflake) {
			update(guildId, ({ rolePermissions }) => rolePermissions.delete(roleId));
		},
	};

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
