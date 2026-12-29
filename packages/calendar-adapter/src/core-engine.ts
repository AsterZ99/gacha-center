// core 引擎工厂（唯一 import gacha-calendar-core 的地方，architecture §3 边界规则 1）。
//
// apps/server 只能经本包使用 core；它不直接 import core。
/// <reference path="./gacha-core.d.ts" />
import { createEngine } from 'gacha-calendar-core';

export interface CoreEngineOptions {
  /** createNodeTransport(...) 的实例 */
  transport: unknown;
  /** core 的 get/set 契约（配置/缓存） */
  storage: unknown;
  now?: () => number;
}

export interface CoreEngineLike {
  schemaVersion: number;
  listGames(): Promise<Array<Record<string, unknown>>>;
  refresh(): Promise<{ games: Record<string, Record<string, unknown>> }>;
  selfCheck(): Promise<unknown>;
}

export function createCoreEngine(options: CoreEngineOptions): CoreEngineLike {
  return createEngine({ transport: options.transport, storage: options.storage, now: options.now });
}
