import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const settings = {
  absWorkingDir: root,
  bundle: true,
  platform: "neutral",
  format: "iife",
  globalName: "sdk",
  target: "es2022",
};

// Keep the inline workflow API available without triggering a Wrangler watch loop.
const { outputFiles } = await build({ ...settings, entryPoints: ["src/resonate/engine.ts"], write: false });
const file = new URL("src/resonate/engine.generated.ts", import.meta.url);
const inline = `export default ${JSON.stringify(outputFiles[0].text)};\n`;
if (await readFile(file, "utf8").catch(() => undefined) !== inline) await writeFile(file, inline);

const entry = process.argv[2];
if (entry) {
  await build({
    ...settings,
    stdin: {
      contents: `export * from "./src/resonate/engine.ts"; export * as workflows from ${JSON.stringify(entry)};`,
      resolveDir: root,
    },
    outfile: "generated/workflows.txt",
  });
}
