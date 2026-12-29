// API token 管理 CLI（明文只在 create 时打印一次；数据库只存 sha256）
//
//   node scripts/token.ts create --name hermes --scopes read,reminders
//   node scripts/token.ts list
//
// 后端由 ADR-019 决定：未显式配置 MariaDB 时用 SQLite（DATA_DIR/gacha.sqlite，可用 SQLITE_PATH 覆盖）。
import { openAppBackend } from '@gacha-center/database';

const cmd = process.argv[2] ?? 'list';
const arg = (name: string, fallback = '') => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const backend = await openAppBackend(process.env);
try {
  if (cmd === 'create') {
    const name = arg('name', 'cli');
    const scopes = arg('scopes', 'read').split(',').map((s) => s.trim()).filter(Boolean);
    const { client, token } = await backend.auth.createApiClient({ name, scopes });
    console.log(`[token] 已创建 client id=${client.id} name=${name} scopes=${scopes.join(',')}`);
    console.log(`[token] 明文（只显示这一次，请立刻保存到 Hermes/客户端配置）：`);
    console.log(token);
  } else if (cmd === 'list') {
    const clients = await backend.auth.listApiClients();
    for (const c of clients) {
      console.log(`${c.enabled ? '✅' : '⛔'} ${c.id}  ${c.name.padEnd(10)} [${c.scopes.join(',')}]  lastUsed=${c.lastUsedAt ? new Date(c.lastUsedAt).toISOString() : 'never'}`);
    }
  } else {
    console.error(`[token] 未知命令：${cmd}（可用：create / list）`);
    process.exitCode = 2;
  }
} finally {
  await backend.close().catch(() => {});
}
