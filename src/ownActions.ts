import type { Snowflake } from "@discordjs/core";

export type BanAction = "ban" | "unban";

// The gateway echoes every ban/unban the bot makes back to it. Echoes normally arrive within
// seconds of the API call completing; this bounds how long to wait for one that never comes
// (e.g. banning an already-banned user emits no event).
const ECHO_TTL_MS = 120_000;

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
 * Removed from {@link expectations} when its echo arrives, its call fails or an opposite event supersedes it.
 * An expired one stays listed until such an event or the next {@link performOwnAction}.
 */
interface Expectation {
	action: BanAction;
	state: AwaitingEcho | InFlight;
}

const expectations = new Map<string, Expectation[]>();

/** The last action requested for a guild and user, until it settles. Resolves even when that action fails. */
const lastActions = new Map<string, Promise<void>>();

/**
 * Runs `call`, which performs `action` on `userIds` in `guildId` and resolves to the ids it succeeded for.
 * Until their echoes arrive, those events are reported as the bot's own by {@link consumeOwnAction}.
 *
 * Actions that share a guild and a user run in the order they were requested, each after the earlier ones settled:
 * a request can sit out a rate limit for minutes, and would otherwise land after, and undo, a newer one.
 * `call` must therefore not wait for another own action on the same guild and user.
 */
export async function performOwnAction(
	guildId: Snowflake,
	userIds: readonly Snowflake[],
	action: BanAction,
	call: () => Promise<readonly Snowflake[]>,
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

	// Nothing is expected while waiting: no request has been made, so any event that arrives is not its echo.
	if (earlier.size > 0) await Promise.all(earlier);

	pruneExpired();

	const pending = new Map<Snowflake, Expectation>();
	for (const userId of userIds) {
		const expectation: Expectation = { action, state: { status: "in-flight" } };
		pending.set(userId, expectation);
		listFor(guildId, userId).push(expectation);
	}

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
			remove(guildId, userId, (candidate) => candidate === expectation);
		}
	}

	return succeeded;
}

/**
 * Whether a gateway ban/unban event is the echo of the bot's own action.
 * Completed expectations of the opposite action that the event supersedes are stale, so they are dropped.
 */
export function consumeOwnAction(guildId: Snowflake, userId: Snowflake, action: BanAction): boolean {
	const list = expectations.get(keyOf(guildId, userId)) ?? [];
	const now = Date.now();
	const matchIndex = list.findIndex((expectation) => expectation.action === action && isLive(expectation, now));
	const supersededEnd = matchIndex === -1 ? list.length : matchIndex;

	remove(
		guildId,
		userId,
		(expectation, index) =>
			index === matchIndex ||
			(index < supersededEnd && expectation.action !== action && expectation.state.status === "awaiting-echo"),
	);
	return matchIndex !== -1;
}

function isLive({ state }: Expectation, now: number): boolean {
	return state.status === "in-flight" || state.expiresAt > now;
}

function listFor(guildId: Snowflake, userId: Snowflake): Expectation[] {
	const key = keyOf(guildId, userId);
	let list = expectations.get(key);
	if (!list) {
		list = [];
		expectations.set(key, list);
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
		const live = list.filter((expectation) => isLive(expectation, now));
		if (live.length === 0) {
			expectations.delete(key);
		} else if (live.length !== list.length) {
			expectations.set(key, live);
		}
	}
}

function keyOf(guildId: Snowflake, userId: Snowflake) {
	return `${guildId}:${userId}`;
}
