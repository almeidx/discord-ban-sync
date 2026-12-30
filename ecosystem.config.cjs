exports.apps = [
	{
		kill_timeout: 30_000,
		name: "discord-ban-sync",
		node_args: "--env-file=.env",
		script: "src/index.ts",
	},
];
