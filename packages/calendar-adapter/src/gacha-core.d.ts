// gacha-calendar-core（MIT）是单文件 ESM，不带类型声明；这里只声明本适配层用到的最小面。
declare module 'gacha-calendar-core' {
  export function createEngine(options: {
    transport: unknown;
    storage: unknown;
    now?: () => number;
  }): {
    schemaVersion: number;
    listGames(): Promise<Array<Record<string, unknown>>>;
    refresh(): Promise<{ games: Record<string, Record<string, unknown>> }>;
    selfCheck(): Promise<unknown>;
  };
}
