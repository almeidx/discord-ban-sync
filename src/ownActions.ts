import type { Snowflake } from "@discordjs/core";

/** The last action requested for a guild and user, until it settles. Resolves even when that action fails. */
const lastActions = new Map<string, Promise<void>>();

/**
 * Runs `call`, which bans or unbans `userIds` in `guildId`, after every earlier action on any of them there has settled.
 * A request can sit out a rate limit for minutes, and would otherwise land after, and undo, a newer one.
 * `call` must therefore not wait for another own action on the same guild and user.
 */
export async function performOwnAction<Result>(
	guildId: Snowflake,
	userIds: readonly Snowflake[],
	call: () => Promise<Result>,
): Promise<Result> {
	const keys = userIds.map((userId) => `${guildId}:${userId}`);
	const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
	const earlier = new Set<Promise<void>>();
	for (const key of keys) {
		const previous = lastActions.get(key);
		// A repeated id finds this action itself.
		if (previous && previous !== settled) earlier.add(previous);
		lastActions.set(key, settled);
	}

	if (earlier.size > 0) await Promise.all(earlier);

	try {
		return await call();
	} finally {
		for (const key of keys) {
			if (lastActions.get(key) === settled) lastActions.delete(key);
		}
		settle();
	}
}
