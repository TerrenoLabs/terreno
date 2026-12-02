import {copyFileSync, existsSync} from "node:fs";
import {join} from "node:path";

interface EnsureEnvFileArgs {
  dir: string;
}

interface EnsureEnvFileResult {
  created: boolean;
}

// Copies `.env.example` to `.env` on first run so a fresh clone has working local settings
// without a tracked `.env` that could be committed with real secrets.
export const ensureEnvFile = ({dir}: EnsureEnvFileArgs): EnsureEnvFileResult => {
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  if (existsSync(envPath) || !existsSync(examplePath)) {
    return {created: false};
  }
  copyFileSync(examplePath, envPath);
  return {created: true};
};

if (import.meta.main) {
  const {created} = ensureEnvFile({dir: join(import.meta.dir, "..", "..")});
  if (created) {
    console.info("Created example-backend/.env from .env.example");
  }
}
