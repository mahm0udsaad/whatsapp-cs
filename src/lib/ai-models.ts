/**
 * One place to pick the Gemini text model for every AI feature (customer
 * bot, sales agent, order-intent extraction, satisfaction analysis, intent
 * classifier, AI manager).
 *
 * Why: `gemini-3.1-flash-lite-preview` kept returning 503 "This model is
 * currently experiencing high demand". Every caller now uses a primary model
 * plus one fallback, both overridable from the environment without a deploy
 * of new code:
 *
 *   GEMINI_TEXT_MODEL      primary   (default gemini-3.5-flash)
 *   GEMINI_FALLBACK_MODEL  fallback  (default gemini-3.5-flash-lite; "none" disables)
 */

export const DEFAULT_GEMINI_TEXT_MODEL = "gemini-3.5-flash";
export const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

type Env = Record<string, string | undefined>;

export function geminiTextModel(env: Env = process.env): string {
  return env.GEMINI_TEXT_MODEL?.trim() || DEFAULT_GEMINI_TEXT_MODEL;
}

export function geminiFallbackModel(env: Env = process.env): string | null {
  const raw = env.GEMINI_FALLBACK_MODEL?.trim();
  if (raw && raw.toLowerCase() === "none") return null;
  const fallback = raw || DEFAULT_GEMINI_FALLBACK_MODEL;
  return fallback === geminiTextModel(env) ? null : fallback;
}

/** Primary first, then the fallback (if any). */
export function geminiModelChain(env: Env = process.env): string[] {
  const fallback = geminiFallbackModel(env);
  return fallback ? [geminiTextModel(env), fallback] : [geminiTextModel(env)];
}

/**
 * Thinking adds seconds of latency on short structured replies, so we turn
 * it off where the model allows it. Some models reject `thinkingBudget: 0`
 * with 400 INVALID_ARGUMENT (verified: gemini-3.5-flash-lite; Pro models
 * always think) — for those we leave the default.
 */
export function supportsThinkingOff(model: string): boolean {
  if (/pro/i.test(model)) return false;
  if (/^gemini-3\.[5-9][^/]*-lite/i.test(model)) return false;
  return true;
}

/** `{ thinkingConfig: { thinkingBudget: 0 } }` when supported, else `{}`. */
export function thinkingOff(model: string): { thinkingConfig?: { thinkingBudget: number } } {
  return supportsThinkingOff(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {};
}

/**
 * Run `fn` with each model in the chain until one succeeds. Rethrows the last
 * error when every model failed.
 */
export async function withGeminiFallback<T>(
  label: string,
  fn: (model: string) => Promise<T>,
  chain: string[] = geminiModelChain()
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < chain.length; i++) {
    try {
      return await fn(chain[i]);
    } catch (err) {
      lastError = err;
      if (i < chain.length - 1) {
        console.warn(
          `[${label}] model ${chain[i]} failed, trying ${chain[i + 1]}:`,
          err instanceof Error ? err.message.slice(0, 200) : err
        );
      }
    }
  }
  throw lastError;
}
