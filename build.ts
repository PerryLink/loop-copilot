/**
 * build.ts —— Bun 编译脚本
 *
 * 将 TypeScript 源码编译为 dist/ 输出。
 *
 * 用法: bun run build.ts
 * 等价: bun run build
 */

const entries = ["./src/index.ts", "./src/watchdog.ts"];
const outdir = "./dist";

console.log(`[build] Compiling ${entries.join(", ")} -> ${outdir}/`);

const result = await Bun.build({
  entrypoints: entries,
  outdir,
  target: "bun",
  minify: true,
  sourcemap: "inline",
});

if (!result.success) {
  console.error("[build] Compilation failed:");
  for (const log of result.logs) {
    console.error(`  ${log.message}`);
  }
  process.exit(1);
}

console.log(`[build] Success: ${result.outputs.length} file(s)`);
for (const output of result.outputs) {
  console.log(`  ${output.path} (${output.size} bytes)`);
}
