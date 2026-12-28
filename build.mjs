import { cp, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist", { recursive: true });
await Promise.all(["index.html", "styles.css", "favicon.svg"].map((file) => cp(`public/${file}`, `dist/${file}`)));
await build({
  entryPoints: ["public/app.js"],
  bundle: true,
  format: "esm",
  target: ["es2020"],
  outfile: "dist/app.js",
  minify: true,
});
