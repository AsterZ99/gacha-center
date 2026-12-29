import { defineConfig } from 'drizzle-kit';

// 只为离线生成 DDL（不连数据库）：drizzle-kit generate 不需要影子库，
// 这是选 drizzle 而非 prisma 的关键理由之一（NAS 上的最小权限账号通常没有 CREATE DATABASE 权限）。
export default defineConfig({
  dialect: 'mysql',
  schema: './schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'mysql://nobody@127.0.0.1:3306/gacha_center' },
});