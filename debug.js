import { CATEGORIES, DIRECTIONS } from './model.js';

const JOURNAL_LIMIT = 240;
const EVENTS = new Set(['analysis_started', 'analysis_completed', 'analysis_failed', 'analysis_waiting', 'analysis_skipped',
    'analysis_discarded', 'analysis_interrupted', 'reminder_used']);
const REASONS = new Set(['empty_roleplay_reply', 'profile_unavailable', 'no_profile_selected', 'below_interval', 'other_generation',
    'scope_changed', 'context_edited', 'token_limit', 'filtered', 'empty_analysis_reply', 'timeout', 'main_generation_started',
    'profile_changed', 'prompt_preparation_failed', 'invalid_analysis_json', 'no_valid_facts', 'fact_write_failed', 'context_limit',
    'authorization_failed', 'rate_limited', 'upstream_timeout', 'server_error', 'request_rejected', 'network_error', 'request_failed']);
const COUNTERS = ['request', 'reply', 'through', 'durationMs', 'httpStatus', 'queuedMs', 'firstContextReply', 'contextMessages',
    'contextLimit', 'analysisInterval', 'interval', 'newMessages', 'existingFacts', 'outputTokenLimit', 'outputCharacters',
    'inputTokens', 'outputTokens', 'reasoningTokens', 'proposed', 'duplicateOrRemoved', 'added', 'merged', 'storedFacts', 'pairSlot'];
const REJECTIONS = ['shape', 'text', 'offTopic', 'evidence', 'oldEvidence', 'overLimit'];

export function journalFor(metadata, create = false) {
    if (!metadata) return null;
    const existing = metadata.firsthand?.debug;
    if (Array.isArray(existing?.entries)) {
        if (create && (!Number.isSafeInteger(existing.nextRequest) || existing.nextRequest < 1)) existing.nextRequest = 1;
        return existing;
    }
    if (!create) return null;
    metadata.firsthand ??= { pairs: {} };
    metadata.firsthand.debug = { nextRequest: 1, entries: [] };
    return metadata.firsthand.debug;
}

export function appendDebug(journal, event, details) {
    if (!journal) return;
    journal.entries.push({ time: new Date().toISOString(), event, ...details });
    if (journal.entries.length > JOURNAL_LIMIT) journal.entries.splice(0, journal.entries.length - JOURNAL_LIMIT);
}

export function exportDebug(journal) {
    const entries = journal.entries.slice(-JOURNAL_LIMIT).flatMap(entry => {
        if (!EVENTS.has(entry?.event)) return [];
        const clean = { event: entry.event };
        if (typeof entry.time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry.time)) clean.time = entry.time;
        if (REASONS.has(entry.reason)) clean.reason = entry.reason;
        if (entry.trigger === 'manual' || entry.trigger === 'automatic') clean.trigger = entry.trigger;
        if (['token_limit', 'filtered', 'completed', 'unspecified'].includes(entry.stop)) clean.stop = entry.stop;
        Object.assign(clean, counters(entry, COUNTERS));
        for (const [key, names] of [['rejected', REJECTIONS], ['storedByDirection', DIRECTIONS], ['storedByCategory', Object.keys(CATEGORIES)]]) {
            if (entry[key] && typeof entry[key] === 'object') clean[key] = counters(entry[key], names);
        }
        return [clean];
    });
    return JSON.stringify({ extension: 'Firsthand', schemaVersion: 1, entries }, null, 2);
}

function counters(source, names) {
    return Object.fromEntries(names.filter(name => tokenCount(source[name]) !== undefined).map(name => [name, source[name]]));
}

function tokenCount(...values) {
    return values.find(value => Number.isSafeInteger(value) && value >= 0);
}

export function describeCompletion(data) {
    const choice = data?.choices?.[0];
    const reason = [data?.incomplete_details?.reason, choice?.finish_reason, choice?.native_finish_reason,
        data?.stop_reason, data?.stop_type, data?.finish_reason, data?.candidates?.[0]?.finishReason]
        .filter(value => typeof value === 'string').map(value => value.toLowerCase());
    let stop;
    if (data?.stopped_limit === true || reason.some(value => ['length', 'max_tokens', 'max_output_tokens', 'token_limit', 'limit'].includes(value))) {
        stop = 'token_limit';
    } else if (reason.some(value => ['content_filter', 'safety', 'blocked', 'refusal', 'recitation'].includes(value))) {
        stop = 'filtered';
    } else if (reason.some(value => ['stop', 'end_turn', 'stop_sequence', 'stop_string', 'eos_token', 'eos', 'word', 'completed'].includes(value))) {
        stop = 'completed';
    } else if (reason.length) {
        stop = 'unspecified';
    }

    const usage = data?.usage;
    return {
        stop,
        inputTokens: tokenCount(usage?.prompt_tokens, usage?.input_tokens, data?.tokens_evaluated, data?.usageMetadata?.promptTokenCount),
        outputTokens: tokenCount(usage?.completion_tokens, usage?.output_tokens, data?.tokens_predicted, data?.usageMetadata?.candidatesTokenCount),
        reasoningTokens: tokenCount(usage?.completion_tokens_details?.reasoning_tokens, usage?.output_tokens_details?.reasoning_tokens,
            usage?.reasoning_tokens, data?.usageMetadata?.thoughtsTokenCount),
    };
}

export function describeFailure(error, status, phase) {
    if (phase === 'prepare') return 'prompt_preparation_failed';
    if (phase === 'parse') return 'invalid_analysis_json';
    if (phase === 'save') return 'fact_write_failed';
    const descriptions = [];
    for (let cause = error, i = 0; cause && i < 4; cause = cause.cause, i++) {
        if (typeof cause.message === 'string') descriptions.push(cause.message.slice(0, 500));
    }
    const text = descriptions.join(' ');
    if (/context[_ -]length|context window|maximum context|input.{0,32}too long|prompt.{0,32}too long|too many input tokens/i.test(text)) return 'context_limit';
    if (status === 401 || status === 403) return 'authorization_failed';
    if (status === 429 || /rate limit|too many requests/i.test(text)) return 'rate_limited';
    if (status === 408 || status === 504 || /timed? ?out|timeout/i.test(text)) return 'upstream_timeout';
    if (status >= 500) return 'server_error';
    if (status >= 400) return 'request_rejected';
    if (/failed to fetch|network(?:error| error)|connection refused|unexpected eof/i.test(text)) return 'network_error';
    return 'request_failed';
}
