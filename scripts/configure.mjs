import { ensureDataDir, pluginDataDir, saveStoredArl } from "../src/config.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const fromStdin = process.argv.includes("--stdin");
  const arl = fromStdin
    ? await readStdin()
    : process.env.DEEZER_ARL?.trim();
  if (!arl) {
    console.error(
      "Uso: $env:DEEZER_ARL | node scripts/configure.mjs --stdin (o define DEEZER_ARL)",
    );
    process.exitCode = 2;
    return;
  }
  const directory = ensureDataDir(pluginDataDir());
  saveStoredArl(directory, arl);
  console.log(`ARL guardado en ${directory}`);
}

await main();
