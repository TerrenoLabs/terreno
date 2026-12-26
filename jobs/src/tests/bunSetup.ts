import {registerBackendPreload} from "@terreno/test";

// A single-node replica set: the jobs service writes rows inside Mongo transactions,
// which standalone servers reject.
registerBackendPreload({
  mongo: {useReplSet: true},
  testEnv: {
    tokenIssuer: "terreno-jobs.test",
  },
});
