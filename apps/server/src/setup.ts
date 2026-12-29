// 首次设置服务（D4 快速安装）：一次性设置口令 → 创建初始 API 客户端并返回明文 token（仅一次）。
//
// 契约（packages/shared/src/setup.ts）：
//   · GET  /api/v1/setup/status   （public）→ { needsSetup, setupTokenReady }
//   · POST /api/v1/setup/complete （public；受一次性设置口令保护）→ 创建 1–5 个客户端
//   · 设置完成后入口关闭：已有客户端或已写 .setup-complete 标记 → 再次调用 409。
//
// 并发/失败语义（D4 复审）：
//   · 「首次完成判定 + 整批客户端写入」在同一事务内由 `backend.auth.createSetupClients` 原子完成
//     （SQLite: BEGIN IMMEDIATE 事务内 COUNT+INSERT；MariaDB: GET_LOCK + 事务内 COUNT…FOR UPDATE+INSERT）。
//     两个并发请求只有一个 `completed=true`，另一个 409；**绝不重复签发**。
//   · 整批写入失败 → 不落任何客户端、不写 .setup-complete 标记、不删除 setup-token，请求失败；可安全重试。
//   · 拿到 `completed=true` 之后才写标记/删口令文件/返回明文 token。此时数据库已有客户端、入口已关闭，
//     所以**提交后的文件写入/清理失败只记录告警，仍返回已签发的明文 token**（否则用户拿不到令牌且重试 409）。
//   · 一次性口令文件「先完整写入临时文件，再用 `link`(不覆盖) 原子发布」：不会出现半截/空口令文件；
//     并发 status 只有一个请求发布成功并打印口令，其余读已存在口令（不重复打印）。
//   · `.setup-complete` 只有在是普通文件时才算完成标记；若该路径被目录/损坏对象占用，则忽略并按未完成处理。
//
// 口令来源（优先级）：env.GC_SETUP_TOKEN（trim 后 ≥8 字符）→ DATA_DIR/setup-token 文件；
// 需要设置但两者都没有 → 生成随机口令写入 setup-token（mode 0600）并 log 明确提示（仅首次）。
// 说明：明文 token / 口令只出现在进程日志与本次响应里，不落库（库里只存 sha256）。
import { statSync } from 'node:fs';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppBackend } from '@gacha-center/database';

export interface SetupLogger {
  (message: string): void;
}

export interface SetupServiceDeps {
  /** 数据目录：setup-token 与 .setup-complete 标记都在这里（SQLite 时与库同目录）。 */
  dataDir: string;
  backend: AppBackend;
  env?: NodeJS.ProcessEnv;
  log?: SetupLogger;
}

export interface SetupClientInput {
  name: string;
  scopes: string[];
}

export interface SetupCompleteInput {
  setupToken: string;
  clients: SetupClientInput[];
}

export interface SetupGrantedClient {
  id: string;
  name: string;
  scopes: string[];
  token: string;
}

export interface SetupService {
  status(): Promise<{ needsSetup: boolean; setupTokenReady: boolean }>;
  complete(input: SetupCompleteInput): Promise<{ completed: true; clients: SetupGrantedClient[] }>;
}

/** 携带 HTTP 语义的设置错误（路由据此映射状态码；错误体用 errorResponseSchema）。 */
export class SetupError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const MIN_TOKEN_LENGTH = 8;
const SETUP_TOKEN_FILE = 'setup-token';
const SETUP_COMPLETE_MARKER = '.setup-complete';

/** 常量时间比较（长度不同直接 false，避免 timingSafeEqual 抛错）。 */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function createSetupService(deps: SetupServiceDeps): SetupService {
  const { dataDir, backend } = deps;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((message: string) => console.log(message));
  const tokenPath = join(dataDir, SETUP_TOKEN_FILE);
  const markerPath = join(dataDir, SETUP_COMPLETE_MARKER);

  /** 只有普通文件才算有效的完成标记（目录/损坏对象不算，避免空目录把入口卡死）。 */
  const hasCompleteMarker = (): boolean => {
    try {
      return statSync(markerPath).isFile();
    } catch {
      return false;
    }
  };

  const envToken = (): string | null => {
    const raw = env.GC_SETUP_TOKEN?.trim();
    return raw && raw.length >= MIN_TOKEN_LENGTH ? raw : null;
  };

  const readFileToken = async (): Promise<string | null> => {
    try {
      const raw = (await readFile(tokenPath, 'utf8')).trim();
      return raw.length >= MIN_TOKEN_LENGTH ? raw : null;
    } catch {
      return null;
    }
  };

  const needsSetup = async (): Promise<boolean> =>
    (await backend.auth.countApiClients()) === 0 && !hasCompleteMarker();

  /**
   * 先完整写入临时文件，再以 `link`（不覆盖已有文件）原子发布为正式口令文件。
   * 这样正式文件要么不存在、要么内容完整；进程在写入中途崩溃只会留下临时文件，不会留下空口令。
   * @returns true=本次发布成功；false=正式文件已存在（由别的请求先发布）
   */
  const publishTokenFile = async (token: string): Promise<boolean> => {
    const tmpPath = join(dataDir, `.setup-token.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
    await writeFile(tmpPath, token, { encoding: 'utf8', mode: 0o600 });
    try {
      await link(tmpPath, tokenPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally {
      await rm(tmpPath, { force: true }).catch(() => { /* 临时文件清理失败不影响结果 */ });
    }
  };

  // 同进程内的口令生成串行化（SQLite 单实例：避免多个并发请求在「清理历史空文件」阶段互相踩踏）。
  let tokenLock: Promise<unknown> = Promise.resolve();
  const withTokenLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tokenLock.then(fn, fn);
    tokenLock = run.then(() => undefined, () => undefined);
    return run;
  };

  /**
   * 原子生成一次性口令（仅首次需要设置且无 env/文件口令时调用）。
   * · 已有完整口令 → 直接返回（不重复打印）；
   * · 否则发布本请求生成的完整口令；若正式文件已存在但读不出有效口令（历史遗留的空/损坏文件），
   *   在同一把锁内安全清理后重试，保证「重启后能自愈」。
   */
  const generateToken = (): Promise<string> => withTokenLock(async () => {
    await mkdir(dataDir, { recursive: true });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await readFileToken();
      if (existing) return existing;
      const token = randomBytes(16).toString('hex');
      if (await publishTokenFile(token)) {
        log(`[setup] 已生成一次性设置口令（文件：${tokenPath}）：${token}`);
        log('[setup] 请打开 Web 设置页或用 POST /api/v1/setup/complete 完成首次设置；完成后此口令将失效。');
        return token;
      }
      // 正式文件存在但内容无效（例如旧版本中途退出留下的空文件）：清理后重试发布。
      const retriedExisting = await readFileToken();
      if (retriedExisting) return retriedExisting;
      await rm(tokenPath, { force: true }).catch(() => { /* 可能已被删除 */ });
    }
    throw new Error('无法创建或读取一次性设置口令文件（并发竞争或磁盘异常）');
  });

  return {
    async status() {
      const needs = await needsSetup();
      if (envToken()) return { needsSetup: needs, setupTokenReady: true };
      if (await readFileToken()) return { needsSetup: needs, setupTokenReady: true };
      if (needs) {
        await generateToken();
        return { needsSetup: true, setupTokenReady: true };
      }
      return { needsSetup: needs, setupTokenReady: false };
    },

    async complete(input) {
      // ① 已完成的快速拒绝（不触碰数据库；与并发完成后的 409 语义一致）。
      if (!(await needsSetup())) {
        throw new SetupError('setup_already_completed', 409, '首次设置已完成，入口已关闭');
      }
      // ② 校验口令（失败 403，不触碰数据库）。
      const expected = envToken() ?? (await readFileToken()) ?? (await generateToken());
      if (!constantTimeEqual(input.setupToken, expected)) {
        throw new SetupError('invalid_setup_token', 403, '设置口令不正确');
      }
      // ③ 原子：首次完成判定 + 整批写入在同一事务内（并发请求在此串行，只有一个 completed=true）。
      const normalized = input.clients.map((client) => ({
        name: client.name,
        scopes: [...new Set(client.scopes)],
      }));
      const result = await backend.auth.createSetupClients(normalized);
      if (!result.completed) {
        // 另一个并发请求（或其它进程）已完成首次设置：本次未写入任何行，返回 409。
        throw new SetupError('setup_already_completed', 409, '首次设置已完成，入口已关闭');
      }
      // ④ 整批已提交 → 写完成标记、删一次性口令文件，然后返回明文 token。
      //    数据库里已有客户端（入口已关闭），这两件文件操作的失败**只告警**，绝不能吞掉已签发的令牌
      //    （否则用户拿不到 token，重试又因 count>0 得到 409）。
      try {
        await mkdir(dataDir, { recursive: true });
        await writeFile(markerPath, `${new Date().toISOString()}\n`, 'utf8');
      } catch (error) {
        log(`[setup] 警告：首次设置已完成，但写完成标记失败（${(error as Error).message}）；数据库已有客户端，入口仍关闭。`);
      }
      try {
        await rm(tokenPath, { force: true });
      } catch (error) {
        log(`[setup] 警告：首次设置已完成，但删除一次性口令文件失败（${(error as Error).message}）。`);
      }
      return {
        completed: true,
        clients: result.clients.map((c) => ({
          id: c.id,
          name: c.name,
          scopes: c.scopes,
          token: c.token,
        })),
      };
    },
  };
}
