/** Active accounts with an open session, for suites that only need a token. */
import { ObjectId } from "mongo";
import { AccountModel } from "@Models/account.ts";
import { openSession } from "@Helpers/auth.ts";

export const createSignedIn = async (username: string) => {
  const Now = new Date();
  const Account = {
    _id: new ObjectId(),
    username,
    accountType: "personal",
    status: "active",
    email: `${username}@example.test`,
    emailVerified: true,
    phone: "+218910000000",
    displayName: username,
    passwordHash: "not-a-real-hash-not-a-real-hash",
    mustChangePassword: false,
    consent: [],
    createdAt: Now,
    updatedAt: Now,
  };
  // deno-lint-ignore no-explicit-any
  await AccountModel.collection.insertOne(Account as any);
  const { tokens } = await openSession(Account, { remember: true });
  return { id: Account._id, token: tokens.accessToken };
};
