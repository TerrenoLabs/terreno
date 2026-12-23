import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "@terreno/api";
import type mongoose from "mongoose";

// biome-ignore lint/complexity/noBannedTypes: No methods.
type TodoMethods = {};

interface TodoStatics
  extends FindExactlyOnePlugin<TodoDocument>,
    FindOneOrNonePlugin<TodoDocument> {}

export interface TodoModel extends mongoose.Model<TodoDocument, object, TodoMethods>, TodoStatics {}

// Todos are synced via @terreno/syncdb, so _id is a String (offline clients mint ids).
export interface TodoDocument extends mongoose.Document<string>, TodoMethods {
  _id: string;
  title: string;
  completed: boolean;
  ownerId: mongoose.Types.ObjectId;
  created: Date;
  updated: Date;
  deleted: boolean;
}
