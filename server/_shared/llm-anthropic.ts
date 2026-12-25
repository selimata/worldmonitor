import Anthropic from '@anthropic-ai/sdk';

/**
 * Claude (first-party API) as the last provider of the chain in ./llm.ts.
 *
 * Every other provider there speaks the OpenAI chat shape over fetch. This one
 * goes through the Anthropic SDK and hands back that same shape, so the chain's
 * own handling — length limits, empty content, tag stripping, the caller's
 * validate(), telemetry — runs on it unchanged.
 */

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5-6';

// Sonnet 5.6 always thinks, and thinking is billed against max_tokens. Callers
// size maxTokens for the answer alone, so the request carries this on top.
const THINKING_HEADROOM_TOKENS = 4000;

export interface AnthropicChatRequest {
  apiKey: string;
  model: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** The OpenAI chat-completion fields ./llm.ts reads. */
export interface ChatCompletionBody {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
  usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
}

export type AnthropicChatResult =
  | { ok: true; data: ChatCompletionBody }
  | { ok: false; status: number; body: string };

function buildParams(request: AnthropicChatRequest): Anthropic.MessageCreateParamsNonStreaming {
  const system = request.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n');
  const messages: Anthropic.MessageParam[] = request.messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
    }));
  return {
    model: request.model,
    max_tokens: request.maxTokens + THINKING_HEADROOM_TOKENS,
    ...(system ? { system } : {}),
    messages,
    // No temperature: Sonnet 5.6 rejects sampling parameters. Low effort keeps
    // the thinking short enough for the chain's per-attempt timeouts.
    output_config: { effort: 'low' },
  };
}

function toBody(message: Anthropic.Message): ChatCompletionBody {
  // A refusal carries no answer: left empty, the chain reports it as such.
  const content = message.stop_reason === 'refusal'
    ? ''
    : message.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
  const promptTokens = message.usage.input_tokens;
  const completionTokens = message.usage.output_tokens;
  return {
    choices: [{ message: { content }, finish_reason: message.stop_reason }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/**
 * An HTTP answer from the API becomes a result the chain can log and feed to
 * its model-health gate. Timeouts and aborts are rethrown under the names the
 * chain already recognises; anything else propagates as a fetch error.
 */
function toFailure(err: unknown): AnthropicChatResult {
  if (err instanceof Anthropic.APIUserAbortError) {
    const aborted = new Error('request aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    const timedOut = new Error('request timed out');
    timedOut.name = 'TimeoutError';
    throw timedOut;
  }
  if (err instanceof Anthropic.APIError && typeof err.status === 'number') {
    return { ok: false, status: err.status, body: String(err.message).slice(0, 300) };
  }
  throw err;
}

function clientFor(request: AnthropicChatRequest): Anthropic {
  // The chain owns fallback and the wall-clock budget, so no SDK retries.
  return new Anthropic({ apiKey: request.apiKey, timeout: request.timeoutMs, maxRetries: 0 });
}

export async function anthropicChat(request: AnthropicChatRequest): Promise<AnthropicChatResult> {
  try {
    const message = await clientFor(request).messages.create(
      buildParams(request),
      { signal: request.signal },
    );
    return { ok: true, data: toBody(message) };
  } catch (err) {
    return toFailure(err);
  }
}

/** Streaming variant: `onDelta` receives each piece of answer text as it arrives. */
export async function anthropicChatStream(
  request: AnthropicChatRequest,
  onDelta: (delta: string) => void,
): Promise<AnthropicChatResult> {
  try {
    const stream = clientFor(request).messages.stream(
      buildParams(request),
      { signal: request.signal },
    );
    stream.on('text', onDelta);
    return { ok: true, data: toBody(await stream.finalMessage()) };
  } catch (err) {
    return toFailure(err);
  }
}
