import type { Request, Response } from 'express';
import { gateAi, refundAi, type GateAiInput } from './aiGate';
import { getBearerToken, getRequestUser } from './auth';
import { getParticipantTokenFromRequest, verifyParticipantToken } from './participant-token';
import { getSupabaseAdminClient } from './supabase';

async function resolveOwner(req: Request): Promise<Pick<GateAiInput, 'actor' | 'ownerId'>> {
  if (getBearerToken(req)) {
    const user = await getRequestUser(req);
    if (user?.source === 'supabase') return { actor: 'owner', ownerId: user.id };
  }

  const token = getParticipantTokenFromRequest(req);
  const participant = token ? verifyParticipantToken(token) : null;
  if (!participant) return { actor: 'student', ownerId: null };

  const supabase = getSupabaseAdminClient();
  if (!supabase) throw new Error('db_not_configured');
  const { data: session, error } = await supabase
    .from('architecture_sessions')
    .select('teacher_id')
    .eq('id', participant.session_id)
    .maybeSingle();
  if (error) throw error;
  return { actor: 'student', ownerId: session?.teacher_id ?? null };
}

export async function runLabAi<T>(
  req: Request,
  res: Response,
  action: 'lab-review' | 'lab-verify' | 'lab-ask' | 'lab-voice' | 'lab-submit',
  run: () => Promise<T>,
): Promise<T | null> {
  const mode = process.env.AI_GATE_MODE;
  if (mode !== 'observe' && mode !== 'enforce') return run();

  let owner: Awaited<ReturnType<typeof resolveOwner>>;
  try {
    owner = await resolveOwner(req);
  } catch (error) {
    console.error('[ai-gate] fail-open', { app: 'architecture', action, mode }, error);
    return run();
  }

  // 각 라우트는 사용자가 실행한 터미널 명령 한 건을 처리한다.
  const access = await gateAi({ ...owner, app: 'architecture', action, count: true });
  if (!access.allowed) {
    res.status(403).json({
      code: 'AI_TRIAL_EXHAUSTED',
      message: owner.actor === 'student'
        ? '선생님 계정의 무료 체험이 끝났습니다. 티처메이트에 문의해 주세요.'
        : '무료 체험 5번을 모두 쓰셨습니다. 계속 쓰려면 티처메이트에 문의해 주세요.',
      contactUrl: 'https://teachermate.co.kr',
    });
    return null;
  }

  try {
    return await run();
  } catch (error) {
    // observe에서는 would_block ID도 올 수 있다. 환불 API는 trial 이벤트만 돌려준다.
    if (owner.ownerId !== null && !access.approved && access.eventId !== null) {
      await refundAi(access.eventId);
    }
    throw error;
  }
}
