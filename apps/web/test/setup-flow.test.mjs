// 首次设置流程纯逻辑单测（不依赖 DOM；随 gate 一起跑）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultClientDrafts, toggleDraftEnabled, enabledDrafts, buildSetupClients, validateSetupDrafts,
  setupErrorMessage, isAlreadyCompleted, bootstrapAction, setupStatusAction, splitGrantedClients,
} from '../src/lib/setup-flow.ts';

describe('默认客户端草稿', () => {
  it('默认创建 Web 控制台（必需）+ 外部 Agent（可选），scope 符合契约', () => {
    const drafts = defaultClientDrafts();
    assert.equal(drafts.length, 2);
    assert.deepEqual(drafts[0].scopes, ['read', 'write', 'reminders', 'review']);
    assert.equal(drafts[0].required, true);
    assert.equal(drafts[1].scopes.join(','), 'read,reminders');
    assert.equal(drafts[1].required, false);
  });

  it('必需客户端不能被取消勾选', () => {
    const drafts = toggleDraftEnabled(defaultClientDrafts(), 'web', false);
    assert.equal(enabledDrafts(drafts).some((d) => d.key === 'web'), true);
  });

  it('Agent 可以取消勾选，只提交 Web', () => {
    const drafts = toggleDraftEnabled(defaultClientDrafts(), 'agent', false);
    const clients = buildSetupClients(drafts);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].name, 'Web 控制台');
  });
});

describe('提交前校验', () => {
  it('默认草稿通过', () => {
    assert.equal(validateSetupDrafts(defaultClientDrafts()), null);
  });

  it('名称为空报错，提交时名称去空格', () => {
    const drafts = defaultClientDrafts();
    drafts[1].name = '   ';
    assert.match(String(validateSetupDrafts(drafts)), /不能为空/);
    drafts[1].name = '  Hermes  ';
    assert.equal(buildSetupClients(drafts)[1].name, 'Hermes');
  });

  it('缺少 Web 控制台被拒绝', () => {
    const drafts = [{ key: 'agent', name: 'Hermes', scopes: ['read'], enabled: true, required: false }];
    assert.match(String(validateSetupDrafts(drafts)), /Web 控制台/);
  });
});

describe('错误码 → 中文提示', () => {
  it('403 / invalid_setup_token', () => {
    assert.match(setupErrorMessage({ status: 403, code: 'invalid_setup_token' }), /口令不正确/);
  });
  it('409 / setup_already_completed', () => {
    assert.match(setupErrorMessage({ status: 409, code: 'setup_already_completed' }), /已完成/);
    assert.equal(isAlreadyCompleted({ status: 409 }), true);
  });
  it('网络错误', () => {
    assert.match(setupErrorMessage({ status: 0, code: 'network_error' }), /无法连接/);
  });
  it('400 校验失败带上服务端 message', () => {
    assert.match(setupErrorMessage({ status: 400, message: 'clients 至少 1 个' }), /clients 至少 1 个/);
  });
  it('未知错误回退', () => {
    assert.match(setupErrorMessage({ status: 500, message: 'boom' }), /boom/);
    assert.match(setupErrorMessage(null), /稍后重试/);
  });
});

describe('启动引导决策', () => {
  it('已有 token 不跳设置页', () => {
    assert.equal(bootstrapAction({ hasToken: true, needsSetup: true }), 'stay');
  });
  it('无 token + needsSetup=true 跳设置页', () => {
    assert.equal(bootstrapAction({ hasToken: false, needsSetup: true }), 'goto-setup');
  });
  it('无 token + needsSetup=false 保持现状', () => {
    assert.equal(bootstrapAction({ hasToken: false, needsSetup: false }), 'stay');
  });
  it('status 查询失败（null）不误跳', () => {
    assert.equal(bootstrapAction({ hasToken: false, needsSetup: null }), 'stay');
  });
});

describe('设置页 status 决策', () => {
  it('需要设置显示表单，已完成回首页，查询失败显示错误', () => {
    assert.equal(setupStatusAction({ ok: true, needsSetup: true }), 'show-form');
    assert.equal(setupStatusAction({ ok: true, needsSetup: false }), 'redirect-home');
    assert.equal(setupStatusAction({ ok: false }), 'show-error');
  });
});

describe('完成响应拆分 Web / Agent token', () => {
  const drafts = defaultClientDrafts();
  it('按下标取 Web token，其余为 Agent', () => {
    const granted = [
      { id: 'c_web', name: 'Web 控制台', scopes: ['read'], token: 'web-token' },
      { id: 'c_agent', name: '外部 Agent（Hermes）', scopes: ['read'], token: 'agent-token' },
    ];
    const split = splitGrantedClients(granted, drafts);
    assert.equal(split.webToken, 'web-token');
    assert.equal(split.agentGrants.length, 1);
    assert.equal(split.agentGrants[0].token, 'agent-token');
  });

  it('仅提交 Web 时没有 Agent token', () => {
    const onlyWeb = toggleDraftEnabled(drafts, 'agent', false);
    const split = splitGrantedClients([{ id: 'c_web', name: 'Web 控制台', scopes: ['read'], token: 'w' }], onlyWeb);
    assert.equal(split.webToken, 'w');
    assert.equal(split.agentGrants.length, 0);
  });
});
