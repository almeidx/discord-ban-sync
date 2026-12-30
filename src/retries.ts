import { RESTJSONErrorCodes, type Snowflake } from "@discordjs/core";
import { DiscordAPIError } from "@discordjs/rest";
import ms from "pretty-ms";
import { guildName } from "./guilds.ts";
import { info, warn } from "./logger.ts";

const MIN_DELAY_MS = 60_000;
const MAX_DELAY_MS = 3_600_000;
const MAX_REQUESTS_PER_ROUND = 100;
// Discord blocks an IP address for a while after 10,000 responses with status 401, 403 or 429 within ten minutes.
const MAX_REFUSALS_PER_ROUND = 5;

interface Retry {
	/** How often it has failed again. */
	failures: number;
	/** Whether the cap for bans of non-members stopped it the last time. */
	isCapped: boolean;
	isWanted: () => boolean;
	/** Resolves to `false` if the request was no longer wanted and not sent. Rejects if it failed again. */
	send: () => Promise<boolean>;
}

/** Times are by `performance.now()`, since the system clock can be changed. */
interface GuildRetries {
	/** When the last round with a success ended, or else when the first request failed. The delay grows with it. */
	failingSince: number;
	/** While a round runs, there is no timer. The round sets the next one when it ends. */
	isRunning: boolean;
	nextRoundAt: number;
	/** By user, the newest last. Some may no longer be wanted. */
	retries: Map<Snowflake, Retry>;
	timer: NodeJS.Timeout | undefined;
}

/** Only guilds with something to retry. */
const guilds = new Map<Snowflake, GuildRetries>();

/** Sends a failed request again in one of the guild's next rounds. Replaces an earlier one for the same user. */
export function retryLater(
	guildId: Snowflake,
	userId: Snowflake,
	retry: Pick<Retry, "isCapped" | "isWanted" | "send">,
) {
	let guild = guilds.get(guildId);
	if (!guild) {
		guild = {
			failingSince: performance.now(),
			isRunning: false,
			nextRoundAt: Infinity,
			retries: new Map(),
			timer: undefined,
		};
		guilds.set(guildId, guild);
	}

	guild.retries.delete(userId);
	guild.retries.set(userId, { ...retry, failures: 0 });
	scheduleRound(guildId, guild, MIN_DELAY_MS);
}

/** Can bring the next round forward, but never puts it off. Returns the time until then. */
function scheduleRound(guildId: Snowflake, guild: GuildRetries, delay: number): number {
	guild.nextRoundAt = Math.min(guild.nextRoundAt, performance.now() + delay);
	// The time has passed already if a request failed more than a minute before the end of a long round.
	const remaining = Math.max(Math.round(guild.nextRoundAt - performance.now()), 0);
	if (!guild.isRunning) {
		clearTimeout(guild.timer);
		guild.timer = setTimeout(() => void runRound(guildId, guild), remaining).unref();
	}

	return remaining;
}

/** Sends the guild's requests one after another, until one fails for a reason that concerns the others as well. */
async function runRound(guildId: Snowflake, guild: GuildRetries) {
	const { retries } = guild;
	guild.isRunning = true;
	guild.nextRoundAt = Infinity;

	let succeeded = 0;
	let failed = 0;
	let refused = 0;
	let isCapReached = false;
	let lastError: unknown;

	// Users who are refused for good must not hold up the others. So those that failed least often go first. Of these,
	// capped ones go last, and otherwise the newest first.
	const round = [...retries]
		.reverse()
		.sort(([, a], [, b]) => a.failures - b.failures || Number(a.isCapped) - Number(b.isCapped));
	for (const [userId, retry] of round) {
		if (retries.get(userId) !== retry || !retry.isWanted()) continue;
		// Members can still be banned, so only those that were capped before have to wait.
		if (isCapReached && retry.isCapped) continue;

		try {
			if (await retry.send()) succeeded++;
			if (retries.get(userId) === retry) retries.delete(userId);
		} catch (error_) {
			failed++;
			lastError = error_;
			retry.failures++;
			retry.isCapped = isBanCapError(error_);
			if (retry.isCapped) {
				isCapReached = true;
			} else if (concernsGuild(error_) || ++refused === MAX_REFUSALS_PER_ROUND) {
				break;
			}
		}

		if (succeeded + failed === MAX_REQUESTS_PER_ROUND) break;
	}

	for (const [userId, { isWanted }] of retries) {
		if (!isWanted()) retries.delete(userId);
	}

	guild.isRunning = false;
	if (succeeded > 0) guild.failingSince = performance.now();

	let outlook = "none left";
	if (retries.size > 0) {
		const failingFor = performance.now() - guild.failingSince;
		const remaining = scheduleRound(guildId, guild, Math.min(failingFor + MIN_DELAY_MS, MAX_DELAY_MS));
		outlook = `${retries.size.toLocaleString()} left, next round in ${ms(remaining, { secondsDecimalDigits: 0, unitCount: 1 })}`;
	} else {
		guilds.delete(guildId);
	}

	const sent = succeeded + failed;
	if (sent === 0) return;

	const summary = `${guildName(guildId)}: retried ${sent} bans and unbans, ${failed} failed again, ${outlook}`;
	if (failed > 0) {
		warn(`${summary}. Last error: ${String(lastError)}`);
	} else {
		info(summary);
	}
}

export function isBanCapError(error_: unknown): boolean {
	return (
		error_ instanceof DiscordAPIError &&
		error_.code === RESTJSONErrorCodes.MaximumNumberOfNonGuildMemberBansHasBeenExceeded
	);
}

/** Whether all other requests to the guild would fail like the one that did. */
function concernsGuild(error_: unknown): boolean {
	// Network errors, timeouts and statuses of 500 and above are no `DiscordAPIError`.
	if (!(error_ instanceof DiscordAPIError)) return true;

	// Of the others, most are `MissingPermissions`, which can mean the whole guild or only a user with a higher role.
	return (
		error_.status === 401 ||
		error_.code === RESTJSONErrorCodes.MissingAccess ||
		error_.code === RESTJSONErrorCodes.UnknownGuild
	);
}
