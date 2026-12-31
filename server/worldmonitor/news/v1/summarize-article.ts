import type {
  ServerContext,
  SummarizeArticleRequest,
  SummarizeArticleResponse,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';

import { cachedFetchJsonWithMeta, getCachedJson } from '../../../_shared/redis';
import {
  CACHE_TTL_SECONDS,
  MAX_BODY_LEN,
  buildArticlePrompts,
  buildStoryAnalysisPrompts,
  getProviderCredentials,
  getCacheKey,
  selectUniqueHeadlinePairs,
} from './_shared';
import { CHROME_UA } from '../../../_shared/constants';
import { isModelUsable, isProviderAvailable, recordModelFailure, recordModelSuccess } from '../../../_shared/llm-health';
import { sanitizeHeadlinesLight, sanitizeForPrompt, sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import {
  getPremiumRpcBillingErrorType,
  resolvePremiumCallerIdentity,
} from '../../../_shared/premium-check';
import {
  markRetryableResponse,
  setResponseHeader,
} from '../../../_shared/response-headers';
import { callLlm, stripThinkingTags } from '../../../_shared/llm';
import { buildLlmCallEvent, deliverUsageEvents } from '../../../_shared/usage';

// Best-effort llm_call telemetry (#4895). This handler bypasses callLlm (the
// client picks the provider), so it emits its own events.
async function emitSummarizeLlmEvent(p: {
  provider: string; model: string; ok: boolean; durationMs: number;
  promptChars: number; usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
  reason?: string;
}): Promise<void> {
  try {
    await deliverUsageEvents([buildLlmCallEvent({
      provider: p.provider,
      model: p.model,
      stage: 'summarize-article',
      ok: p.ok,
      durationMs: p.durationMs,
      tokensTotal: p.usage?.total_tokens ?? 0,
      tokensPrompt: p.usage?.prompt_tokens ?? 0,
      tokensCompletion: p.usage?.completion_tokens ?? 0,
      promptChars: p.promptChars,
      maxTokens: 100,
      fallbackIndex: 0,
      reason: p.reason,
    })]);
  } catch { /* telemetry must never affect the summary */ }
}

// ======================================================================
// Reasoning preamble detection
// ======================================================================

export const TASK_NARRATION = /^(we need to|i need to|let me|i'll |i should|i will |the task is|the instructions|according to the rules|so we need to|okay[,.]\s*(i'll|let me|so|we need|the task|i should|i will)|sure[,.]\s*(i'll|let me|so|we need|the task|i should|i will|here)|first[, ]+(i|we|let)|to summarize (the headlines|the task|this)|my task (is|was|:)|step \d)/i;
export const PROMPT_ECHO = /^(summarize the top story|summarize the key|rules:|here are the rules|the top story is likely)/i;

export function hasReasoningPreamble(text: string): boolean {
  const trimmed = text.trim();
  return TASK_NARRATION.test(trimmed) || PROMPT_ECHO.test(trimmed);
}

// ======================================================================
// Server-side fallback for clients without a provider chain of their own
// ======================================================================

// The web client walks its own provider chain, one request per provider. The
// iOS app names a single provider and shows whatever comes back, so a dead
// provider there means no summary at all. For it the server continues the chain.
const FALLBACK_PROVIDERS = ['openrouter', 'groq', 'anthropic'];
// The cheapest current Claude: a two-sentence summary does not need the chain's
// default Sonnet, which costs 20x as much per token.
const FALLBACK_CLAUDE_MODEL = 'claude-haiku-5-5';
// The Edge runtime must start responding within 25s, so the requested provider
// and the fallback share one budget below that.
const CHAIN_BUDGET_MS = 22_000;
const CHAIN_PRIMARY_TIMEOUT_MS = 10_000;

function needsServerFallback(request: Request): boolean {
  return request.headers.get('x-wm-client')?.trim().toLowerCase() === 'ios';
}

const MAX_HEADLINE_LEN = 500;
// The digest the iOS news list is drawn from.
const IOS_DIGEST_KEY = 'news:digest:v1:full:en';

/**
 * The article description the feed digest holds for a headline, or ''. The iOS
 * app sends the headline alone, and that is too little to ground an analysis.
 */
async function findDigestSnippet(headline: string): Promise<string> {
  const digest = await getCachedJson(IOS_DIGEST_KEY).catch(() => null) as {
    categories?: Record<string, { items?: Array<{ title?: unknown; snippet?: unknown }> }>;
  } | null;
  for (const bucket of Object.values(digest?.categories ?? {})) {
    for (const item of bucket?.items ?? []) {
      if (typeof item?.title !== 'string' || typeof item.snippet !== 'string' || !item.snippet) continue;
      // Same clean-up the request's headline went through, so the two compare.
      if ((sanitizeHeadlinesLight([item.title.slice(0, MAX_HEADLINE_LEN)])[0] ?? '') === headline) {
        return sanitizeForPrompt(item.snippet.slice(0, MAX_BODY_LEN));
      }
    }
  }
  return '';
}

interface CachedSummary {
  summary: string;
  model: string;
  tokens: number;
  /** Set when a provider other than the requested one answered. */
  provider?: string;
}

// ======================================================================
// SummarizeArticle: Multi-provider LLM summarization with Redis caching
// Ported from api/_summarize-handler.js
// ======================================================================

export async function summarizeArticle(
  ctx: ServerContext,
  req: SummarizeArticleRequest,
): Promise<SummarizeArticleResponse> {
  const premiumIdentity = await resolvePremiumCallerIdentity(ctx.request);
  const isPremium = premiumIdentity.isPremium;
  const { provider, mode = 'brief', geoContext = '', variant = 'full', lang = 'en' } = req;
  const systemAppend = isPremium && typeof req.systemAppend === 'string' ? req.systemAppend : '';
  // Summarisation is NOT gated on a subscription here. That gate is the upstream
  // product's API paywall; this deployment does not sell the API. The spend it
  // was protecting is still bounded — the gateway meters every caller without a
  // confirmed paid row against DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT, keyed on
  // an address-derived principal so rotating a freely-mintable wms_ token cannot
  // reset the counter.
  //
  // `isPremium` still decides `systemAppend` above: that field appends caller
  // text to the system prompt, which is an injection surface rather than a
  // billing question.

  const MAX_HEADLINES = 10;
  const MAX_GEO_CONTEXT_LEN = 2000;

  // Bounded raw headlines — used for cache key so browser/server keys agree.
  // Only structural patterns stripped (delimiters, control chars); semantic
  // phrases kept intact to avoid mangling legitimate security news headlines.
  //
  // Zip with bodies BEFORE dropping anything: sanitizeHeadlinesLight filters
  // out entries that reduce to empty, so pairing bodies by index afterwards
  // shifted every later body one slot left and grounded each headline on the
  // PREVIOUS story's article text. Drop each headline together with its own
  // body instead, so the 1:1 association survives the filter.
  const rawBodiesIn = Array.isArray(req.bodies) ? req.bodies : [];
  const intakePairs = (req.headlines || [])
    .slice(0, MAX_HEADLINES)
    .map((h, i) => ({
      h: typeof h === 'string' ? h.slice(0, MAX_HEADLINE_LEN) : '',
      b: rawBodiesIn[i],
    }))
    .map(p => ({ h: sanitizeHeadlinesLight([p.h])[0] ?? '', b: p.b }))
    .filter(p => p.h.length > 0);

  const headlines = intakePairs.map(p => p.h);

  // geoContext gets full injection sanitization — it is free-form user text.
  const sanitizedGeoContext = sanitizeForPrompt(
    typeof geoContext === 'string' ? geoContext.slice(0, MAX_GEO_CONTEXT_LEN) : '',
  );

  // Bodies (RSS descriptions) paired 1:1 with headlines. Full injection
  // sanitisation applied — bodies are untrusted upstream text identical in
  // trust-level to geoContext. Taken from the zipped intake pairs above, so a
  // headline dropped by light sanitisation takes its own body with it rather
  // than shifting its successors'. Callers may omit bodies entirely (old
  // path) or pass a shorter/longer array (handler tolerates).
  const bodies = intakePairs.map(p =>
    typeof p.b === 'string' ? sanitizeForPrompt(p.b.slice(0, MAX_BODY_LEN)) : '',
  );

  // A billing verification that came back RETRYABLE is still surfaced: it means
  // the entitlement backend could not answer, and a caller who IS paying should
  // be told to retry rather than silently served the unverified allowance.
  const billingDenial = premiumIdentity.billingDenial;
  if (!isPremium && billingDenial?.retryable) {
    markRetryableResponse(ctx.request);
    setResponseHeader(ctx.request, 'Retry-After', String(billingDenial.retryAfterSeconds));
    setResponseHeader(ctx.request, 'X-Billing-Verification', billingDenial.code);
    return {
      summary: '',
      model: '',
      provider,
      tokens: 0,
      fallback: true,
      error: billingDenial.message,
      errorType: getPremiumRpcBillingErrorType(billingDenial),
      status: 'SUMMARIZE_STATUS_ERROR',
      statusDetail: billingDenial.code,
    };
  }

  // Provider credential check
  const skipReasons: Record<string, string> = {
    ollama: 'OLLAMA_API_URL not configured',
    groq: 'GROQ_API_KEY not configured',
    openrouter: 'OPENROUTER_API_KEY not configured',
  };

  const credentials = getProviderCredentials(provider);
  if (!credentials) {
    return {
      summary: '',
      model: '',
      provider: provider,
      tokens: 0,
      fallback: true,
      error: '',
      errorType: '',
      status: 'SUMMARIZE_STATUS_SKIPPED',
      statusDetail: skipReasons[provider] || `Unknown provider: ${provider}`,
    };
  }

  const { apiUrl, model, headers: providerHeaders, extraBody } = credentials;
  const serverFallback = needsServerFallback(ctx.request);

  // Request validation
  if (!headlines || !Array.isArray(headlines) || headlines.length === 0) {
    return {
      summary: '',
      model: '',
      provider: provider,
      tokens: 0,
      fallback: false,
      error: 'Headlines array required',
      errorType: 'ValidationError',
      status: 'SUMMARIZE_STATUS_ERROR',
      statusDetail: 'Headlines array required',
    };
  }

  try {
    // iOS opens one story at a time and has room for more than two sentences.
    // Its own cache key: the web's brief of the same headline is a shorter text.
    const wantsAnalysis = serverFallback && mode === 'brief' && headlines.length === 1;
    const cacheKey = getCacheKey(headlines, mode, sanitizedGeoContext, variant, lang, systemAppend || undefined, bodies)
      + (wantsAnalysis ? ':story-analysis' : '');

    // Single atomic call — source tracking happens inside cachedFetchJsonWithMeta,
    // eliminating the TOCTOU race between a separate getCachedJson and cachedFetchJson.
    const { data: result, source } = await cachedFetchJsonWithMeta<CachedSummary>(
      cacheKey,
      CACHE_TTL_SECONDS,
      async () => {
        const startedAt = Date.now();
        if (!serverFallback && !(await isProviderAvailable(apiUrl))) return null;
        // Full injection sanitization applied at prompt-build time only.
        // Headlines are re-sanitized here (not at cache-key time) so that
        // the cache key stays aligned with the browser while the actual
        // prompt is protected against semantic injection phrases.
        //
        // Select the prompt window from the same headline/body pairs used by
        // the cache key. Full prompt sanitization happens only after that
        // bounded selection, so a sixth story cannot become prompt-relevant
        // while remaining absent from cache identity if an earlier headline
        // sanitizes to empty or aliases another selected headline.
        const paired = headlines.map((h, i) => ({
          h,
          b: bodies[i] ?? '',
        }));
        const selectedPairs = selectUniqueHeadlinePairs(paired);
        // sanitizeForPromptLine, not sanitizeForPrompt: the latter deliberately
        // preserves a lone newline, and buildArticlePrompts joins headlines
        // with '\n' as the item delimiter, so one embedded newline in a feed
        // headline forges an extra numbered story the model reads as real.
        const sanitizedPairs = selectedPairs.map((pair) => ({
          h: sanitizeForPromptLine(pair.h),
          b: pair.b,
          // The pre-sanitization headline, i.e. the text the cache key is
          // built from. Used to break alias ties the same way the key sorts.
          keyH: pair.h,
        }));
        const nonEmpty = sanitizedPairs.filter((pair) => pair.h.length > 0);
        // Sanitization can make two distinct selected headlines identical.
        // Collapse that prompt-only alias without backfilling from outside the
        // cache-key window — and choose the survivor by the same (headline,
        // body) comparison buildSummaryCacheKey sorts on, NOT by arrival
        // order. The key is order-insensitive within the window, so an
        // arrival-order tie-break let the same key serve prompts grounded on
        // different bodies depending on which order the headlines arrived in.
        // Survivors keep request order for rendering; only the choice of
        // survivor is normalized.
        const aliasWinners = new Map<string, typeof nonEmpty[number]>();
        for (const pair of nonEmpty) {
          const current = aliasWinners.get(pair.h);
          if (
            !current
            || pair.keyH < current.keyH
            || (pair.keyH === current.keyH && pair.b < current.b)
          ) {
            aliasWinners.set(pair.h, pair);
          }
        }
        const uniquePairs = nonEmpty.filter((pair) => aliasWinners.get(pair.h) === pair);
        // Every selected headline sanitised away. Backfilling from outside the
        // cache-key window would reopen the prompt/key divergence this
        // selection exists to close, so reject instead: prompting the model
        // with zero stories would cache an invented summary under a key that
        // represents five real headlines. cacheFailures:false below keeps this
        // out of Redis, matching the other rejections in this factory.
        if (uniquePairs.length === 0) return null;
        // Preserves the existing variable name for downstream prompt
        // builder callers that expect the full sanitised-headline list.
        const promptHeadlines = nonEmpty.map((p) => p.h);
        const uniqueHeadlines = uniquePairs.map((p) => p.h);
        const uniqueBodies = uniquePairs.map((p) => p.b);
        const storyBody = wantsAnalysis
          ? uniqueBodies[0] || await findDigestSnippet(headlines[0]!)
          : '';
        // No description, no analysis: the two-sentence brief stays.
        const { systemPrompt, userPrompt } = storyBody
          ? buildStoryAnalysisPrompts(uniqueHeadlines[0]!, storyBody, { geoContext: sanitizedGeoContext, lang })
          : buildArticlePrompts(promptHeadlines, uniqueHeadlines, {
            mode,
            geoContext: sanitizedGeoContext,
            variant,
            lang,
            bodies: uniqueBodies,
          });
        const maxTokens = storyBody ? 700 : 400;

        const sanitizedAppend = systemAppend ? sanitizeForPrompt(systemAppend) : '';
        const effectiveSystemPrompt = sanitizedAppend
          ? `${systemPrompt}\n\n---\n\n${sanitizedAppend}`
          : systemPrompt;

        const callRequestedProvider = async (): Promise<CachedSummary | null> => {
          const llmStartMs = Date.now();
          const llmPromptChars = effectiveSystemPrompt.length + userPrompt.length;
          const response = await fetch(apiUrl, {
            method: 'POST',
            headers: { ...providerHeaders, 'User-Agent': CHROME_UA },
            body: JSON.stringify({
              model,
              messages: [
                { role: 'system', content: effectiveSystemPrompt },
                { role: 'user', content: userPrompt },
              ],
              temperature: 0.3,
              // A reasoning model bills its thinking against this same ceiling.
              // At 100 the Groq dashboard showed every gpt-oss-20b call returning
              // completion_tokens exactly 100 — the cap — with empty content: the
              // reasoning consumed the whole budget before a word of the answer.
              // The text itself cannot grow to fill this; the prompt caps its
              // length and a non-reasoning model still stops where it
              // stopped before. Only the thinking has room now.
              max_tokens: maxTokens,
              top_p: 0.9,
              ...extraBody,
            }),
            signal: AbortSignal.timeout(serverFallback ? CHAIN_PRIMARY_TIMEOUT_MS : 25_000),
          });

          if (!response.ok) {
            const errorText = await response.text();
            console.error(`[SummarizeArticle:${provider}] API error:`, response.status, errorText);
            recordModelFailure(apiUrl, model, response.status, errorText);
            await emitSummarizeLlmEvent({ provider, model, ok: false, durationMs: Date.now() - llmStartMs, promptChars: llmPromptChars, reason: `http_${response.status}` });
            throw new Error(response.status === 429 ? 'Rate limited' : `${provider} API error`);
          }

          // HTTP success proves provider/model compatibility. Summary validation
          // below is an application-level concern and must not preserve a stale
          // model-rejection streak.
          recordModelSuccess(apiUrl, model);

          const data = await response.json() as any;
          const tokens = (data.usage?.total_tokens as number) || 0;
          const usage = data.usage as { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number } | undefined;
          const message = data.choices?.[0]?.message;
          const rawText = typeof message?.content === 'string' ? message.content.trim() : '';
          const rawContent = stripThinkingTags(rawText);

          if (['brief', 'analysis'].includes(mode) && rawContent.length < 20) {
            console.warn(`[SummarizeArticle:${provider}] Output too short after stripping (${rawContent.length} chars), rejecting`);
            await emitSummarizeLlmEvent({ provider, model, ok: false, durationMs: Date.now() - llmStartMs, promptChars: llmPromptChars, usage, reason: 'stripped_empty' });
            return null;
          }

          if (['brief', 'analysis'].includes(mode) && hasReasoningPreamble(rawContent)) {
            console.warn(`[SummarizeArticle:${provider}] Reasoning preamble detected, rejecting`);
            await emitSummarizeLlmEvent({ provider, model, ok: false, durationMs: Date.now() - llmStartMs, promptChars: llmPromptChars, usage, reason: 'validate_reject' });
            return null;
          }

          await emitSummarizeLlmEvent({ provider, model, ok: Boolean(rawContent), durationMs: Date.now() - llmStartMs, promptChars: llmPromptChars, usage, reason: rawContent ? '' : 'empty' });
          return rawContent ? { summary: rawContent, model, tokens } : null;
        };

        if (!serverFallback) return callRequestedProvider();

        let requestedError: unknown;
        try {
          if (isModelUsable(apiUrl, model) && await isProviderAvailable(apiUrl)) {
            const summary = await callRequestedProvider();
            if (summary) return summary;
          }
        } catch (err) {
          requestedError = err;
        }

        const answer = await callLlm({
          messages: [
            { role: 'system', content: effectiveSystemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.3,
          maxTokens,
          timeoutMs: CHAIN_BUDGET_MS - (Date.now() - startedAt),
          providerOrder: FALLBACK_PROVIDERS.filter((name) => name !== provider),
          modelOverrides: { anthropic: FALLBACK_CLAUDE_MODEL },
          stage: 'summarize-article',
          validate: (content) => !['brief', 'analysis'].includes(mode)
            || (content.length >= 20 && !hasReasoningPreamble(content)),
        });
        if (answer) {
          return {
            summary: answer.content,
            model: answer.model,
            tokens: answer.tokens,
            provider: answer.provider,
          };
        }
        if (requestedError) throw requestedError;
        return null;
      },
      undefined,
      {
        // This cache key is intentionally provider-independent so a successful
        // summary can be reused across the client fallback chain. Provider-
        // local failures and in-flight work must not suppress another provider.
        shouldFetch: () => serverFallback || isModelUsable(apiUrl, model),
        cacheFailures: false,
        inflightKey: `${cacheKey}:${provider}:${model}${serverFallback ? ':chain' : ''}`,
      },
    );

    if (result?.summary) {
      const isCached = source === 'cache';
      return {
        summary: result.summary,
        model: result.model || model,
        provider: isCached ? 'cache' : (result.provider || provider),
        tokens: isCached ? 0 : (result.tokens || 0),
        fallback: false,
        error: '',
        errorType: '',
        status: isCached ? 'SUMMARIZE_STATUS_CACHED' : 'SUMMARIZE_STATUS_SUCCESS',
        statusDetail: '',
      };
    }

    return {
      summary: '',
      model: '',
      provider: provider,
      tokens: 0,
      fallback: true,
      error: 'Empty response',
      errorType: '',
      status: 'SUMMARIZE_STATUS_ERROR',
      statusDetail: 'Empty response',
    };

  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error(`[SummarizeArticle:${provider}] Error:`, error.name, error.message);
    return {
      summary: '',
      model: '',
      provider: provider,
      tokens: 0,
      fallback: true,
      error: error.message,
      errorType: error.name,
      status: 'SUMMARIZE_STATUS_ERROR',
      statusDetail: `${error.name}: ${error.message}`,
    };
  }
}
