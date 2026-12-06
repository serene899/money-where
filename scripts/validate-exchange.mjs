#!/usr/bin/env node
// 转交给仓库内官方校验工具（草案 v0.1.2）。不修改 program/ 下的文件。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const PROGRAM = process.env.LIFEOS_PROGRAM_DIR || '/workspace/lifeos/program';
const tool = `${PROGRAM}/exchange/tooling/validate.mjs`;
if (!existsSync(tool)) {
  console.error(`找不到官方校验工具：${tool}`);
  process.exit(2);
}
const r = spawnSync(process.execPath, [tool, ...process.argv.slice(2)], { stdio: 'inherit', cwd: `${PROGRAM}/exchange/tooling` });
process.exit(r.status ?? 1);
