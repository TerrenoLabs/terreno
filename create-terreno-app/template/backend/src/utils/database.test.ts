import {describe, expect, it} from "bun:test";
import {freePort} from "@terreno/test";

describe("connectToMongoDB failure", () => {
  it("logs the Mongo diagnosis message when the connection fails", async () => {
    const port = await freePort();
    const proc = Bun.spawn(
      [
        "bun",
        "-e",
        'import {connectToMongoDB} from "./src/utils/database"; await connectToMongoDB().catch(() => undefined); process.exit(0);',
      ],
      {
        cwd: `${import.meta.dir}/../..`,
        env: {
          ...process.env,
          MONGO_URI: `mongodb://127.0.0.1:${port}/x?serverSelectionTimeoutMS=500`,
        },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const output = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
    await proc.exited;
    expect(output).toContain(`Nothing is listening at 127.0.0.1:${port}`);
    expect(output).toContain("terreno dev");
  }, 60_000);
});
