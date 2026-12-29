// 待办读路径的服务端接线：路由参数 → 数据库仓库。
// 单独成文件是为了让 startup 组装和回归测试使用同一组参数映射，避免“路由支持了、入口漏传”。
import { countTodos, listTodos } from '@gacha-center/database';
import type { DbClient, ListTodosOptions, TodoRow } from '@gacha-center/database';

export interface TodoReadInput {
  userId: string;
  statuses?: string[];
  gameServerIds?: string[];
  includeNeedsReview?: boolean;
  offset?: number;
  limit?: number;
}

export function todoReadDeps(conn: DbClient) {
  const map = (input: TodoReadInput) => ({
    userId: input.userId,
    statuses: input.statuses as never,
    gameServerIds: input.gameServerIds,
    includeNeedsReview: input.includeNeedsReview,
    offset: input.offset,
  });
  return {
    listTodos: (input: TodoReadInput & { limit: number }) => listTodos(conn, { ...map(input), limit: input.limit }),
    countTodos: (input: TodoReadInput) => countTodos(conn, map(input)),
  };
}

/** 已绑定后端（`AppBackend.listTodos/countTodos`，无连接首参）的待办读接线。 */
export interface TodoReadRepository {
  listTodos: (options?: ListTodosOptions) => Promise<TodoRow[]>;
  countTodos: (options?: ListTodosOptions) => Promise<number>;
}

export function todoReadBackend(repo: TodoReadRepository) {
  const map = (input: TodoReadInput): ListTodosOptions => ({
    userId: input.userId,
    statuses: input.statuses,
    gameServerIds: input.gameServerIds,
    includeNeedsReview: input.includeNeedsReview,
    offset: input.offset,
  });
  return {
    listTodos: (input: TodoReadInput & { limit: number }) => repo.listTodos({ ...map(input), limit: input.limit }),
    countTodos: (input: TodoReadInput) => repo.countTodos(map(input)),
  };
}
