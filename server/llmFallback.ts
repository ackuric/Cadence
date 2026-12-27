export interface ExternalLlmResult {
  text: string;
  provider: 'Groq' | 'OpenRouter';
  model: string;
}

const DEFAULT_GROQ_MODELS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
const DEFAULT_OPENROUTER_MODELS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
];

function cleanSecret(val: string | undefined): string {
  const trimmed = (val ?? '').trim();
  if (!trimmed || /^MY_.*_KEY$/i.test(trimmed)) return '';
  return trimmed;
}

export function hasExternalLlmConfigured(): boolean {
  return Boolean(
    cleanSecret(process.env.GROQ_API_KEY) || cleanSecret(process.env.OPENROUTER_API_KEY)
  );
}

function buildTimedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('External LLM request timed out')), timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal?.reason);

  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

async function callOpenAiCompatibleJson(params: {
  provider: 'Groq' | 'OpenRouter';
  endpoint: string;
  apiKey: string;
  models: string[];
  systemInstruction: string;
  prompt: string;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  extraHeaders?: Record<string, string>;
}): Promise<ExternalLlmResult | null> {
  const {
    provider,
    endpoint,
    apiKey,
    models,
    systemInstruction,
    prompt,
    signal,
    temperature = 0.2,
    maxTokens = 4096,
    extraHeaders = {},
  } = params;

  const jsonSystem = `${systemInstruction}\n\nCRITICAL: Return ONLY a valid JSON object with no markdown fences, commentary, or trailing text.`;

  for (const model of models) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const attemptCall = async (useResponseFormat: boolean) => {
      const timed = buildTimedSignal(signal, 32_000);
      try {
        const body: Record<string, unknown> = {
          model,
          temperature,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: jsonSystem },
            { role: 'user', content: prompt },
          ],
        };
        if (useResponseFormat) {
          body.response_format = { type: 'json_object' };
        }

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            ...extraHeaders,
          },
          body: JSON.stringify(body),
          signal: timed.signal,
        });

        const rawText = await res.text();
        if (!res.ok) {
          return { ok: false as const, status: res.status, rawText };
        }

        const parsed = JSON.parse(rawText) as {
          choices?: Array<{ message?: { content?: string } }>;
          model?: string;
        };
        const content = parsed.choices?.[0]?.message?.content?.trim() ?? '';
        if (!content) {
          return { ok: false as const, status: 500, rawText: 'Empty completion content' };
        }

        return {
          ok: true as const,
          result: {
            text: content,
            provider,
            model: parsed.model || model,
          },
        };
      } finally {
        timed.cleanup();
      }
    };

    try {
      let outcome = await attemptCall(true);
      // Some free OpenRouter models reject response_format: json_object; retry once without it
      if (
        !outcome.ok &&
        outcome.status === 400 &&
        /response_format|json_object|unsupported/i.test(outcome.rawText)
      ) {
        outcome = await attemptCall(false);
      }

      if (outcome.ok) {
        console.info(`[LLM Fallback] Succeeded with ${provider} (${outcome.result.model}).`);
        return outcome.result;
      }

      console.warn(
        `[LLM Fallback] ${provider} model "${model}" failed (HTTP ${outcome.status}): ${outcome.rawText.slice(0, 160)}`
      );
      // If auth failed (401/403), skip remaining models for this provider
      if (outcome.status === 401 || outcome.status === 403) {
        break;
      }
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[LLM Fallback] ${provider} model "${model}" request error: ${msg.slice(0, 160)}`);
    }
  }

  return null;
}

export async function callExternalLlmJson(params: {
  systemInstruction: string;
  prompt: string;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
}): Promise<ExternalLlmResult | null> {
  const groqKey = cleanSecret(process.env.GROQ_API_KEY);
  const openRouterKey = cleanSecret(process.env.OPENROUTER_API_KEY);

  if (groqKey) {
    const customGroqModel = (process.env.GROQ_MODEL ?? '').trim();
    const groqModels = Array.from(
      new Set([customGroqModel, ...DEFAULT_GROQ_MODELS].filter(Boolean))
    );
    const res = await callOpenAiCompatibleJson({
      provider: 'Groq',
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: groqKey,
      models: groqModels,
      systemInstruction: params.systemInstruction,
      prompt: params.prompt,
      signal: params.signal,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
    });
    if (res) return res;
  }

  if (openRouterKey) {
    const customOrModel = (process.env.OPENROUTER_MODEL ?? '').trim();
    const openRouterModels = Array.from(
      new Set([customOrModel, ...DEFAULT_OPENROUTER_MODELS].filter(Boolean))
    );
    const appUrl = (process.env.APP_URL ?? 'https://cadence.app').trim();
    const res = await callOpenAiCompatibleJson({
      provider: 'OpenRouter',
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: openRouterKey,
      models: openRouterModels,
      systemInstruction: params.systemInstruction,
      prompt: params.prompt,
      signal: params.signal,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      extraHeaders: {
        'HTTP-Referer': appUrl,
        'X-Title': 'Cadence Job Scout',
      },
    });
    if (res) return res;
  }

  return null;
}
