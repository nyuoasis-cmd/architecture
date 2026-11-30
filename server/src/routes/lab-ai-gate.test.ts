import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import type { Request, Response, Router } from 'express';

const teacherId = '00000000-0000-4000-8000-000000000101';
const sessionId = '00000000-0000-4000-8000-000000000201';
const participantId = '00000000-0000-4000-8000-000000000301';
const hubTeacherId = '00000000-0000-4000-8000-000000000401';
const trial = { allowed: true, approved: false, used: 1, limit: 5, remaining: 4, eventId: 18 };
const blocked = { allowed: false, approved: false, used: 5, limit: 5, remaining: 0, eventId: 19 };
const contactUrl = 'https://teachermate.co.kr';
const rules = '할인율과 최종가를 각각 한 줄에 씁니다.';
const ask = { question: '할인율은 어떻게 구해요?' };

let router: Router;
let studentHeaders: Record<string, string>;
let decision = trial;
let providerFails = false;
let calls: string[] = [];
let gateRequests: unknown[] = [];

const testEnv = {
  NODE_ENV: 'test',
  ANTHROPIC_API_KEY: 'provider-test-key',
  SUPABASE_URL: 'https://auth.test',
  SUPABASE_SERVICE_ROLE_KEY: 'supabase-test-key',
  HMAC_SECRET: 'participant-test-secret',
  AI_GATE_URL: 'https://gate.test/api/ai-gate',
  AI_GATE_SECRET: 'gate-test-secret',
};
const savedEnv = Object.fromEntries([...Object.keys(testEnv), 'AI_GATE_MODE'].map((key) => [key, process.env[key]]));

before(() => {
  Object.assign(process.env, testEnv);
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof globalThis.Request ? input.url : input);
    calls.push(url.pathname);
    switch (url.pathname) {
      case '/rest/v1/architecture_sessions':
        assert.equal(url.searchParams.get('id'), `eq.${sessionId}`);
        return globalThis.Response.json([{ teacher_id: teacherId }]);
      case '/auth/v1/user':
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer hub-teacher-token');
        return globalThis.Response.json({ id: hubTeacherId, aud: 'authenticated' });
      case '/api/ai-gate/consume':
        assert.equal(new Headers(init?.headers).get('x-ai-gate-secret'), 'gate-test-secret');
        gateRequests.push(JSON.parse(String(init?.body)));
        return globalThis.Response.json(decision);
      case '/api/ai-gate/refund':
        gateRequests.push(JSON.parse(String(init?.body)));
        return globalThis.Response.json({ refunded: true });
      case '/v1/messages':
        return providerFails
          ? globalThis.Response.json({ error: { message: 'Provider failed' } }, { status: 400 })
          : globalThis.Response.json({ content: [{ type: 'text', text: '할인율: 10%\n최종가: 9000' }] });
      default:
        assert.fail(`Unexpected fetch: ${url.href}`);
    }
  });

  // Load the provider and the participant signer after configuring their test credentials.
  router = (require('./lab') as typeof import('./lab')).default;
  const { signParticipantToken } = require('../lib/participant-token') as typeof import('../lib/participant-token');
  studentHeaders = { cookie: `arch_pt=${signParticipantToken({ participantId, sessionId })}` };
});

after(() => {
  mock.restoreAll();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  process.env.AI_GATE_MODE = 'enforce';
  decision = trial;
  providerFails = false;
  calls = [];
  gateRequests = [];
});

function post(path: string, body: object, headers = studentHeaders) {
  // Dispatch through the Express router without a listening socket.
  return new Promise<{ status: number; payload: unknown }>((resolve, reject) => {
    const req = {
      method: 'POST', url: path, body, ip: '127.0.0.1',
      get: (name: string) => headers[name.toLowerCase()],
    } as Request;
    let status = 200;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { resolve({ status, payload }); },
    } as Response;
    router(req, res, (error?: unknown) => reject(error ?? new Error(`Missing route: ${path}`)));
  });
}

for (const mode of [undefined, 'off']) {
  test(`mode ${mode} skips owner lookup and the gate`, async () => {
    if (mode === undefined) delete process.env.AI_GATE_MODE;
    else process.env.AI_GATE_MODE = mode;
    assert.equal((await post('/ask', ask)).status, 200);
    assert.deepEqual(calls, ['/v1/messages']);
  });
}

const routes = [
  { path: '/review', input: { draft: rules } },
  { path: '/verify', input: { rules } },
  { path: '/ask', input: ask },
  { path: '/voice', input: { text: '어떻게 시작해요?' } },
  { path: '/submit', input: { qaId: 'ch18_q04', rules } },
];

for (const route of routes) {
  test(`enforce blocks ${route.path} before the provider and uses the student's session teacher`, async () => {
    decision = blocked;
    const response = await post(route.path, { ...route.input, ownerId: hubTeacherId, teacher_id: hubTeacherId });
    assert.deepEqual(response, {
      status: 403,
      payload: {
        code: 'AI_TRIAL_EXHAUSTED',
        message: '선생님 계정의 무료 체험이 끝났습니다. 티처메이트에 문의해 주세요.',
        contactUrl,
      },
    });
    assert.deepEqual(calls, ['/rest/v1/architecture_sessions', '/api/ai-gate/consume']);
    assert.deepEqual(gateRequests, [{
      ownerId: teacherId, actor: 'student', count: true,
      app: 'architecture', action: `lab-${route.path.slice(1)}`, mode: 'enforce',
    }]);
  });
}

test('synchronous provider failure refunds the consumed trial event', async () => {
  providerFails = true;
  assert.equal((await post('/ask', ask)).status, 502);
  assert.deepEqual(calls, [
    '/rest/v1/architecture_sessions', '/api/ai-gate/consume', '/v1/messages', '/api/ai-gate/refund',
  ]);
  assert.deepEqual(gateRequests[1], { eventId: trial.eventId });
});

test('a verified teacher uses their own account even with a participant cookie', async () => {
  decision = blocked;
  const response = await post('/ask', ask, { ...studentHeaders, authorization: 'Bearer hub-teacher-token' });
  assert.deepEqual(response, {
    status: 403,
    payload: {
      code: 'AI_TRIAL_EXHAUSTED',
      message: '무료 체험 5번을 모두 쓰셨습니다. 계속 쓰려면 티처메이트에 문의해 주세요.',
      contactUrl,
    },
  });
  assert.deepEqual(calls, ['/auth/v1/user', '/api/ai-gate/consume']);
  assert.deepEqual(gateRequests, [{
    ownerId: hubTeacherId, actor: 'owner', count: true, app: 'architecture', action: 'lab-ask', mode: 'enforce',
  }]);
});

test('anonymous requests pass null and do not refund no_owner events', async () => {
  providerFails = true;
  assert.equal((await post('/ask', { ...ask, teacher_id: teacherId }, {})).status, 502);
  assert.deepEqual(calls, ['/api/ai-gate/consume', '/v1/messages']);
  assert.deepEqual(gateRequests, [{
    ownerId: null, actor: 'student', count: true, app: 'architecture', action: 'lab-ask', mode: 'enforce',
  }]);
});

test('observe forwards both model calls for one verify command after an exhausted decision', async () => {
  process.env.AI_GATE_MODE = 'observe';
  decision = blocked;
  assert.equal((await post('/verify', { rules })).status, 200);
  assert.deepEqual(calls, [
    '/rest/v1/architecture_sessions', '/api/ai-gate/consume', '/v1/messages', '/v1/messages',
  ]);
  assert.deepEqual(gateRequests, [{
    ownerId: teacherId, actor: 'student', count: true, app: 'architecture', action: 'lab-verify', mode: 'observe',
  }]);
});
