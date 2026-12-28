import {
	type API,
	type APIChatInputApplicationCommandGuildInteraction,
	type Client,
	GatewayDispatchEvents,
	InteractionType,
	MessageFlags,
	type RESTPostAPIChatInputApplicationCommandsJSONBody,
	Utils,
} from "@discordjs/core";
import { GUILD_IDS } from "./config.ts";
import { error, info, warn } from "./logger.ts";

const FAILURE_MESSAGE = "Something went wrong while running this command.";

export interface Command {
	data: RESTPostAPIChatInputApplicationCommandsJSONBody;
	/** Defers the interaction ephemerally before `execute`, which must then answer with `editReply`, not `reply`. */
	deferred?: true;
	execute(api: API, interaction: APIChatInputApplicationCommandGuildInteraction): Promise<void>;
}

/** Registers `commandList` globally on login and dispatches their interactions. */
export function registerCommands(client: Client, commandList: readonly Command[]) {
	const commands = new Map(commandList.map((command) => [command.data.name, command]));

	client.on(GatewayDispatchEvents.Ready, async ({ api, data }) => {
		try {
			await api.applicationCommands.bulkOverwriteGlobalCommands(
				data.application.id,
				[...commands.values()].map((command) => command.data),
			);
			info("Registered global slash commands");
		} catch (error_) {
			error("Failed to register global slash commands", error_);
		}
	});

	client.on(GatewayDispatchEvents.InteractionCreate, async ({ api, data }) => {
		if (
			!Utils.isGuildInteraction(data) ||
			!GUILD_IDS.has(data.guild_id) ||
			data.type !== InteractionType.ApplicationCommand ||
			!Utils.isChatInputApplicationCommandInteraction(data)
		) {
			return;
		}

		const interaction = data as APIChatInputApplicationCommandGuildInteraction;
		const name = interaction.data.name;

		try {
			const command = commands.get(name);
			if (!command) {
				warn(`Received unknown command: ${name}`);
				await api.interactions.reply(interaction.id, interaction.token, {
					content: "Unknown command.",
					flags: MessageFlags.Ephemeral,
				});
			} else if (command.deferred) {
				await api.interactions.defer(interaction.id, interaction.token, { flags: MessageFlags.Ephemeral });
				await executeDeferred(command, api, interaction);
			} else {
				await command.execute(api, interaction);
			}
		} catch (error_) {
			error(`Failed to handle /${name} command`, error_);
			await api.interactions
				.reply(interaction.id, interaction.token, {
					content: FAILURE_MESSAGE,
					flags: MessageFlags.Ephemeral,
				})
				.catch(() => null);
		}
	});
}

/** Handles its own failures: `interaction` is already deferred, so the caller's `reply` would be rejected. */
async function executeDeferred(
	command: Command,
	api: API,
	interaction: APIChatInputApplicationCommandGuildInteraction,
): Promise<void> {
	try {
		await command.execute(api, interaction);
	} catch (error_) {
		error(`Failed to handle /${command.data.name} command`, error_);
		await api.interactions
			.editReply(interaction.application_id, interaction.token, { content: FAILURE_MESSAGE })
			.catch(() => null);
	}
}
