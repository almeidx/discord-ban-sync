import { type Bot, type EventContext, type GlobalHooks, isCommand, publishCommands } from "@almeidx/discore";
import { type API, type APIInteraction, InteractionType, MessageFlags, type Snowflake, Utils } from "@discordjs/core";
import { GUILD_IDS } from "./config.ts";
import { error, info, warn } from "./logger.ts";

const FAILURE_MESSAGE = "Something went wrong while running this command.";

export const hooks: GlobalHooks = {
	beforeInteraction: ({ interaction }) => isInConfiguredGuild(interaction),
	/** Returns `false`, or discore would throw the error again after this has logged it. */
	async onError(ctx, error_) {
		if (!isCommand(ctx)) return;

		error(`Failed to handle /${ctx.interaction.data.name} command`, error_);
		// After `defer`, discore's `reply` sends a follow-up message. That it answers the command is deprecated by Discord.
		const response = ctx.deferred
			? ctx.editReply({ content: FAILURE_MESSAGE })
			: ctx.reply({ content: FAILURE_MESSAGE, flags: MessageFlags.Ephemeral });
		await response.catch(() => null);
		return false;
	},
	onEventError(_ctx, error_) {
		error("Failed to handle a gateway event", error_);
	},
};

/** Registers the bot's commands globally. */
export async function registerCommands(api: API, bot: Bot, applicationId: Snowflake) {
	try {
		await publishCommands({ api, applicationId, commands: [...bot.commands.values()] });
		info("Registered global slash commands");
	} catch (error_) {
		error("Failed to register global slash commands", error_);
	}
}

/** Discore ignores commands that it does not know, which leaves the user without an answer. */
export async function answerUnknownCommand({ api, bot, event: interaction }: EventContext<APIInteraction>) {
	if (
		interaction.type !== InteractionType.ApplicationCommand ||
		!Utils.isChatInputApplicationCommandInteraction(interaction) ||
		!isInConfiguredGuild(interaction) ||
		bot.commands.has(interaction.data.name)
	) {
		return;
	}

	warn(`Received unknown command: ${interaction.data.name}`);
	await api.interactions.reply(interaction.id, interaction.token, {
		content: "Unknown command.",
		flags: MessageFlags.Ephemeral,
	});
}

function isInConfiguredGuild({ guild_id: guildId }: APIInteraction): boolean {
	return guildId !== undefined && GUILD_IDS.has(guildId);
}
