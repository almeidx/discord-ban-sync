import { defineCommand } from "@almeidx/discore";
import { MessageFlags, type Snowflake } from "@discordjs/core";
import ms from "pretty-ms";

const DISCORD_EPOCH_MS = 1_420_070_400_000n;

export const pingCommand = defineCommand({
	data: {
		description: "Checks the bots ping to the Discord servers",
		name: "ping",
	},
	async handler(ctx) {
		await ctx.defer({ flags: MessageFlags.Ephemeral });
		const reply = await ctx.fetchReply();
		const latency = ms(snowflakeTimestamp(reply.id) - snowflakeTimestamp(ctx.interaction.id));

		await ctx.editReply({ content: `Latency: **${latency}**` });
	},
});

function snowflakeTimestamp(snowflake: Snowflake): number {
	return Number((BigInt(snowflake) >> 22n) + DISCORD_EPOCH_MS);
}
