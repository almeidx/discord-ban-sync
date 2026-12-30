import { setTimeout as sleep } from "node:timers/promises";
import type { Client, Snowflake } from "@discordjs/core";
import { guildName } from "./guilds.ts";
import { warn } from "./logger.ts";

/** Discord allows 100 users per request. One of them is the bot itself. */
export const MEMBER_LOOKUP_SIZE = 99;
// Discord disconnects bots that send more than 120 gateway messages per minute.
const LOOKUP_DELAY_MS = 750;
const LOOKUP_TIMEOUT_MS = 15_000;
const MAX_LOOKUP_ATTEMPTS = 5;
const RETRY_DELAY_MS = 30_000;

/**
 * Resolves to those of up to {@link MEMBER_LOOKUP_SIZE} users who are members of the guild. Rejects if Discord does not
 * answer several times in a row.
 * Unlike the list of all members, this does not need the privileged GUILD_MEMBERS intent.
 */
export async function lookUpMembers(
	client: Client,
	botUserId: Snowflake,
	guildId: Snowflake,
	userIds: readonly Snowflake[],
): Promise<Snowflake[]> {
	for (let attempt = 1; ; attempt++) {
		try {
			const found = await requestMembers(client, guildId, [botUserId, ...userIds]);
			// The bot is a member, so without it, the answer says nothing about the others either.
			if (!found.has(botUserId)) throw new Error("The answer does not include the bot itself");

			await sleep(LOOKUP_DELAY_MS);
			return userIds.filter((userId) => found.has(userId));
		} catch (error_) {
			if (attempt === MAX_LOOKUP_ATTEMPTS) throw error_;

			warn(
				`${guildName(guildId)}: failed to look up members, trying again (${attempt}/${MAX_LOOKUP_ATTEMPTS}): ${String(error_)}`,
			);
			await sleep(RETRY_DELAY_MS);
		}
	}
}

async function requestMembers(client: Client, guildId: Snowflake, userIds: Snowflake[]): Promise<Set<Snowflake>> {
	// While the gateway reconnects, the request can wait forever to be sent, which its own timeout does not cover.
	const { promise: timedOut, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error("The request was not answered in time")), LOOKUP_TIMEOUT_MS);
	try {
		const { members } = await Promise.race([
			client.requestGuildMembers({ guild_id: guildId, user_ids: userIds }, LOOKUP_TIMEOUT_MS),
			timedOut,
		]);
		return new Set(members.map(({ user }) => user.id));
	} finally {
		clearTimeout(timer);
	}
}
