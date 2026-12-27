import { build } from "esbuild"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

const [source, destination, mode] = process.argv.slice(2)
if (!source || !destination) throw new Error("Expected TypeScript entry and output Wings module")
const bundle = await build({ entryPoints: [resolve(source)], bundle: true, target: "es2022", minify: true, write: false })
const module = `pub fn client_script() -> str => ${JSON.stringify(bundle.outputFiles[0].text)}\n`
if (mode === "--check") {
  if (readFileSync(destination, "utf8") !== module) throw new Error("Stale embedded client")
} else writeFileSync(destination, module)
