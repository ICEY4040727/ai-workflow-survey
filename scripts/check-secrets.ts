/**
 * T053 凭据巡检：扫描 runs_dir 样例与导出/序列化产物，
 * 断言 EndpointConfig.api_key、Authorization 头与 Bearer sk- 字面量零命中。
 *
 * 用法：bun run check:secrets [额外目录或文件...]
 * 默认扫描 smoke-runs/、%APPDATA% 下的 Debate Studio runs/（若存在）。
 * 命中即非零退出；零命中输出 SUMMARY 并退出 0。
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const NEEDLES = [
  { name: "api_key", pattern: /api_key/i },
  { name: "Authorization", pattern: /authorization/i },
  { name: "Bearer sk-", pattern: /Bearer\s+sk-[A-Za-z0-9_-]{4,}/ },
] as const;

/** 收集待扫文件：目录递归取 .jsonl/.json/.txt/.md/.csv，文件直接收。 */
function collect(target: string, out: string[], depth = 0): void {
  if (depth > 6) return;
  const stat = statSync(target);
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) {
      if (name === "node_modules" || name === ".git" || name === "target") continue;
      collect(join(target, name), out, depth + 1);
    }
    return;
  }
  if (/\.(jsonl|json|txt|md|csv)$/i.test(target)) out.push(target);
}

function appDataRuns(): string | null {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  // identifier com.debatestudio.desktop → WebView2/Tauri data dir
  const candidates = [
    join(appData, "com.debatestudio.desktop", "runs"),
    join(appData, "Debate Studio", "runs"),
    join(appData, "debate-studio", "runs"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

const roots = process.argv.slice(2);
if (roots.length === 0) {
  roots.push(resolve(import.meta.dir, "..", "smoke-runs"));
  const live = appDataRuns();
  if (live) roots.push(live);
}

const files: string[] = [];
for (const root of roots) {
  if (!existsSync(root)) {
    console.log(`SKIP  ${root} (missing)`);
    continue;
  }
  collect(resolve(root), files);
}

if (files.length === 0) {
  console.error("check:secrets: no candidate files found under", roots);
  process.exit(2);
}

let hits = 0;
const hitLines: string[] = [];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const needle of NEEDLES) {
      if (needle.pattern.test(lines[i])) {
        hits++;
        const preview = lines[i].slice(0, 200).replace(/\s+/g, " ");
        hitLines.push(`${file}:${i + 1} [${needle.name}] ${preview}`);
      }
    }
  }
}

console.log(`scanned ${files.length} file(s) under ${roots.length} root(s)`);
for (const line of hitLines) console.log("HIT", line);
console.log(`SUMMARY hits=${hits} files=${files.length}`);
process.exit(hits === 0 ? 0 : 1);
