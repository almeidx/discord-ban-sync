import type { Snowflake } from "@discordjs/core";

export type BanAction = "ban" | "unban";

/** The reason of the backfill's bans, which tells them from all others. `backfill.ts` still repeats the literal. */
export const BACKFILL_BAN_REASON = "Historical ban sync";

// The gateway echoes every ban/unban the bot makes back to it. Echoes normally arrive within
// seconds of the API call completing; this bounds how long to wait for one that never comes
// (e.g. banning an already-banned user emits no event).
const ECHO_TTL_MS = 120_000;

/** An earlier action on the guild and user has not settled. No request was made, so no event can be the echo. */
interface Waiting {
	status: "waiting";
}

/** The API call has not settled. Matches already, since the echo may arrive before the response, and never expires. */
interface InFlight {
	status: "in-flight";
}

/** The API call succeeded. From `expiresAt` on, the echo is no longer expected and the expectation never matches. */
interface AwaitingEcho {
	status: "awaiting-echo";
	readonly expiresAt: number;
}

/**
 * Removed from {@link expectations} when an event is taken for its echo, its call fails or an opposite event supersedes
 * it. A contested ban is only marked as claimed by such an event: if a moderator caused that one, the ban may still land.
 * An expired one stays listed until such an event or the next {@link performOwnAction}.
 * {@link liftBackfillBan} adds one without a call of its own, and removes it if there was nothing to lift.
 */
interface Expectation {
	action: BanAction;
	/**
	 * How far an event that matches a ban proves to be its echo. Always "certain" on an unban. A ban becomes contested when
	 * a moderator's unban event arrives before the call has settled: if the user was still banned when the call took
	 * effect, it changed nothing, and the next ban event is a moderator banning again. That event makes it claimed.
	 */
	echo: "certain" | "claimed" | "contested";
	reason: string;
	state: AwaitingEcho | InFlight | Waiting;
}

const expectations = new Map<string, Expectation[]>();

/**
 * The bans that live sync requested, see {@link ownBanReasons}. They stay even if the call failed or the echo seems to
 * have arrived: until they expire, and longer while an action on the guild and user is still expected to echo.
 * The backfill's are left out: they are many, and all have the same reason.
 */
const liveSyncBans = new Map<string, Expectation[]>();

/** The last action requested for a guild and user, until it settles. Resolves even when that action fails. */
const lastActions = new Map<string, Promise<void>>();

/**
 * Runs `call`, which performs `action` on `userIds` in `guildId` and resolves to the ids it succeeded for.
 * {@link consumeOwnAction} expects their echoes.
 *
 * Actions that share a guild and a user run in the order they were requested, each after the earlier ones settled:
 * a request can sit out a rate limit for minutes, and would otherwise land after, and undo, a newer one.
 * `call` must therefore not wait for another own action on the same guild and user.
 *
 * `reason` is the one that `call` sends, by which a ban can be recognised later. It defaults to the backfill's;
 * live sync has to pass its own.
 */
export async function performOwnAction(
	guildId: Snowflake,
	userIds: readonly Snowflake[],
	action: BanAction,
	call: () => Promise<readonly Snowflake[]>,
	reason = BACKFILL_BAN_REASON,
): Promise<readonly Snowflake[]> {
	const keys = userIds.map((userId) => keyOf(guildId, userId));
	const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
	const earlier = new Set<Promise<void>>();
	for (const key of keys) {
		const previous = lastActions.get(key);
		// A repeated id finds this action itself.
		if (previous && previous !== settled) earlier.add(previous);
		lastActions.set(key, settled);
	}

	const requested = userIds.map((userId): [Snowflake, Expectation] => {
		const expectation: Expectation = { action, echo: "certain", reason, state: { status: "waiting" } };
		listFor(expectations, guildId, userId).push(expectation);
		if (action === "ban" && reason !== BACKFILL_BAN_REASON) listFor(liveSyncBans, guildId, userId).push(expectation);
		return [userId, expectation];
	});

	if (earlier.size > 0) await Promise.all(earlier);

	pruneExpired();

	for (const [, expectation] of requested) {
		expectation.state = { status: "in-flight" };
	}

	const pending = new Map(requested);

	let succeeded: readonly Snowflake[] = [];
	try {
		succeeded = await call();
	} finally {
		// Waiting actions resume after this block, so they see its changes to the expectations.
		for (const key of keys) {
			if (lastActions.get(key) === settled) lastActions.delete(key);
		}
		settle();

		const awaitingEcho: AwaitingEcho = { status: "awaiting-echo", expiresAt: Date.now() + ECHO_TTL_MS };
		for (const userId of succeeded) {
			const expectation = pending.get(userId);
			if (expectation) {
				// No effect if the echo already arrived: the expectation is no longer listed.
				expectation.state = awaitingEcho;
				pending.delete(userId);
			}
		}

		for (const [userId, expectation] of pending) {
			// For `liveSyncBans`: the ban may have been applied although the call failed.
			expectation.state = awaitingEcho;
			remove(guildId, userId, (candidate) => candidate === expectation);
		}
	}

	return succeeded;
}

/**
 * Whether a gateway ban/unban event is the echo of the bot's own action.
 * Completed expectations of the opposite action that the event supersedes are stale, so they are dropped.
 * Bans that have not settled when a moderator's unban arrives become contested.
 */
export function consumeOwnAction(guildId: Snowflake, userId: Snowflake, action: BanAction): boolean {
	const list = expectations.get(keyOf(guildId, userId)) ?? [];
	const now = Date.now();
	const matchIndex = list.findIndex(
		(expectation) => isExpected(expectation, action, now) && expectation.echo !== "claimed",
	);
	const match = list[matchIndex];
	const supersededEnd = matchIndex === -1 ? list.length : matchIndex;

	if (action === "unban" && matchIndex === -1) {
		for (const expectation of list) {
			if (expectation.action === "ban" && expectation.echo === "certain") expectation.echo = "contested";
		}
	}

	const contested = match?.echo === "contested";
	if (contested) match.echo = "claimed";

	remove(
		guildId,
		userId,
		(expectation, index) =>
			(index === matchIndex && !contested) ||
			(index < supersededEnd && expectation.action !== action && expectation.state.status === "awaiting-echo"),
	);
	return matchIndex !== -1;
}

/**
 * Whether a ban event may be an echo, but only of bans that are contested or claimed. Then the answer of
 * {@link consumeOwnAction} is no more than a guess, and the reason of the ban in place decides, see
 * {@link ownBanReasons}. Has to be asked first, since {@link consumeOwnAction} changes the expectations.
 */
export function isBanContested(guildId: Snowflake, userId: Snowflake): boolean {
	const now = Date.now();
	const bans = (expectations.get(keyOf(guildId, userId)) ?? []).filter((ban) => isExpected(ban, "ban", now));
	return bans.length > 0 && bans.every((ban) => ban.echo !== "certain");
}

/** The exact reasons that the bot sends with its bans of the user in the guild, or has recently sent. */
export function ownBanReasons(guildId: Snowflake, userId: Snowflake): string[] {
	const bans = liveSyncBans.get(keyOf(guildId, userId)) ?? [];
	return [BACKFILL_BAN_REASON, ...bans.map((ban) => ban.reason)];
}

/** Whether a ban by the backfill may still land, or has landed without its echo having arrived yet. */
export function isBackfillBanOpen(guildId: Snowflake, userId: Snowflake): boolean {
	const now = Date.now();
	const list = expectations.get(keyOf(guildId, userId)) ?? [];
	return list.some(
		(expectation) =>
			expectation.action === "ban" && expectation.reason === BACKFILL_BAN_REASON && !isExpired(expectation, now),
	);
}

/** Resolves once every own action requested so far for the guild and user has settled. */
export async function ownActionsSettled(guildId: Snowflake, userId: Snowflake): Promise<void> {
	await lastActions.get(keyOf(guildId, userId));
}

/**
 * Lifts a ban by the backfill that was found in place. `call` performs the unban with `reason`, as in
 * {@link performOwnAction}.
 * The unban event that came before that ban may have dropped its expectation, so its echo is expected again.
 * Should that echo have arrived already, the echo of this unban drops what is left.
 */
export async function liftBackfillBan(
	guildId: Snowflake,
	userId: Snowflake,
	reason: string,
	call: () => Promise<readonly Snowflake[]>,
): Promise<readonly Snowflake[]> {
	const echo: Expectation = {
		action: "ban",
		echo: "certain",
		reason: BACKFILL_BAN_REASON,
		state: { status: "awaiting-echo", expiresAt: Date.now() + ECHO_TTL_MS },
	};
	listFor(expectations, guildId, userId).push(echo);

	const lifted = await performOwnAction(guildId, [userId], "unban", call, reason);
	if (lifted.length === 0) {
		// Someone else lifted the ban. Left in place, this would swallow a moderator's next ban.
		remove(guildId, userId, (expectation) => expectation === echo);
	}

	return lifted;
}

function isExpected(expectation: Expectation, action: BanAction, now: number): boolean {
	return expectation.action === action && expectation.state.status !== "waiting" && !isExpired(expectation, now);
}

function isExpired({ state }: Expectation, now: number): boolean {
	return state.status === "awaiting-echo" && state.expiresAt <= now;
}

function listFor(lists: Map<string, Expectation[]>, guildId: Snowflake, userId: Snowflake): Expectation[] {
	const key = keyOf(guildId, userId);
	let list = lists.get(key);
	if (!list) {
		list = [];
		lists.set(key, list);
	}

	return list;
}

function remove(
	guildId: Snowflake,
	userId: Snowflake,
	predicate: (expectation: Expectation, index: number) => boolean,
) {
	const key = keyOf(guildId, userId);
	const remaining = expectations.get(key)?.filter((expectation, index) => !predicate(expectation, index));
	if (remaining?.length) {
		expectations.set(key, remaining);
	} else {
		expectations.delete(key);
	}
}

function pruneExpired() {
	const now = Date.now();
	for (const [key, list] of expectations) {
		const live = list.filter((expectation) => !isExpired(expectation, now));
		if (live.length === 0) {
			expectations.delete(key);
		} else if (live.length !== list.length) {
			expectations.set(key, live);
		}
	}

	for (const [key, bans] of liveSyncBans) {
		if (!expectations.has(key) && bans.every((ban) => isExpired(ban, now))) liveSyncBans.delete(key);
	}
}

function keyOf(guildId: Snowflake, userId: Snowflake) {
	return `${guildId}:${userId}`;
}
