#!/usr/bin/env node
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'build') {
  const { buildPlugins } = await import('./build.mjs');
  const only = rest[0] && !rest[0].startsWith('-') ? rest[0] : null;
  const built = await buildPlugins({ only });
  console.log(`plugin:build 完成（${built.length} 个）`);
} else if (cmd === 'dev') {
  await import('./dev.mjs'); // Task 5 提供
} else if (cmd === 'new') {
  // pnpm plugin:new -- <id> [显示名] 展开后 argv 为 [new, --, <id>, ...]，
  // 去掉子命令与 "--" 占位再交给 scaffold.mjs（它只关心 <id> [显示名]）。
  process.argv = [...process.argv.slice(0, 2), ...rest.filter((a) => a !== '--')];
  await import('./scaffold.mjs'); // Task 7 提供
} else {
  console.error('用法: cli.mjs <build|dev|new> [参数]');
  process.exit(1);
}
