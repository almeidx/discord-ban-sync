import { setTimeout as sleep } from "node:timers/promises";
import {
	type API,
	type APIBan,
	ApplicationCommandOptionType,
	AuditLogEvent,
	type Client,
	GatewayDispatchEvents,
	MessageFlags,
	PermissionFlagsBits,
	RESTJSONErrorCodes,
	type Snowflake,
} from "@discordjs/core";
import { DiscordAPIError } from "@discordjs/rest";
import ms from "pretty-ms";
import type { Command } from "./commands.ts";
import { GUILD_IDS } from "./config.ts";
import { guildName } from "./guilds.ts";
import { BACKFILL_BAN_REASON, forgetUnbans, trackBulkBan, usersWithIncompleteUnban } from "./liveSync.ts";
import { error, info, warn } from "./logger.ts";
import { lookUpMembers, MEMBER_LOOKUP_SIZE } from "./members.ts";
import { performOwnAction } from "./ownActions.ts";

const BAN_PAGE_SIZE = 1_000;
const FETCH_DELAY_MS = 250;
const MAX_FETCH_RETRIES = 8;
const MAX_FETCH_BACKOFF_MS = 60_000;
// Discord allows 200, but took more than 15 seconds for each request with that many.
const BULK_BAN_CHUNK_SIZE = 50;
const MAX_UNANSWERED_CHUNKS = 3;
const UNANSWERED_CHUNK_DELAY_MS = 30_000;

interface FetchedGuild {
	/** `false` when Discord's ban-fetch cap cut the fetch short. */
	fetchComplete: boolean;
}

interface PlannedGuild extends FetchedGuild {
	/** Users whose ban is missing there, but who are left out because they are not members. */
	nonMembers: number;
}

interface ApplyProgress extends PlannedGuild {
	applied: number;
	failed: number;
	toApply: number;
	/** Users of requests without a proper answer from Discord, who may have been banned. */
	unanswered: number;
}

type GuildFetchState =
	| { status: "waiting" }
	| { status: "fetching"; fetchedBans: number }
	| (FetchedGuild & { status: "fetched"; fetchedBans: number });

interface QueuedGuild extends PlannedGuild {
	status: "queued";
	/** Never empty. */
	userIds: Snowflake[];
}

/** What the ban diff decided for a guild. */
type GuildPlan = QueuedGuild | (PlannedGuild & { status: "synced" });

/**
 * `blocked`: the non-member ban cap was hit. `stopped`: an unexpected error, or several chunks in a row without an answer.
 * `unchecked`: Discord did not say who is a member, so nobody was banned.
 */
type GuildOutcome =
	| (ApplyProgress & { status: "applied" | "blocked" | "stopped" })
	| (FetchedGuild & { status: "unchecked" })
	| (PlannedGuild & { status: "synced" });

type GuildApplyState =
	| (ApplyProgress & { status: "applying" })
	| (FetchedGuild & { status: "checking"; checked: number; members: number; toCheck: number })
	| GuildOutcome
	| GuildPlan;

type GuildState = GuildApplyState | GuildFetchState;

interface FetchingState {
	status: "fetching";
	guilds: Map<Snowflake, GuildFetchState>;
	unbannedUsers: Set<Snowflake>;
}

interface UnionStats {
	/** Users the backfill left out: their unban had not reached every guild when the run started, or came during it. */
	excludedUsers: Set<Snowflake>;
	unionSize: number;
}

interface ApplyingState extends UnionStats {
	status: "applying";
	guilds: Map<Snowflake, GuildApplyState>;
	unbannedUsers: Set<Snowflake>;
}

interface DoneState extends UnionStats {
	status: "done";
	completedAt: number;
	guilds: Map<Snowflake, GuildOutcome>;
}

interface FailedState {
	status: "failed";
	failedAt: number;
	/** Where each guild stood when the error was thrown. */
	guilds: ApplyingState["guilds"] | FetchingState["guilds"];
}

interface BackfillRun {
	onlyMembers: boolean;
	startedAt: number;
	state: ApplyingState | DoneState | FailedState | FetchingState;
}

interface FetchedBans extends FetchedGuild {
	userIds: Set<Snowflake>;
}

let lastRun: BackfillRun | null = null;

/**
 * Records unbans made during a backfill, so it does not re-ban those users. They stay recorded until the run ends,
 * even if banned again: live sync mirrors every event that arrives in the meantime.
 * The bot's own count too: they carry out a moderator's, and one may lift a ban that the backfill has already read.
 */
export function registerBackfill(client: Client) {
	client.on(GatewayDispatchEvents.GuildAuditLogEntryCreate, ({ data: entry }) => {
		if (entry.action_type !== AuditLogEvent.MemberBanRemove || !entry.target_id) return;

		const state = lastRun?.state;
		if ((state?.status === "fetching" || state?.status === "applying") && GUILD_IDS.has(entry.guild_id)) {
			state.unbannedUsers.add(entry.target_id);
		}
	});
}

export const createBackfillBansCommand = (client: Client, botUserId: Snowflake): Command => ({
	data: {
		default_member_permissions: PermissionFlagsBits.Administrator.toString(),
		description: "Starts a one-time historical ban sync across all configured guilds",
		name: "backfill-bans",
		options: [
			{
				choices: [
					{ name: "Only members of each server (default)", value: "members" },
					{ name: "Everyone, up to Discord's cap for bans of non-members", value: "everyone" },
				],
				description: "Whom to ban in the servers where their ban is missing",
				name: "users",
				type: ApplicationCommandOptionType.String,
			},
		],
	},
	async execute(api, interaction) {
		const status = lastRun?.state.status;
		if (status === "fetching" || status === "applying") {
			await api.interactions.reply(interaction.id, interaction.token, {
				content: "A backfill is already running. Use `/backfill-status` to check progress.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const users = interaction.data.options?.find(({ name }) => name === "users");
		const onlyMembers = !(users?.type === ApplicationCommandOptionType.String && users.value === "everyone");
		void executeRun(client, botUserId, onlyMembers);

		await api.interactions.reply(interaction.id, interaction.token, {
			content: `Backfill started for ${onlyMembers ? "members only" : "everyone"}. Use \`/backfill-status\` to check progress.`,
			flags: MessageFlags.Ephemeral,
		});
	},
});

export const backfillStatusCommand: Command = {
	data: {
		default_member_permissions: PermissionFlagsBits.Administrator.toString(),
		description: "Shows the current backfill progress or last run results",
		name: "backfill-status",
	},
	async execute(api, interaction) {
		await api.interactions.reply(interaction.id, interaction.token, {
			content: lastRun ? formatStatus(lastRun) : "No backfill has been run this session.",
			flags: MessageFlags.Ephemeral,
		});
	},
};

function summarize(guilds: ReadonlyMap<Snowflake, GuildState>) {
	let applied = 0;
	let failed = 0;
	let unanswered = 0;
	const blocked: Snowflake[] = [];
	for (const [guildId, guild] of guilds) {
		let progress: ApplyProgress | null;
		switch (guild.status) {
			case "waiting":
			case "fetching":
			case "fetched":
			case "synced":
			case "queued":
			case "checking":
			case "unchecked":
				progress = null;
				break;
			case "blocked":
				blocked.push(guildId);
				progress = guild;
				break;
			case "applying":
			case "applied":
			case "stopped":
				progress = guild;
				break;
		}

		if (progress) {
			applied += progress.applied;
			failed += progress.failed;
			unanswered += progress.unanswered;
		}
	}

	return { applied, blocked, failed, unanswered };
}

function formatStatus({ onlyMembers, startedAt, state }: BackfillRun): string {
	const lines: string[] = [];
	for (const [guildId, guild] of state.guilds) {
		lines.push(`${guildName(guildId)}: ${formatGuild(guild, state.status === "failed")}`);
	}

	let endedAt: number;
	switch (state.status) {
		case "fetching":
			endedAt = Date.now();
			break;
		case "applying":
			endedAt = Date.now();
			lines.push(...formatUnion(state), ...formatTotals(state.guilds));
			break;
		case "done":
			endedAt = state.completedAt;
			lines.push(...formatUnion(state), ...formatTotals(state.guilds));
			break;
		case "failed":
			endedAt = state.failedAt;
			lines.push(...formatTotals(state.guilds));
			break;
	}

	const users = onlyMembers ? "members only" : "everyone";
	return [`**Phase:** ${state.status} (${ms(endedAt - startedAt)}), ${users}`, ...lines].join("\n");
}

function formatGuild(guild: GuildState, runFailed: boolean): string {
	switch (guild.status) {
		case "waiting":
			return runFailed ? "not fetched" : "pending";
		case "fetching": {
			const collected = `${guild.fetchedBans.toLocaleString()} bans collected`;
			return runFailed ? `**fetch failed**, ${collected}` : `fetching… ${collected}`;
		}
		case "fetched":
			return `${guild.fetchedBans.toLocaleString()} bans fetched${incompleteMarker(guild)}`;
		case "synced":
			return `${guild.nonMembers > 0 ? "no members to ban" : "already synced"}${formatNotes(guild)}`;
		case "queued":
			return `waiting, ${guild.userIds.length.toLocaleString()} bans missing${formatNotes(guild)}`;
		case "checking":
			return `looking for members… ${guild.checked.toLocaleString()}/${guild.toCheck.toLocaleString()} users checked, ${guild.members.toLocaleString()} found${incompleteMarker(guild)}`;
		case "unchecked":
			return `**could not look up members**, nobody banned${incompleteMarker(guild)}`;
		case "applying":
		case "applied":
			return formatApplied(guild.applied, guild.toApply, guild);
		case "blocked":
			return `**blocked** at ${guild.applied.toLocaleString()}/${guild.toApply.toLocaleString()}${formatNotes(guild)}`;
		case "stopped":
			return `**stopped by an unexpected error** at ${guild.applied.toLocaleString()}/${guild.toApply.toLocaleString()}${formatNotes(guild)}`;
	}
}

function formatApplied(applied: number, toApply: number, guild: PlannedGuild): string {
	const pct = Math.round((applied / toApply) * 100);
	return `${applied.toLocaleString()}/${toApply.toLocaleString()} applied (${pct}%)${formatNotes(guild)}`;
}

function formatNotes(guild: PlannedGuild): string {
	const nonMembers = guild.nonMembers > 0 ? `, ${guild.nonMembers.toLocaleString()} are not members` : "";
	return `${nonMembers}${incompleteMarker(guild)}`;
}

function incompleteMarker({ fetchComplete }: FetchedGuild): string {
	return fetchComplete ? "" : " ⚠️ incomplete";
}

function formatUnion({ excludedUsers, unionSize }: UnionStats): string[] {
	const lines: string[] = [];
	if (unionSize > 0) lines.push(`\n**Union:** ${unionSize.toLocaleString()} unique users`);
	if (excludedUsers.size > 0) lines.push(`**Excluded:** ${excludedUsers.size} users unbanned by a moderator`);
	return lines;
}

function formatTotals(guilds: ReadonlyMap<Snowflake, GuildState>): string[] {
	const { applied, blocked, failed, unanswered } = summarize(guilds);
	const lines = [`**Applied:** ${applied.toLocaleString()} | **Failed:** ${failed.toLocaleString()}`];
	if (unanswered > 0) {
		lines.push(`**Unknown:** ${unanswered.toLocaleString()}, Discord did not answer but may have banned them`);
	}
	if (blocked.length > 0) lines.push(`**Blocked guilds:** ${blocked.map((id) => guildName(id)).join(", ")}`);
	return lines;
}

/** Runs a backfill to its end. Replaces `lastRun` synchronously, so a second command sees the run as active. */
async function executeRun(client: Client, botUserId: Snowflake, onlyMembers: boolean): Promise<void> {
	const { api } = client;
	const fetching: FetchingState = {
		status: "fetching",
		guilds: new Map(),
		// Read in the same synchronous step that sets `lastRun`: from then on, `registerBackfill` records unbans.
		unbannedUsers: usersWithIncompleteUnban(),
	};
	for (const guildId of GUILD_IDS) {
		fetching.guilds.set(guildId, { status: "waiting" });
	}

	const startedAt = Date.now();
	const run: BackfillRun = { onlyMembers, startedAt, state: fetching };
	lastRun = run;

	try {
		const fetched = await fetchAllBans(api, fetching.guilds);
		const { plans, ...unionStats } = planGuilds(fetched, fetching.unbannedUsers);

		const applying: ApplyingState = {
			status: "applying",
			...unionStats,
			guilds: new Map<Snowflake, GuildApplyState>(plans),
			unbannedUsers: fetching.unbannedUsers,
		};
		run.state = applying;

		const outcomes = await applyMissing(client, plans, applying, onlyMembers ? botUserId : undefined);
		const completedAt = Date.now();
		run.state = { status: "done", ...unionStats, completedAt, guilds: outcomes };
		info(`[Backfill] Complete in ${ms(completedAt - startedAt)}: ${formatLogTotals(outcomes)}`);
	} catch (err) {
		error("[Backfill] Fatal error", err);

		const { guilds } = run.state;
		const failedAt = Date.now();
		run.state = { status: "failed", failedAt, guilds };
		info(`[Backfill] Failed after ${ms(failedAt - startedAt)}: ${formatLogTotals(guilds)}`);
	}
}

function formatLogTotals(guilds: ReadonlyMap<Snowflake, GuildState>): string {
	const { applied, blocked, failed, unanswered } = summarize(guilds);
	return `${guilds.size} guilds, ${applied.toLocaleString()} applied, ${failed.toLocaleString()} failed, ${unanswered.toLocaleString()} unknown, ${blocked.length} blocked`;
}

async function fetchAllBans(api: API, guilds: Map<Snowflake, GuildFetchState>): Promise<Map<Snowflake, FetchedBans>> {
	const fetched = new Map<Snowflake, FetchedBans>();

	for (const guildId of guilds.keys()) {
		const name = guildName(guildId);
		const userIds = new Set<Snowflake>();
		const guildStart = Date.now();
		let page = 1;
		let after: Snowflake | undefined;
		let fetchComplete = true;

		guilds.set(guildId, { status: "fetching", fetchedBans: 0 });

		while (true) {
			const bans = await fetchBanPage(api, guildId, after);
			if (!bans) {
				fetchComplete = false;
				break;
			}

			for (const ban of bans) {
				userIds.add(ban.user.id);
			}

			guilds.set(guildId, { status: "fetching", fetchedBans: userIds.size });

			info(`[Backfill] Fetching ${name}: page ${page}, ${userIds.size.toLocaleString()} bans collected`);

			if (bans.length < BAN_PAGE_SIZE) break;

			after = bans.at(-1)!.user.id;
			page++;

			await sleep(FETCH_DELAY_MS);
		}

		guilds.set(guildId, { status: "fetched", fetchComplete, fetchedBans: userIds.size });
		fetched.set(guildId, { fetchComplete, userIds });

		const elapsed = ms(Date.now() - guildStart);
		if (fetchComplete) {
			info(`[Backfill] ${name}: ${userIds.size.toLocaleString()} bans fetched in ${elapsed}`);
		} else {
			warn(
				`[Backfill] ${name}: fetch incomplete — ${userIds.size.toLocaleString()} bans collected before failure (${elapsed})`,
			);
		}
	}

	return fetched;
}

/** A page of bans, or `null` once Discord's ban-fetch cap still holds after every retry. */
async function fetchBanPage(api: API, guildId: Snowflake, after: Snowflake | undefined): Promise<APIBan[] | null> {
	let retries = 0;
	let backoff = 1_000;

	while (true) {
		try {
			return await api.guilds.getMemberBans(guildId, { ...(after && { after }), limit: BAN_PAGE_SIZE });
		} catch (err) {
			if (
				!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.MaximumNumberOfBanFetchesHasBeenReached)
			) {
				throw err;
			}

			retries++;
			if (retries > MAX_FETCH_RETRIES) {
				error(`[Backfill] ${guildName(guildId)}: ban fetch cap exceeded after ${MAX_FETCH_RETRIES} retries`);
				return null;
			}

			warn(
				`[Backfill] ${guildName(guildId)}: ban fetch cap hit, retrying in ${ms(backoff)} (${retries}/${MAX_FETCH_RETRIES})`,
			);
			await sleep(backoff);
			backoff = Math.min(backoff * 2, MAX_FETCH_BACKOFF_MS);
		}
	}
}

function planGuilds(
	fetched: Map<Snowflake, FetchedBans>,
	unbannedUsers: Set<Snowflake>,
): UnionStats & { plans: Map<Snowflake, GuildPlan> } {
	const union = new Set<Snowflake>();
	for (const { userIds } of fetched.values()) {
		for (const userId of userIds) {
			union.add(userId);
		}
	}

	info(`[Backfill] Union: ${union.size.toLocaleString()} unique users across ${fetched.size} guilds`);

	const excludedUsers = new Set<Snowflake>();
	for (const userId of unbannedUsers) {
		if (union.delete(userId)) excludedUsers.add(userId);
	}

	if (excludedUsers.size > 0) {
		info(`[Backfill] Excluded ${excludedUsers.size} users unbanned by a moderator`);
	}

	const plans = new Map<Snowflake, GuildPlan>();

	for (const [guildId, { fetchComplete, userIds: existing }] of fetched) {
		const missing = [...union].filter((userId) => !existing.has(userId));

		if (missing.length > 0) {
			plans.set(guildId, { status: "queued", fetchComplete, nonMembers: 0, userIds: missing });
			info(`[Backfill] ${guildName(guildId)}: ${missing.length.toLocaleString()} bans missing`);
		} else {
			plans.set(guildId, { status: "synced", fetchComplete, nonMembers: 0 });
			info(`[Backfill] ${guildName(guildId)}: already synced`);
		}
	}

	return { excludedUsers, plans, unionSize: union.size };
}

/** With `botUserId`, bans only members. */
async function applyMissing(
	client: Client,
	plans: Map<Snowflake, GuildPlan>,
	applying: ApplyingState,
	botUserId: Snowflake | undefined,
): Promise<Map<Snowflake, GuildOutcome>> {
	const outcomes = new Map<Snowflake, GuildOutcome>();

	for (const [guildId, plan] of plans) {
		let checked: GuildOutcome | QueuedGuild = plan;
		if (plan.status === "queued" && botUserId) {
			checked = await leaveOutNonMembers(client, botUserId, guildId, plan, applying.guilds);
			applying.guilds.set(guildId, checked);
		}

		const outcome =
			checked.status === "queued" ? await applyGuildBans(client.api, guildId, checked, applying) : checked;
		applying.guilds.set(guildId, outcome);
		outcomes.set(guildId, outcome);
	}

	return outcomes;
}

async function leaveOutNonMembers(
	client: Client,
	botUserId: Snowflake,
	guildId: Snowflake,
	{ fetchComplete, userIds }: QueuedGuild,
	guilds: ApplyingState["guilds"],
): Promise<GuildOutcome | QueuedGuild> {
	const name = guildName(guildId);
	const start = Date.now();
	const members: Snowflake[] = [];

	for (let checked = 0; checked < userIds.length; checked += MEMBER_LOOKUP_SIZE) {
		guilds.set(guildId, {
			status: "checking",
			checked,
			fetchComplete,
			members: members.length,
			toCheck: userIds.length,
		});

		try {
			const batch = userIds.slice(checked, checked + MEMBER_LOOKUP_SIZE);
			members.push(...(await lookUpMembers(client, botUserId, guildId, batch)));
		} catch (err) {
			error(`[Backfill] ${name}: could not look up members, skipping guild`, err);
			return { status: "unchecked", fetchComplete };
		}
	}

	const nonMembers = userIds.length - members.length;
	info(
		`[Backfill] ${name}: ${members.length.toLocaleString()} of ${userIds.length.toLocaleString()} users are members (${ms(Date.now() - start)})`,
	);
	if (members.length === 0) return { status: "synced", fetchComplete, nonMembers };
	return { status: "queued", fetchComplete, nonMembers, userIds: members };
}

async function applyGuildBans(
	api: API,
	guildId: Snowflake,
	{ fetchComplete, nonMembers, userIds }: QueuedGuild,
	{ excludedUsers, guilds, unbannedUsers }: ApplyingState,
): Promise<GuildOutcome> {
	const name = guildName(guildId);
	const totalChunks = Math.ceil(userIds.length / BULK_BAN_CHUNK_SIZE);
	const progress = {
		status: "applying" as const,
		applied: 0,
		failed: 0,
		fetchComplete,
		nonMembers,
		toApply: userIds.length,
		unanswered: 0,
	};
	let unansweredChunks = 0;

	for (let i = 0; i < totalChunks; i++) {
		const planned = userIds.slice(i * BULK_BAN_CHUNK_SIZE, (i + 1) * BULK_BAN_CHUNK_SIZE);
		// Nothing may be awaited between this check and calling `performOwnAction`, or an unban could slip in between.
		// An unban can also have become incomplete again: an older ban by the bot undid it and is about to be lifted.
		for (const userId of usersWithIncompleteUnban()) unbannedUsers.add(userId);
		const unbanned = planned.filter((userId) => unbannedUsers.has(userId));
		const chunk = unbanned.length > 0 ? planned.filter((userId) => !unbannedUsers.has(userId)) : planned;

		if (unbanned.length > 0) {
			for (const userId of unbanned) {
				excludedUsers.add(userId);
			}

			progress.toApply -= unbanned.length;
			info(
				`[Backfill] ${name}: chunk ${i + 1}/${totalChunks} — skipped ${unbanned.length} users unbanned during backfill`,
			);
			if (chunk.length === 0) continue;
		}

		// The guild stays queued until its first chunk is sent, so an applying guild always has bans to apply.
		guilds.set(guildId, progress);

		forgetUnbans(chunk);

		const chunkStart = Date.now();
		try {
			const banned = await performOwnAction(guildId, chunk, () =>
				trackBulkBan(guildId, chunk, async () => {
					// Historical bans must not purge messages, unlike live sync.
					const result = await api.guilds.bulkBanUsers(
						guildId,
						{ delete_message_seconds: 0, user_ids: chunk },
						{ reason: BACKFILL_BAN_REASON },
					);
					// An empty 204 response means every user in the chunk was banned.
					return result instanceof ArrayBuffer ? chunk : result.banned_users;
				}),
			);

			progress.applied += banned.length;
			progress.failed += chunk.length - banned.length;
			unansweredChunks = 0;
		} catch (err) {
			// Mostly timeouts, network errors and statuses of 500 and above.
			if (!(err instanceof DiscordAPIError)) {
				progress.unanswered += chunk.length;
				if (++unansweredChunks < MAX_UNANSWERED_CHUNKS) {
					warn(
						`[Backfill] ${name}: no answer for chunk ${i + 1}/${totalChunks} after ${ms(Date.now() - chunkStart)}, going on with the next one: ${String(err)}`,
					);
					await sleep(UNANSWERED_CHUNK_DELAY_MS);
					continue;
				}
			}

			if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.FailedToBanUsers) {
				unansweredChunks = 0;
				progress.failed += chunk.length;
				warn(
					`[Backfill] ${name}: all ${chunk.length} users failed to ban in chunk ${i + 1}/${totalChunks} (${ms(Date.now() - chunkStart)})`,
				);
				continue;
			}

			if (
				err instanceof DiscordAPIError &&
				err.code === RESTJSONErrorCodes.MaximumNumberOfNonGuildMemberBansHasBeenExceeded
			) {
				warn(`[Backfill] ${name}: non-member ban cap hit at chunk ${i + 1}/${totalChunks}, skipping remaining`);
				return { ...progress, status: "blocked" };
			}

			error(`[Backfill] ${guildName(guildId)}: unexpected error during apply, skipping guild`, err);
			return { ...progress, status: "stopped" };
		}

		info(
			`[Backfill] ${name}: chunk ${i + 1}/${totalChunks} — ${progress.applied.toLocaleString()} banned, ${progress.failed.toLocaleString()} failed (${ms(Date.now() - chunkStart)})`,
		);
	}

	if (progress.toApply === 0) {
		info(`[Backfill] ${name}: nothing left to apply`);
		return { status: "synced", fetchComplete, nonMembers };
	}

	info(`[Backfill] ${name}: ${progress.applied.toLocaleString()}/${progress.toApply.toLocaleString()} applied`);
	return { ...progress, status: "applied" };
}
