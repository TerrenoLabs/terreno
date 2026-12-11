import {describe, expect, it} from "bun:test";
import type mongoose from "mongoose";

import {OwnerQueryFilter} from "./permissions";

// A Better Auth app's user: a mongoose 9 document, whose type has no `id` member.
type DocumentUser = mongoose.Document<mongoose.Types.ObjectId> & {admin: boolean; email: string};
type AppQueryFilter = (
  user?: DocumentUser,
  query?: Record<string, unknown>
) => Record<string, unknown> | null;

describe("OwnerQueryFilter", () => {
  it("accepts a registered user typed as a mongoose document", () => {
    const filter: AppQueryFilter = OwnerQueryFilter;
    const user = {admin: false, email: "a@example.com", id: "abc123"} as unknown as DocumentUser;
    expect(filter(user)).toEqual({ownerId: "abc123"});
  });

  it("filters nothing for an anonymous request", () => {
    expect(OwnerQueryFilter(undefined)).toBeNull();
  });

  it("leaves ownerId undefined when the user has no id", () => {
    expect(OwnerQueryFilter({})).toEqual({ownerId: undefined});
  });
});
