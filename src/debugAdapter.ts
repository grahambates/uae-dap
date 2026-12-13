import { logger } from "@vscode/debugadapter";
import { UAEDebugSession } from "./debugSession";

process.on("unhandledRejection", (reason, p) => {
  logger.error(reason + " Unhandled Rejection at Promise " + p);
});
process.on("uncaughtException", (err) => {
  logger.error("Uncaught Exception thrown: " + (err.stack ?? err.message));
  process.exit(1);
});

UAEDebugSession.run(UAEDebugSession);
