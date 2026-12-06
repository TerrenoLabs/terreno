import type {UserDocument} from "./models/userTypes";

// Tells @terreno/api the app's user type, so `user` in actions, permissions and query
// filters is a UserDocument without a cast.
declare module "@terreno/api" {
  interface TerrenoRegister {
    user: UserDocument;
  }
}
