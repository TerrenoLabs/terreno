import {modelRouter, Permissions} from "@terreno/api";
import {Todo} from "../models/todo";
import type {TodoDocument} from "../types/models/todoTypes";

export const todoRouter = modelRouter("/todos", Todo, {
  access: {resource: "todo"},
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [Permissions.IsOwner],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsOwner],
    update: [Permissions.IsOwner],
  },
  preCreate: (body, req) => {
    return {...body, ownerId: req.user?._id} as TodoDocument;
  },
  queryFields: ["completed", "ownerId"],
  queryFilter: (user) => (user ? {ownerId: user._id} : null),
  sort: "-created",
  // Local-first sync (@terreno/syncdb): stream = todos|owner:{ownerId}.
  sync: {scope: {type: "owner"}},
  validation: {
    excludeFromCreate: ["ownerId"],
    excludeFromUpdate: ["ownerId"],
    validateCreate: true,
    validateQuery: true,
    validateUpdate: true,
  },
});
