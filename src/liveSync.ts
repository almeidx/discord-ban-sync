import {
	type API,
	type APIUser,
	AuditLogEvent,
	type Client,
	GatewayDispatchEvents,
	RESTJSONErrorCodes,
	type Snowflake,
} from "@discordjs/core";
import { DiscordAPIError } from "@discordjs/rest";
import { DELETE_MESSAGE_SECONDS, GUILD_IDS } from "./config.ts";
import { guildName } from "./guilds.ts";
import { error, info, warn } from "./logger.ts";
import {
	BACKFILL_BAN_REASON,
	type BanAction,
	consumeOwnAction,
	isBackfillBanOpen,
	isBanContested,
	liftBackfillBan,
	ownActionsSettled,
	ownBanReasons,
	performOwnAction,
} from "./ownActions.ts";

const MAX_AUDIT_LOG_REASON_LENGTH = 512;

/** Unfinished jobs with {@link SyncJob.backfillBanOpen}. */
const pendingJobs = new Set<SyncJob>();

interface SyncJob {
	action: BanAction;
	/**
	 * Whether a ban by the backfill was open in the origin guild when a moderator's unban event arrived from there.
	 * A ban event gets this from any earlier job for the same guild and user that has it and is still pending:
	 * it may be the echo of that ban.
	 */
	backfillBanOpen: boolean;
	/** Whether a ban event counts as the echo of an own ban, and is not mirrored. */
	isEcho: Promise<boolean>;
	originGuildId: Snowflake;
	/**
	 * Looked up when the event arrives: the ban or its audit log entry may be gone by the time the job runs.
	 * `undefined` if the lookup of a ban failed or found none.
	 */
	reason: Promise<string | null | undefined>;
	userId: Snowflake;
}

const queue: SyncJob[] = [];
let draining = false;

/** Mirrors every moderator ban/unban in a configured guild to all other configured guilds, one user at a time, in event order. */
export function registerLiveSync(client: Client) {
	client.on(GatewayDispatchEvents.GuildBanAdd, ({ api, data }) => {
		if (!GUILD_IDS.has(data.guild_id)) return;

		const contested = isBanContested(data.guild_id, data.user.id);
		const expected = consumeOwnAction(data.guild_id, data.user.id, "ban");
		if (expected && !contested) return;

		info(`${guildName(data.guild_id)}: ${formatUser(data.user)} banned`);
		failedUnbans.delete(data.user.id);
		const reason = fetchBanReason(api, data.guild_id, data.user.id);
		const backfillBanOpen = [...pendingJobs].some(
			(pending) => pending.originGuildId === data.guild_id && pending.userId === data.user.id,
		);
		// Those that the bot sends during the lookup count as well, and the lookup can outlast the ones known now.
		const reasonsAtArrival = ownBanReasons(data.guild_id, data.user.id);
		const isEcho = reason.then((text) => {
			if (!contested) return backfillBanOpen && text === BACKFILL_BAN_REASON;
			if (text === undefined) return expected;
			return [...reasonsAtArrival, ...ownBanReasons(data.guild_id, data.user.id)].some((own) => own === text);
		});
		const originGuildId = data.guild_id;
		const job: SyncJob = { action: "ban", backfillBanOpen, isEcho, originGuildId, reason, userId: data.user.id };
		if (backfillBanOpen) pendingJobs.add(job);
		enqueue(api, job);
	});

	client.on(GatewayDispatchEvents.GuildBanRemove, ({ api, data }) => {
		// Before `consumeOwnAction`, which drops the expectation of a ban that the event supersedes.
		const backfillBanOpen = isBackfillBanOpen(data.guild_id, data.user.id);
		if (!GUILD_IDS.has(data.guild_id) || consumeOwnAction(data.guild_id, data.user.id, "unban")) return;

		info(`${guildName(data.guild_id)}: ${formatUser(data.user)} unbanned`);
		pendingUnbans.push(data.user.id);
		const reason = fetchUnbanReason(api, data.guild_id, data.user.id);
		const originGuildId = data.guild_id;
		const job: SyncJob = {
			action: "unban",
			backfillBanOpen,
			isEcho: Promise.resolve(false),
			originGuildId,
			reason,
			userId: data.user.id,
		};
		if (backfillBanOpen) pendingJobs.add(job);
		enqueue(api, job);
	});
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
	const { action, originGuildId, userId } = job;
	const reason = await job.reason;
	if (await job.isEcho) {
		pendingJobs.delete(job);
		info(`Not mirroring the ban of ${userId} in ${guildName(originGuildId)}: taken for the bot's own`);
		return;
	}

	const verb = action === "ban" ? "Banned" : "Unbanned";
	const origin = guildName(originGuildId);
	const fullReason = reason ? `${verb} from ${origin} for: ${reason}` : `${verb} from ${origin}`;
	const auditLogReason =
		fullReason.length > MAX_AUDIT_LOG_REASON_LENGTH
			? `${fullReason.slice(0, MAX_AUDIT_LOG_REASON_LENGTH - 1)}…`
			: fullReason;

	let actionsTaken = 0;
	let anyFailed = false;

	for (const guildId of GUILD_IDS) {
		if (guildId === originGuildId) continue;

		try {
			const applied = await performOwnAction(
				guildId,
				[userId],
				action,
				async () => {
					const done =
						action === "ban"
							? await banUser(api, guildId, userId, auditLogReason)
							: await unbanUser(api, guildId, userId, auditLogReason);
					return done ? [userId] : [];
				},
				auditLogReason,
			);
			actionsTaken += applied.length;
		} catch (error_) {
			error(`Failed to ${action} ${userId} in ${guildName(guildId)}`, error_);
			anyFailed = true;
		}
	}

	if (action === "unban" && job.backfillBanOpen) {
		if (await undoBackfillBan(api, originGuildId, userId, auditLogReason)) actionsTaken++;
	}

	pendingJobs.delete(job);

	info(`Processed ${actionsTaken} actions for ${userId}`);

	// In one synchronous step, so that a backfill starting now finds the user in one of the two.
	// A ban event has deleted the user already, but an unban job that was still queued then may have added them again.
	if (action === "unban") pendingUnbans.splice(pendingUnbans.indexOf(userId), 1);
	if (action === "unban" && anyFailed) {
		failedUnbans.add(userId);
	} else {
		failedUnbans.delete(userId);
	}
}

/** One entry per unban job, from the arrival of its event until every guild has been tried. */
const pendingUnbans: Snowflake[] = [];

/**
 * Users whose latest mirrored job was an unban that failed in at least one guild, if no ban event has arrived since.
 * A job tries at least every guild but its origin, which the event has settled, so its result replaces that of the
 * user's earlier jobs. Lost on restart.
 */
const failedUnbans = new Set<Snowflake>();

/** A new set of the users whose unban has not reached every guild, so some guilds may still list them as banned. */
export function usersWithIncompleteUnban(): Set<Snowflake> {
	return new Set([...pendingUnbans, ...failedUnbans]);
}

/**
 * Lifts a ban by the backfill from the guild where a moderator unbanned the user, if it landed after that unban.
 * A ban with any other reason stays.
 */
async function undoBackfillBan(api: API, guildId: Snowflake, userId: Snowflake, reason: string): Promise<boolean> {
	try {
		// The lookup is no own action: while an unban is expected, a moderator's unban event would be taken for its echo.
		await ownActionsSettled(guildId, userId);

		const ban = await api.guilds.getMemberBan(guildId, userId);
		if (ban.reason !== BACKFILL_BAN_REASON) return false;

		// A pending ban event is newer than the unban. If it was not an echo, a moderator has banned again, even
		// if that ban is gone by now. The loop also visits jobs that are added while it waits.
		for (const job of pendingJobs) {
			if (job.action !== "ban" || job.originGuildId !== guildId || job.userId !== userId) continue;
			if (!(await job.isEcho)) return false;
		}

		const lifted = await liftBackfillBan(guildId, userId, reason, async () =>
			(await unbanUser(api, guildId, userId, reason)) ? [userId] : [],
		);
		return lifted.length > 0;
	} catch (error_) {
		if (error_ instanceof DiscordAPIError && error_.code === RESTJSONErrorCodes.UnknownBan) return false;

		error(`Failed to look up or lift the backfill's ban of ${userId} in ${guildName(guildId)}`, error_);
		return false;
	}
}

async function banUser(api: API, guildId: Snowflake, userId: Snowflake, reason: string): Promise<boolean> {
	try {
		await api.guilds.banUser(guildId, userId, { delete_message_seconds: DELETE_MESSAGE_SECONDS }, { reason });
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

// GUILD_BAN_ADD carries no reason; the ban object does.
async function fetchBanReason(api: API, guildId: Snowflake, userId: Snowflake): Promise<string | null | undefined> {
	try {
		const ban = await api.guilds.getMemberBan(guildId, userId);
		return ban.reason;
	} catch (error_) {
		error(`Failed to fetch ban reason for ${userId} in ${guildName(guildId)}`, error_);
		return undefined;
	}
}

// Unbans keep no record except the audit log.
async function fetchUnbanReason(api: API, guildId: Snowflake, userId: Snowflake): Promise<string | null> {
	try {
		const logs = await api.guilds.getAuditLogs(guildId, {
			action_type: AuditLogEvent.MemberBanRemove,
			limit: 3,
		});

		return logs.audit_log_entries.find((entry) => entry.target_id === userId)?.reason ?? null;
	} catch (error_) {
		error(`Failed to fetch unban audit logs for ${guildName(guildId)}`, error_);
		return null;
	}
}

function formatUser(user: Pick<APIUser, "discriminator" | "id" | "username">): string {
	const userTag = user.discriminator === "0" ? `@${user.username}` : `${user.username}#${user.discriminator}`;
	return `${userTag} (${user.id})`;
}
