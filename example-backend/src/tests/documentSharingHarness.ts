import {expect} from "bun:test";
import type express from "express";
import supertest from "supertest";

import {access} from "../access";
import {User} from "../models/user";
import {seedBetterAuthUserInProcess} from "../utils/betterAuthUserSeed";

const PASSWORD = "documentSharingPass123";

export const signInAs = async ({
  app,
  email,
  isAdmin,
}: {
  app: express.Application;
  email: string;
  isAdmin: boolean;
}): Promise<ReturnType<typeof supertest.agent>> => {
  await access.roles.seedDefaults();
  await seedBetterAuthUserInProcess({email, name: email, password: PASSWORD});
  const user = await User.findExactlyOne({email});
  await User.updateOne({email}, {$set: {admin: isAdmin}});
  access.invalidateCache({userId: user.id});
  const agent = supertest.agent(app);
  await agent.post("/api/auth/sign-in/email").send({email, password: PASSWORD}).expect(200);
  return agent;
};

export const uploadDocument = async (
  agent: ReturnType<typeof supertest.agent>,
  name: string
): Promise<void> => {
  const res = await agent
    .post("/documents/")
    .attach("file", Buffer.from("hello document"), {contentType: "text/plain", filename: name});
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
};
