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
import { isBanCapError, retryLater } from "./retries.ts";

const MAX_AUDIT_LOG_REASON_LENGTH = 512;
export const BACKFILL_BAN_REASON = "Historical ban sync";
// How long after the response to a bulk ban its audit log entries are still expected.
const BULK_BAN_ENTRY_TTL_MS = 600_000;

/** A moderator's ban or unban, which every configured guild has to end up with. */
interface SyncJob {
	action: "ban" | "unban";
	/** For the guilds other than the origin, where the moderator has decided about the messages. */
	deleteMessageSeconds: number;
	entryId: Snowflake;
	/** The guilds where it still has to be applied, or could not be. */
	missing: Set<Snowflake>;
	originGuildId: Snowflake;
	/** The audit log reason with which the bot applies it. */
	reason: string;
	userId: Snowflake;
}

/** Settles once every job so far has run. Never rejects, so a failed job cannot stop the ones behind it. */
let lastJob = Promise.resolve();

/** Jobs, repeated actions, and entries of which it is not decided yet whether they need a job. */
const unfinished = new Set<Promise<unknown>>();

function track(promise: Promise<unknown>) {
	const tracked = promise
		.catch((error_) => {
			error("Unexpected error in live sync", error_);
		})
		.finally(() => unfinished.delete(tracked));
	unfinished.add(tracked);
}

/** Resolves once live sync has nothing left to do, except for retries. */
export async function finishSyncing() {
	while (unfinished.size > 0) await Promise.all(unfinished);
}

/** To be called before the bot exits, which loses these jobs. */
export function warnIncompleteJobs() {
	for (const { action, missing, userId } of latestJobs.values()) {
		if (missing.size === 0) continue;
		const names = [...missing].map((guildId) => guildName(guildId)).join(", ");
		warn(`The ${action} of ${userId} may not have reached ${names}, and will not be retried`);
	}
}

/** Mirrors every moderator ban/unban in a configured guild to all other configured guilds, one user at a time, in event order. */
export function registerLiveSync(client: Client, botUserId: Snowflake) {
	// The ban events do not say who acted, so the bot's own bans and unbans could not be told from a moderator's.
	client.on(GatewayDispatchEvents.GuildAuditLogEntryCreate, ({ api, data }) => {
		track(handleEntry(api, data, botUserId));
	});
}

async function handleEntry(api: API, entry: GatewayGuildAuditLogEntryCreateDispatchData, botUserId: Snowflake) {
	const { action_type, guild_id: guildId, target_id: userId, user_id: author } = entry;
	if (action_type !== AuditLogEvent.MemberBanAdd && action_type !== AuditLogEvent.MemberBanRemove) return;
	if (!userId || !GUILD_IDS.has(guildId)) return;

	const action = action_type === AuditLogEvent.MemberBanAdd ? "ban" : "unban";
	// Without an author, the reason can still say that it is the backfill's.
	let isOwn = author ? author === botUserId : action === "ban" && entry.reason === BACKFILL_BAN_REASON;
	const bulkBan = isOwn || !author ? findBulkBan(guildId, userId) : undefined;
	const isCandidate = action === "ban" && (!entry.reason || entry.reason === BACKFILL_BAN_REASON);
	if (isOwn) {
		if (isCandidate) bulkBan?.seen.set(userId, true);
		// It can have undone a ban that is not known to be a moderator's yet.
		const pending = bulkBan?.decisions.findLast((other) => other.userId === userId);
		if (pending) await pending.decision;
	} else if (bulkBan && isCandidate) {
		const decision = isFromBulkBan(api, bulkBan, userId);
		bulkBan.decisions.push({ decision, userId });
		const decided = await decision;
		if (decided === undefined) return;
		isOwn = decided;
	}

	if (isOwn) {
		const latest = latestJobs.get(userId);
		// In every other guild, the job runs after the bot's older actions.
		if (latest?.originGuildId !== guildId) return;

		if (latest.action === action) {
			latest.missing.delete(guildId);
		} else if (isNewer(entry.id, latest.entryId)) {
			// An older action of the bot took effect after the moderator's.
			info(`${guildName(guildId)}: the bot's account undid the ${latest.action} of ${userId}, repeating it`);
			latest.missing.add(guildId);
			track(apply(api, latest, guildId));
		}
		return;
	}

	const verb = action === "ban" ? "Banned" : "Unbanned";
	info(`${guildName(guildId)}: ${userId} ${verb.toLowerCase()}`);
	const origin = `${verb} from ${guildName(guildId)}`;
	const job: SyncJob = {
		action,
		// If the backfill has just asked to ban the user there, it could be its own after all, which deletes no messages.
		deleteMessageSeconds: bulkBan && isCandidate ? 0 : DELETE_MESSAGE_SECONDS,
		entryId: entry.id,
		missing: new Set([...GUILD_IDS].filter((id) => id !== guildId)),
		originGuildId: guildId,
		reason: truncate(entry.reason ? `${origin} for: ${entry.reason}` : origin),
		userId,
	};
	latestJobs.set(userId, job);
	enqueue(api, job);
}

interface BulkBan {
	/** Those whom the response lists as banned. Without a response, all. */
	banned: ReadonlySet<Snowflake>;
	/** Whether the bot caused the bans whose entries have neither an author nor a reason. */
	decisions: { decision: Promise<unknown>; userId: Snowflake }[];
	guildId: Snowflake;
	/** Resolves with the response, or once there will be none. */
	responded: Promise<void>;
	/** Those of whom an entry has arrived that can be of this bulk ban, and whether it certainly is. */
	seen: Map<Snowflake, boolean>;
	userIds: ReadonlySet<Snowflake>;
}

/** Those by the backfill, until ten minutes after the response. */
const bulkBans: BulkBan[] = [];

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
	const { promise: responded, resolve: respond } = Promise.withResolvers<void>();
	const users = new Set(userIds);
	const bulkBan: BulkBan = { banned: users, decisions: [], guildId, responded, seen: new Map(), userIds: users };
	bulkBans.push(bulkBan);

	try {
		const banned = await call();
		// Discord does not list users as banned who already were.
		bulkBan.banned = new Set(banned);
		return banned;
	} catch (err) {
		// Without an answer, they may have been banned.
		if (err instanceof DiscordAPIError) bulkBan.banned = new Set();
		throw err;
	} finally {
		respond();
		// The bot's next action on these users could lift a ban before it is looked up. More can be added meanwhile.
		for (const { decision } of bulkBan.decisions) await decision;
		// Not every entry comes: a user may have been banned before, or the bot may not be allowed to view the audit log.
		setTimeout(() => bulkBans.splice(bulkBans.indexOf(bulkBan), 1), BULK_BAN_ENTRY_TTL_MS).unref();
	}
}

/** The latest one that includes this user. */
function findBulkBan(guildId: Snowflake, userId: Snowflake): BulkBan | undefined {
	return bulkBans.findLast((bulkBan) => bulkBan.guildId === guildId && bulkBan.userIds.has(userId));
}

/**
 * Whether the backfill caused a ban whose entry has neither an author nor a reason.
 * Undefined if that no longer matters: since it arrived, the user has got a newer job, or a backfill that plans to ban them
 * has forgotten their unban.
 */
async function isFromBulkBan(api: API, bulkBan: BulkBan, userId: Snowflake): Promise<boolean | undefined> {
	const latest = latestJobs.get(userId);
	// The newer job can also be from an earlier ban that was undecided until now. Both are bans, so one is enough.
	const isOutdated = () => latestJobs.get(userId) !== latest;

	await bulkBan.responded;
	const isBanned = bulkBan.banned.has(userId);
	const isFirst = !bulkBan.seen.has(userId);
	if (isFirst) bulkBan.seen.set(userId, false);
	if (isOutdated()) return undefined;
	// If this one is a moderator's after all, the bot's comes after an unban. A moderator's unban outdates this one.
	if (isBanned && isFirst) return true;

	const mayBeOwn = isBanned && !bulkBan.seen.get(userId);
	const isOwn = await isBackfillBanInPlace(api, bulkBan.guildId, userId, mayBeOwn);
	return isOutdated() ? undefined : isOwn;
}

/** The ban itself keeps the reason that its audit log entry may lack. Resolves to `fallback` if that does not help. */
async function isBackfillBanInPlace(
	api: API,
	guildId: Snowflake,
	userId: Snowflake,
	fallback: boolean,
): Promise<boolean> {
	try {
		const { reason } = await api.guilds.getMemberBan(guildId, userId);
		return reason === BACKFILL_BAN_REASON;
	} catch (err) {
		if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownBan)) {
			error(`Failed to look up the ban of ${userId} in ${guildName(guildId)}`, err);
		}

		return fallback;
	}
}

function enqueue(api: API, job: SyncJob) {
	lastJob = lastJob
		.then(() => propagate(api, job))
		.catch((error_) => {
			error(`Failed to sync ${job.action} of ${job.userId} from ${guildName(job.originGuildId)}`, error_);
		});
	track(lastJob);
}

async function propagate(api: API, job: SyncJob) {
	let actionsTaken = 0;
	for (const guildId of GUILD_IDS) {
		if (guildId !== job.originGuildId && (await apply(api, job, guildId))) actionsTaken++;
	}

	info(`Processed ${actionsTaken} actions for ${job.userId}`);
}

/** Resolves to whether the user was banned or unbanned. After an error, a request that is still wanted is retried later. */
async function apply(api: API, job: SyncJob, guildId: Snowflake): Promise<boolean> {
	const { action, userId } = job;
	try {
		return await performOwnAction(guildId, [userId], () => send(api, job, guildId));
	} catch (error_) {
		const isCapped = isBanCapError(error_);
		if (isCapped) {
			warn(`The maximum number of non-member bans has been reached in ${guildName(guildId)}`);
		} else {
			error(`Failed to ${action} ${userId} in ${guildName(guildId)}`, error_);
		}

		if (isWanted(job, guildId)) {
			retryLater(guildId, userId, {
				isCapped,
				isWanted: () => isWanted(job, guildId),
				send: () =>
					performOwnAction(guildId, [userId], async () => {
						// Nothing may be awaited between this check and the request, or a newer job could slip in between.
						if (!isWanted(job, guildId)) return false;
						await send(api, job, guildId);
						return true;
					}),
			});
		}

		return false;
	}
}

/** Whether the guild still has to end up with the job's action. */
function isWanted(job: SyncJob, guildId: Snowflake): boolean {
	return latestJobs.get(job.userId) === job && job.missing.has(guildId);
}

/**
 * Resolves to `false` if there was nothing to unban or the user does not exist. On an error, the guild stays in
 * {@link SyncJob.missing}.
 * The origin guild also stays there until the entry arrives, by which a backfill notices that the user was unbanned.
 */
async function send(api: API, job: SyncJob, guildId: Snowflake): Promise<boolean> {
	const applied = await request(api, job, guildId);
	if (!applied || guildId !== job.originGuildId) job.missing.delete(guildId);
	return applied;
}

async function request(api: API, job: SyncJob, guildId: Snowflake): Promise<boolean> {
	const { action, originGuildId, reason, userId } = job;
	try {
		if (action === "ban") {
			const deleteMessageSeconds = guildId === originGuildId ? 0 : job.deleteMessageSeconds;
			await api.guilds.banUser(guildId, userId, { delete_message_seconds: deleteMessageSeconds }, { reason });
		} else {
			await api.guilds.unbanUser(guildId, userId, { reason });
		}

		return true;
	} catch (error_) {
		if (!(error_ instanceof DiscordAPIError)) throw error_;
		if (error_.code === RESTJSONErrorCodes.UnknownBan) return false;
		if (error_.code === RESTJSONErrorCodes.UnknownUser) {
			warn(`${guildName(guildId)}: gave up the ${action} of ${userId}, the user does not exist`);
			return false;
		}

		throw error_;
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

/** Ids contain the time at which Discord created them. */
function isNewer(id: Snowflake, other: Snowflake): boolean {
	return BigInt(id) > BigInt(other);
}

function truncate(reason: string): string {
	return reason.length > MAX_AUDIT_LOG_REASON_LENGTH ? `${reason.slice(0, MAX_AUDIT_LOG_REASON_LENGTH - 1)}…` : reason;
}
