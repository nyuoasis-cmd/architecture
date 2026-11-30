import { getTeacherAuthHeaders } from './auth';
import type { LabEvent } from './lab-shell';

export type LabFailure =
  | { kind: 'trial-exhausted'; message: string }
  | { kind: 'rate'; retryAfterSeconds: number }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'failed' };

export type LabApiResult<T> = { ok: true; data: T } | { ok: false; failure: LabFailure };

type Envelope = { code?: string; message?: string; reason?: string; retryAfterSeconds?: number };

async function post<T>(path: string, body: unknown, includeTeacherAuth = false): Promise<LabApiResult<T>> {
  const auth = includeTeacherAuth ? await getTeacherAuthHeaders().catch(() => ({})) : {};
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify(body),
    });
  } catch {
    // 🔑 네트워크가 끊긴 것도 «고장»이다.
    return { ok: false, failure: { kind: 'failed' } };
  }

  const payload = (await response.json().catch(() => null)) as (Envelope & T) | null;

  if (response.ok && payload) return { ok: true, data: payload as T };
  if (response.status === 403 && payload?.code === 'AI_TRIAL_EXHAUSTED' && typeof payload.message === 'string') {
    return { ok: false, failure: { kind: 'trial-exhausted', message: payload.message } };
  }

  const failure: LabFailure =
    response.status === 429
      ? { kind: 'rate', retryAfterSeconds: payload?.retryAfterSeconds ?? 30 }
      : response.status === 503
        ? { kind: 'unavailable', reason: payload?.reason ?? 'unknown' }
        : { kind: 'failed' };

  return { ok: false, failure };
}

export type LabReview = { good: string; issues: { where: string; why: string }[] };

export function labReview(draft: string, includeTeacherAuth: boolean) {
  return post<{ review: LabReview }>('/api/lab/review', { draft }, includeTeacherAuth);
}

export function labVerify(rules: string, includeTeacherAuth: boolean) {
  return post<{ outputs: string[] }>('/api/lab/verify', { rules }, includeTeacherAuth);
}

export function labAsk(question: string, includeTeacherAuth: boolean) {
  return post<{ answer: string }>('/api/lab/ask', { question }, includeTeacherAuth);
}

/**
 * AI 목소리 2단 — 로컬이 못 알아들은 자유 문장 해석 (SDD 결정 6).
 * 🚨 suggestedCommand 는 제안이다. 받는 쪽은 절대 대신 실행하지 않는다 — 표시까지만.
 */
export function labVoice(
  payload: { text: string; missionGoal: string; nextCommand: string },
  includeTeacherAuth: boolean,
) {
  return post<{ reply: string[]; suggestedCommand: string | null }>('/api/lab/voice', payload, includeTeacherAuth);
}

/** 체험 산출물 한 장을 계보에 쌓는다(SDD 결정 15). 'rules' 는 제출 경로가 따로 쌓는다. */
export function labSaveArtifact(kind: string, content: string) {
  return post<{ revision: number }>('/api/lab/artifact', { kind, content });
}

/**
 * 23강 졸업 묶음 — 🚨 내용은 보내지 않는다. 서버가 저장된 계보로 직접 조립·판정한다.
 * 빠진 칸(missing)은 오류가 아니라 «돌아갈 문»의 목록이다.
 */
export function labBundle() {
  return post<{ missing: string[]; revision?: number }>('/api/lab/bundle', {});
}

/**
 * 막힌 이유를 학생이 읽을 문장으로. 🚨 **다음에 무엇을 할지**까지 적는다 —
 *    「실패했습니다」만 쓰면 학생은 그저 다시 누른다.
 */
export function failureLines(failure: LabFailure): Extract<LabEvent, { kind: 'line' }>[] {
  switch (failure.kind) {
    case 'trial-exhausted':
      return [{ kind: 'line', text: failure.message, tone: 'warn', showAiTrialContact: true }];
    case 'rate':
      return [
        { kind: 'line', text: `지금 다른 친구들이 몰려 있습니다. ${failure.retryAfterSeconds}초 뒤에 다시 해 주세요.`, tone: 'warn' },
        { kind: 'line', text: '  여러분 잘못이 아니고, 쓸 수 있는 횟수가 줄어들지도 않습니다.', tone: 'dim' },
      ];
    case 'unavailable':
      return [
        { kind: 'line', text: '지금은 AI 를 부를 수 없습니다 — 실시간 호출 실패.', tone: 'bad' },
        { kind: 'line', text: '  선생님께 알려 주세요. 여러분 잘못이 아닙니다.', tone: 'dim' },
      ];
    default:
      return [
        { kind: 'line', text: '실시간 호출 실패 — 잠시 뒤 다시 해 주세요.', tone: 'bad' },
        { kind: 'line', text: '  이건 우리 쪽 문제입니다. 몇 번이고 다시 시도해도 됩니다.', tone: 'dim' },
      ];
  }
}

export type LabVerdictRow = { name: string; ok: boolean; reason?: string };
export type LabVerdict = { outputs: string[]; rows: LabVerdictRow[]; passed: number; total: number };

export function labSubmit(qaId: string, rules: string, includeTeacherAuth: boolean) {
  return post<{ revision: number; verdict: LabVerdict }>('/api/lab/submit', { qaId, rules }, includeTeacherAuth);
}

/**
 * 내가 낸 마지막 판. 🔑 화면이 열릴 때 읽어 «이어서 고치기»를 가능하게 한다 —
 *    탭을 닫았다 와도, 다른 기기에서 열어도 낸 것이 남아 있어야 한다.
 */
export async function labLatestSubmission(
  qaId: string,
): Promise<{ revision: number; rules: string; verdict: LabVerdict | null } | null> {
  try {
    const response = await fetch(`/api/lab/submission?qaId=${encodeURIComponent(qaId)}`);
    if (!response.ok) return null;
    const payload = (await response.json()) as { submission?: { revision: number; rules: string; verdict: LabVerdict | null } | null };
    return payload.submission ?? null;
  } catch {
    return null;
  }
}
