/** 统一校验错误细节：只暴露字段路径和可操作提示，不把 zod 正则/原始值透给 Web/MCP。 */
export interface ValidationIssueDetail {
  path: Array<string | number>;
  message: string;
}

export function validationIssues(issues: unknown): ValidationIssueDetail[] {
  if (!Array.isArray(issues)) return [];
  return issues.slice(0, 20).map((raw) => {
    const issue = raw as { path?: unknown; message?: unknown };
    const path = Array.isArray(issue.path)
      ? issue.path.filter((p): p is string | number => typeof p === 'string' || typeof p === 'number')
      : [];
    return { path, message: cleanMessage(issue.message) };
  });
}

function cleanMessage(value: unknown): string {
  let text = String(value ?? '');
  text = text.replace(/\/[^\s]{8,}\/[a-z]*/gi, '[正则省略]');
  return text.slice(0, 200);
}
