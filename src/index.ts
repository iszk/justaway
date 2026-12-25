import { serve } from "@hono/node-server";
import pino from "pino";
import { createApp } from "./api.ts";
import { loadConfig } from "./config.ts";
import { Jobs } from "./jobs.ts";

let logger = pino();
try {
	const config = await loadConfig(
		process.argv[2] ?? "justaway.yaml",
		process.env.JUSTAWAY_TOKEN,
	);
	logger = pino({ level: config.server.logLevel });
	const jobs = new Jobs(config.projects, config.jobs, logger);
	const app = createApp(jobs, config.token, logger);
	const server = serve(
		{
			fetch: app.fetch,
			hostname: config.server.host,
			port: config.server.port,
		},
		({ address, port }) => {
			logger.info({ address, port }, "Server started");
		},
	);
	server.on("error", (err) => {
		logger.error({ err }, "Server failed");
		process.exitCode = 1;
		void jobs.stop();
	});
	const stop = async (signal: NodeJS.Signals) => {
		logger.info({ signal }, "Server stopping");
		const closed = new Promise<void>((resolve) =>
			server.close(() => resolve()),
		);
		await Promise.all([closed, jobs.stop()]);
		logger.info("Server stopped");
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
} catch (err) {
	logger.error({ err }, "Startup failed");
	process.exitCode = 1;
}
