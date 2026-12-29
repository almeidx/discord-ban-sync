import {
	type API,
	AuditLogEvent,
	type Client,
	GatewayDispatchEvents,
	type GatewayGuildAuditLogEntryCreateDispatchData,
	RESTJSONErrorCodes,
	type Snowflake,
} from "@discordjs/core";
import { DiscordAPIError } from "@discordjs/rest";
import { DELETE_MESSAGE_SECONDS, GUILD_IDS } from "./config.ts";
import { guildName } from "./guilds.ts";
import { error, info, warn } from "./logger.ts";
import { performOwnAction } from "./ownActions.ts";

const MAX_AUDIT_LOG_REASON_LENGTH = 512;
export const BACKFILL_BAN_REASON = "Historical ban sync";
// How long after the response to a bulk ban its audit log entries are still expected.
const BULK_BAN_ENTRY_TTL_MS = 600_000;

/** A moderator's ban or unban, which every configured guild has to end up with. */
interface SyncJob {
	action: "ban" | "unban";
	entryId: Snowflake;
	/** The guilds where it still has to be applied, or could not be. */
	missing: Set<Snowflake>;
	originGuildId: Snowflake;
	/** The audit log reason with which the bot applies it. */
	reason: string;
	userId: Snowflake;
}

const queue: SyncJob[] = [];
let draining = false;

/** Mirrors every moderator ban/unban in a configured guild to all other configured guilds, one user at a time, in event order. */
export function registerLiveSync(client: Client, botUserId: Snowflake) {
	// The ban events do not say who acted, so the bot's own bans and unbans could not be told from a moderator's.
	client.on(GatewayDispatchEvents.GuildAuditLogEntryCreate, ({ api, data: entry }) => {
		const { action_type, guild_id: guildId, target_id: userId } = entry;
		if (action_type !== AuditLogEvent.MemberBanAdd && action_type !== AuditLogEvent.MemberBanRemove) return;
		if (!userId || !GUILD_IDS.has(guildId)) return;

		const action = action_type === AuditLogEvent.MemberBanAdd ? "ban" : "unban";
		if (isOwnEntry(entry, botUserId)) {
			const latest = latestJobs.get(userId);
			// In every other guild, the job runs after the bot's older actions.
			if (latest?.originGuildId !== guildId) return;

			if (latest.action === action) {
				latest.missing.delete(guildId);
			} else if (isNewer(entry.id, latest.entryId)) {
				// An older action of the bot took effect after the moderator's.
				info(`${guildName(guildId)}: the bot's account undid the ${latest.action} of ${userId}, repeating it`);
				latest.missing.add(guildId);
				void apply(api, latest, guildId);
			}
			return;
		}

		const verb = action === "ban" ? "Banned" : "Unbanned";
		info(`${guildName(guildId)}: ${userId} ${verb.toLowerCase()}`);
		const origin = `${verb} from ${guildName(guildId)}`;
		const job: SyncJob = {
			action,
			entryId: entry.id,
			missing: new Set([...GUILD_IDS].filter((id) => id !== guildId)),
			originGuildId: guildId,
			reason: truncate(entry.reason ? `${origin} for: ${entry.reason}` : origin),
			userId,
		};
		latestJobs.set(userId, job);
		enqueue(api, job);
	});
}

/** A bulk ban by the backfill, with the users whose entries have not arrived. */
interface BulkBan {
	guildId: Snowflake;
	userIds: Set<Snowflake>;
}

const bulkBans = new Set<BulkBan>();

/**
 * Runs `call`, which sends a bulk ban with {@link BACKFILL_BAN_REASON} and resolves to the users it banned.
 * The entries of bulk bans can lack their author, also for those by moderators, and perhaps their reason. So the bot has to
 * know which users it has asked to ban:
 * https://github.com/discord/discord-api-docs/issues/8188
 */
export async function trackBulkBan(
	guildId: Snowflake,
	userIds: readonly Snowflake[],
	call: () => Promise<readonly Snowflake[]>,
): Promise<readonly Snowflake[]> {
	// Entries can arrive before the response.
	const bulkBan: BulkBan = { guildId, userIds: new Set(userIds) };
	bulkBans.add(bulkBan);

	try {
		const banned = await call();
		bulkBan.userIds = bulkBan.userIds.intersection(new Set(banned));
		return banned;
	} catch (err) {
		// After any other error, some users may have been banned.
		if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.FailedToBanUsers) bulkBan.userIds.clear();
		throw err;
	} finally {
		// Not every entry comes: a user may have been banned before, or the bot may not be allowed to view the audit log.
		setTimeout(() => bulkBans.delete(bulkBan), BULK_BAN_ENTRY_TTL_MS).unref();
	}
}

/** An entry without an author is the bot's if it has the backfill's reason, or no reason but a request that it matches. */
function isOwnEntry(
	{ action_type, guild_id, reason, target_id, user_id }: GatewayGuildAuditLogEntryCreateDispatchData,
	botUserId: Snowflake,
): boolean {
	if (user_id && user_id !== botUserId) return false;

	const mayBeBulkBan = action_type === AuditLogEvent.MemberBanAdd && (!reason || reason === BACKFILL_BAN_REASON);
	const wasRequested =
		mayBeBulkBan &&
		bulkBans.values().some(({ guildId, userIds }) => guildId === guild_id && userIds.delete(target_id!));
	return user_id === botUserId || wasRequested || (mayBeBulkBan && reason === BACKFILL_BAN_REASON);
}

function enqueue(api: API, job: SyncJob) {
	queue.push(job);
	void drain(api);
}

async function drain(api: API) {
	if (draining) return;
	draining = true;

	try {
		for (let job = queue.shift(); job; job = queue.shift()) {
			await propagate(api, job);
		}
	} finally {
		draining = false;
	}
}

async function propagate(api: API, job: SyncJob) {
	let actionsTaken = 0;
	for (const guildId of GUILD_IDS) {
		if (guildId !== job.originGuildId && (await apply(api, job, guildId))) actionsTaken++;
	}

	info(`Processed ${actionsTaken} actions for ${job.userId}`);
}

/**
 * Resolves to whether the user was banned or unbanned. On an error, the guild stays in {@link SyncJob.missing}.
 * The origin guild also stays there until the entry arrives, by which a backfill notices that the user was unbanned.
 */
async function apply(api: API, job: SyncJob, guildId: Snowflake): Promise<boolean> {
	const { action, missing, reason, userId } = job;
	try {
		const applied = await performOwnAction(guildId, [userId], () =>
			action === "ban"
				? // In the origin guild, the moderator has decided about the messages.
					banUser(api, guildId, userId, guildId === job.originGuildId ? 0 : DELETE_MESSAGE_SECONDS, reason)
				: unbanUser(api, guildId, userId, reason),
		);
		if (!applied || guildId !== job.originGuildId) missing.delete(guildId);
		return applied;
	} catch (error_) {
		error(`Failed to ${action} ${userId} in ${guildName(guildId)}`, error_);
		return false;
	}
}

/** The latest job for each user since the bot started. Only this one counts, but older ones still run before it. */
const latestJobs = new Map<Snowflake, SyncJob>();

/**
 * A new set of the users whose unban has not reached every guild, so some guilds may still list them as banned.
 * Lost on restart.
 */
export function usersWithIncompleteUnban(): Set<Snowflake> {
	const users = new Set<Snowflake>();
	for (const { action, missing, userId } of latestJobs.values()) {
		if (action === "unban" && missing.size > 0) users.add(userId);
	}

	return users;
}

/** To be called when the backfill decides to ban users: it has read which bans exist, which is newer than their last unban. */
export function forgetUnbans(userIds: readonly Snowflake[]) {
	for (const userId of userIds) {
		if (latestJobs.get(userId)?.action === "unban") latestJobs.delete(userId);
	}
}

async function banUser(
	api: API,
	guildId: Snowflake,
	userId: Snowflake,
	deleteMessageSeconds: number,
	reason: string,
): Promise<boolean> {
	try {
		await api.guilds.banUser(guildId, userId, { delete_message_seconds: deleteMessageSeconds }, { reason });
		return true;
	} catch (error_) {
		if (
			error_ instanceof DiscordAPIError &&
			error_.code === RESTJSONErrorCodes.MaximumNumberOfNonGuildMemberBansHasBeenExceeded
		) {
			// TODO: Disable ban queue in this guild until the day is over/after one day has passed
			warn(`The maximum number of non-member bans has been reached in ${guildName(guildId)}`);
			return false;
		}

		throw error_;
	}
}

async function unbanUser(api: API, guildId: Snowflake, userId: Snowflake, reason: string): Promise<boolean> {
	try {
		await api.guilds.unbanUser(guildId, userId, { reason });
		return true;
	} catch (error_) {
		if (error_ instanceof DiscordAPIError && error_.code === RESTJSONErrorCodes.UnknownBan) {
			return false;
		}

		throw error_;
	}
}

/** Ids contain the time at which Discord created them. */
function isNewer(id: Snowflake, other: Snowflake): boolean {
	return BigInt(id) > BigInt(other);
}

function truncate(reason: string): string {
	return reason.length > MAX_AUDIT_LOG_REASON_LENGTH ? `${reason.slice(0, MAX_AUDIT_LOG_REASON_LENGTH - 1)}…` : reason;
}
