export const AI_GATE_CLIENT_VERSION = "1.0.0";

export type AiGateMode = "off" | "observe" | "enforce";

export type GateAiInput = {
  // The app server resolves this from the verified user or the class owner.
  ownerId: string | null;
  app: string;
  action: string;
  actor: "owner" | "student";
  count: boolean;
};

export type AiGateRequest = GateAiInput & { mode: Exclude<AiGateMode, "off"> };

export type AiGateResult = {
  allowed: boolean;
  approved: boolean;
  used: number;
  limit: number;
  remaining: number;
  eventId: number;
};

export type AiGateClientResult = AiGateResult | {
  allowed: true;
  approved: boolean;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  eventId: null;
};

const TIMEOUT_MS = 1_500;
const APPROVAL_TTL_MS = 5 * 60_000;
const CONTACT_URL = "https://teachermate.co.kr";
const approvedCache = new Map<string, { result: AiGateClientResult; expiresAt: number }>();
let nextCacheCleanupAt = 0;

function getMode(): AiGateMode {
  const mode = process.env.AI_GATE_MODE;
  return mode === "observe" || mode === "enforce" ? mode : "off";
}

function allowWithoutDecision(): AiGateClientResult {
  return { allowed: true, approved: false, used: null, limit: null, remaining: null, eventId: null };
}

function isGateResult(value: unknown): value is AiGateResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Partial<AiGateResult>;
  return typeof result.allowed === "boolean"
    && typeof result.approved === "boolean"
    && Number.isSafeInteger(result.used)
    && Number.isSafeInteger(result.limit)
    && Number.isSafeInteger(result.remaining)
    && typeof result.eventId === "number"
    && Number.isSafeInteger(result.eventId)
    && result.eventId > 0;
}

async function post(path: "consume" | "refund", body: AiGateRequest | { eventId: number }): Promise<unknown> {
  const baseUrl = process.env.AI_GATE_URL;
  const secret = process.env.AI_GATE_SECRET;
  if (!baseUrl || !secret?.trim()) throw new Error("AI gate URL or secret is missing");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(new URL(`/api/ai-gate/${path}`, baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ai-gate-secret": secret },
      body: JSON.stringify(body),
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`AI gate HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function gateAi(input: GateAiInput): Promise<AiGateClientResult> {
  const mode = getMode();
  if (mode === "off") return allowWithoutDecision();

  // Each app needs its own audit event even when an owner is already approved elsewhere.
  const key = JSON.stringify([process.env.AI_GATE_URL, input.app, input.ownerId]);
  const now = Date.now();
  if (now >= nextCacheCleanupAt) {
    for (const [cacheKey, approval] of approvedCache) {
      if (approval.expiresAt <= now) approvedCache.delete(cacheKey);
    }
    nextCacheCleanupAt = now + APPROVAL_TTL_MS;
  }

  const cached = approvedCache.get(key);
  if (cached && cached.expiresAt > now) return cached.result;

  try {
    const result = await post("consume", { ...input, mode });
    if (!isGateResult(result)) throw new Error("Invalid AI gate result");
    if (input.ownerId !== null && result.approved && result.allowed) {
      approvedCache.set(key, {
        result: { ...result, allowed: true, eventId: null },
        expiresAt: Date.now() + APPROVAL_TTL_MS,
      });
    }
    return mode === "observe" ? { ...result, allowed: true } : result;
  } catch (error) {
    console.error("[ai-gate] fail-open", { app: input.app, action: input.action, mode }, error);
    return allowWithoutDecision();
  }
}

export async function refundAi(eventId: number | null): Promise<boolean> {
  if (getMode() === "off" || eventId === null) return false;
  try {
    const result = await post("refund", { eventId });
    return (result as { refunded?: boolean } | null)?.refunded === true;
  } catch (error) {
    console.error("[ai-gate] refund failed", { eventId }, error);
    return false;
  }
}

type GateResponse = {
  locals: { aiGate?: AiGateClientResult } & Record<string, unknown>;
  status(code: number): { json(body: unknown): unknown };
};

export function aiGateMiddleware<Request>(
  getInput: (req: Request) => GateAiInput | Promise<GateAiInput>,
) {
  return async (req: Request, res: GateResponse, next: () => void): Promise<void> => {
    if (getMode() === "off") {
      next();
      return;
    }

    let input: GateAiInput;
    try {
      input = await getInput(req);
    } catch (error) {
      console.error("[ai-gate] fail-open", error);
      next();
      return;
    }

    const result = await gateAi(input);
    res.locals.aiGate = result;
    if (result.allowed) {
      next();
      return;
    }

    res.status(403).json({
      code: "AI_TRIAL_EXHAUSTED",
      message: input.actor === "student"
        ? "선생님 계정의 AI 무료 체험이 끝났습니다. AI를 계속 쓰려면 담당 선생님께 이 안내를 보여 주세요."
        : "회원님은 AI 무료 체험 5회를 모두 사용하셨습니다. AI를 계속 쓰려면 티처메이트에 문의해 주세요.",
      contactUrl: CONTACT_URL,
    });
  };
}
