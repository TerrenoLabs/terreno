import {checkModelsStrict, logger, TerrenoApp} from "@terreno/api";
import type express from "express";
import {usersRouter} from "./api/users";
import {User} from "./models/user";
import {connectToMongoDB} from "./utils/database";

const isDeployed = process.env.NODE_ENV === "production";

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  logger.info(`Starting {{appDisplayName}} server on port ${process.env.PORT || 4000}`);

  if (!isDeployed) {
    checkModelsStrict();
  }

  return new TerrenoApp({
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    skipListen,
    userModel: User,
  })
    .register(usersRouter)
    .start();
};

start().catch((error) => {
  logger.error(`Fatal error starting server: ${error}`);
});
