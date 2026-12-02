import {
    default_avatar, default_user_avatar, event_types, eventSource, extension_prompt_roles,
    extension_prompt_types, getThumbnailUrl, isGenerating, saveSettingsDebounced, setExtensionPrompt,
} from '../../../../script.js';
import { getUserAvatar, user_avatar } from '../../../personas.js';
import { ConnectionManagerRequestService } from '../../shared.js';
import { download } from '../../../utils.js';
import { makeActivityMonitor } from './activity.js';
import { appendDebug, describeFailure, exportDebug, journalFor } from './debug.js';
import {
    cleanStory, factKey, hasStory, makeAnalyzerMessages, makeReminder,
    normalizeFact, parseFacts, applyMerge, signature, NEW_FACT_REPLIES,
} from './model.js';
import { makeUi } from './ui.js';

const ID = 'firsthand';
const DEFAULTS = { enabled: true, profileId: '', analysisEvery: 6, contextSize: 18, reminderEvery: 6, showBlock: true, position: 'bottom', noticeEpoch: 0 };
const ROLEPLAY_TYPES = new Set([undefined, null, 'normal', 'continue', 'regenerate', 'swipe', 'append', 'appendFinal']);
const REQUEST_TIMEOUT = 90_000;
const CHECK_TIMEOUT = 25_000;
const OUTPUT_TOKENS = 1450;
const context = () => SillyTavern.getContext();

let timer;
let activeRequest;
let historyJob;
let connectionCheck;
let connectionStatus = '';
let activeAnalysis;
let waitingAnalysis;
let failedAnalysis;
let reminder;
let view;
let chatElement;
let observer;
let status = '';
let groupGenerating = false;
let activeNotice;
let noticeTimer;
let enabled = false;
const received = new Map();
const tickets = new Map();

function settings() {
    const all = context().extensionSettings;
    all[ID] ??= {};
    for (const [key, value] of Object.entries(DEFAULTS)) all[ID][key] ??= value;
    return all[ID];
}

function profiles() {
    try {
        return ConnectionManagerRequestService.getSupportedProfiles().map(({ id, name }) => ({ id, name }));
    } catch {
        return [];
    }
}

function setStatus(text) {
    if (status === text) return;
    status = text;
    view?.showStatus(text);
}

function options(patch) {
    const config = settings();
    const profileChanged = 'profileId' in patch && patch.profileId !== config.profileId;
    Object.assign(config, patch);
    if (patch.enabled === false || patch.showBlock === false) {
        config.noticeEpoch++;
        clearNotice();
    }
    enabled = config.enabled;
    saveSettingsDebounced();
    if ('enabled' in patch) {
        clearTimeout(timer);
        resetChat();
        return;
    }
    if (profileChanged) {
        historyJob = null;
        connectionCheck = null;
        connectionStatus = '';
        activeAnalysis = null;
        waitingAnalysis = null;
        failedAnalysis = null;
        activeRequest?.abort('profile');
        setStatus('');
    }
    repaint();
    schedule();
}

function isGroup(ctx) {
    return ctx.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '';
}

function isMediaMessage(message) {
    return message?.extra?.inline_image === false && message.extra.media?.some(item => item.source === 'generated');
}

function pairFor(ctx, reply, forcedId) {
    const chatId = ctx.getCurrentChatId();
    if (chatId == null || chatId === '') return null;
    let card;
    if (forcedId !== undefined && forcedId !== null && forcedId !== '') card = ctx.characters[forcedId];
    if (!card && !isGroup(ctx)) card = ctx.characters[ctx.characterId];
    if (!card && reply?.original_avatar) card = ctx.characters.find(item => item.avatar === reply.original_avatar);
    if (!card && reply?.name) {
        const names = ctx.groups?.find(group => group.id === ctx.groupId)?.members ?? [];
        const matches = ctx.characters.filter(item => names.includes(item.avatar) && item.name === reply.name);
        if (matches.length === 1) [card] = matches;
    }
    if (!card) return null;

    const character = {
        name: card.name || ctx.name2,
        avatar: card.avatar,
        portrait: card.avatar && card.avatar !== 'none' ? `/characters/${encodeURIComponent(card.avatar)}` : default_avatar,
        thumb: card.avatar && card.avatar !== 'none' ? getThumbnailUrl('avatar', card.avatar) : default_avatar,
    };
    const persona = {
        name: ctx.name1,
        avatar: user_avatar,
        portrait: user_avatar ? getUserAvatar(encodeURIComponent(user_avatar)) : default_user_avatar,
        thumb: user_avatar ? getThumbnailUrl('persona', user_avatar) : default_user_avatar,
    };
    const key = JSON.stringify([character.avatar && character.avatar !== 'none' ? character.avatar : character.name, persona.avatar || persona.name]);
    const scope = JSON.stringify([isGroup(ctx) ? ctx.groupId : ctx.characterId, String(chatId), key]);
    return { key, scope, character, persona };
}

function voice(message, pair, grouped) {
    if (message.is_user) {
        if (!message.force_avatar) return message.name === pair.persona.name ? 'USER' : 'OTHER';
        try {
            const value = new URL(message.force_avatar, location.href);
            const filename = value.searchParams.get('file') || decodeURIComponent(value.pathname.split('/').at(-1));
            return filename === pair.persona.avatar ? 'USER' : 'OTHER';
        } catch {
            return 'OTHER';
        }
    }
    if (!grouped) return 'CHAR';
    const sameCard = message.original_avatar && message.original_avatar === pair.character.avatar;
    return sameCard || (!message.original_avatar && message.name === pair.character.name) ? 'CHAR' : 'OTHER';
}

function story(ctx, pair, until = ctx.chat.length - 1) {
    const grouped = isGroup(ctx);
    const rows = [];
    for (let id = 0; id <= until; id++) {
        const message = ctx.chat[id];
        if (!message || message.is_system || message.extra?.isSmallSys || isMediaMessage(message)) continue;
        const text = cleanStory(message.mes);
        if (!hasStory(text)) continue;
        const name = String(message.name ?? '');
        const speaker = voice(message, pair, grouped);
        const version = signature(`${speaker}\n${text.replace(/\s+/g, ' ')}`);
        rows.push({ id, speaker, name, text: text.slice(-8000), version });
    }
    return rows;
}

function bucket(ctx, pair, create = false) {
    if (!pair || !ctx.chatMetadata) return null;
    if (create) {
        ctx.chatMetadata[ID] ??= { pairs: {} };
        ctx.chatMetadata[ID].pairs ??= {};
        ctx.chatMetadata[ID].pairs[pair.key] ??= { facts: [], excluded: [], analyzed: -1, reminded: -1, version: '' };
    }
    return ctx.chatMetadata[ID]?.pairs?.[pair.key] ?? null;
}

function persist(ctx) {
    void ctx.saveMetadata().catch(() => setStatus('Не удалось сохранить журнал чата.'));
}

function debugSummary(ctx = context()) {
    const chatId = ctx.getCurrentChatId();
    return {
        scope: chatId == null || chatId === '' ? null : ctx.chatMetadata,
        count: journalFor(ctx.chatMetadata)?.entries.length ?? 0,
    };
}

function recordDebug(ctx, event, details, journal = journalFor(ctx.chatMetadata, true)) {
    if (context().chatMetadata !== ctx.chatMetadata || journal !== journalFor(ctx.chatMetadata)) return;
    appendDebug(journal, event, details);
    ctx.saveMetadataDebounced();
    view?.showDebug(debugSummary(ctx));
}

function downloadDebug() {
    const journal = journalFor(context().chatMetadata);
    if (!journal?.entries.length) return;
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    download(exportDebug(journal), `firsthand-debug-${date}.json`, 'application/json;charset=utf-8');
}

function clearDebug() {
    const ctx = context();
    if (!journalFor(ctx.chatMetadata)) return;
    delete ctx.chatMetadata[ID].debug;
    persist(ctx);
    view?.showDebug(debugSummary(ctx));
}

function lastReply(ctx) {
    for (let id = ctx.chat.length - 1; id >= 0; id--) {
        const message = ctx.chat[id];
        if (!message?.is_user && !message?.is_system && !message?.extra?.isSmallSys && !isMediaMessage(message) && hasStory(cleanStory(message?.mes))) return id;
    }
    return -1;
}

function getView() {
    const ctx = context();
    const replyId = lastReply(ctx);
    const pair = pairFor(ctx, ctx.chat[replyId]);
    const data = { pair, replyId, debug: debugSummary(ctx), settings: settings(), requests: requestState() };
    if (!pair) return { ...data, facts: [] };
    const saved = bucket(ctx, pair);
    const recentBoundary = ctx.chat.length - NEW_FACT_REPLIES;
    const facts = (saved?.facts ?? []).map(fact => ({
        ...fact,
        fresh: fact.addedAt >= recentBoundary,
    }));
    const notice = activeNotice?.scope === pair.scope && activeNotice.reply === replyId ? activeNotice : null;
    return { ...data, facts, notice };
}

function editFact(scope, id, patch) {
    const ctx = context();
    const pair = pairFor(ctx, ctx.chat[lastReply(ctx)]);
    if (pair?.scope !== scope) return false;
    const saved = bucket(ctx, pair);
    const index = saved?.facts.findIndex(fact => fact.id === id) ?? -1;
    if (index < 0) return false;
    const fact = saved.facts[index];
    if (patch?.split) {
        if (!fact.mergedFrom) return false;
        saved.facts.splice(index, 1, ...fact.mergedFrom.map(original => ({ ...original, manual: true })));
        persist(ctx);
        repaint();
        return true;
    }
    const originalKey = factKey(fact.direction, fact.text);
    if (patch) {
        const text = normalizeFact(patch.text);
        if (!hasStory(text) || text.length > 180) return false;
        const key = factKey(fact.direction, text);
        const duplicate = saved.facts.some(other => other.id !== id && factKey(other.direction, other.text) === key);
        if (duplicate) return false;
        if (text !== fact.text) fact.evidence = [];
        Object.assign(fact, { text, category: patch.category, manual: true });
        if (typeof patch.sourceNote === 'string') fact.sourceNote = normalizeFact(patch.sourceNote).slice(0, 100);
    } else {
        saved.facts.splice(index, 1);
        for (const original of fact.mergedFrom ?? []) saved.excluded.push(factKey(original.direction, original.text));
    }
    if (activeNotice?.scope === scope && (activeNotice.fact.id === id || fact.mergedFrom?.some(f => f.id === activeNotice.fact.id))) clearNotice();
    if (!saved.excluded.includes(originalKey)) saved.excluded.push(originalKey);
    saved.excluded = saved.excluded.slice(-512);
    persist(ctx);
    repaint();
    return true;
}

function repaint() {
    view?.render(getView());
}

function requestState() {
    return {
        checking: Boolean(connectionCheck), reading: Boolean(historyJob), connectionStatus,
        activeScope: activeAnalysis?.pair.scope,
        waitingScopes: [historyJob?.pair.scope, waitingAnalysis?.pair.scope].filter(Boolean),
        failedScope: failedAnalysis?.pair.scope,
    };
}

function updateRequests() {
    view?.showRequests(requestState());
}

function schedule(delay = 50) {
    clearTimeout(timer);
    if (enabled && !activeRequest && (connectionCheck || historyJob || tickets.size)) timer = setTimeout(run, Math.max(0, delay));
}

const activity = makeActivityMonitor(schedule, () => enabled);

function waitForIdle() {
    return isGenerating() || groupGenerating ? 500 : activity.waiting(chatElement);
}

function checkConnection() {
    if (!enabled) return;
    const { profileId } = settings();
    if (!profileId || connectionCheck || !profiles().some(profile => profile.id === profileId)) return;
    connectionCheck = { profileId };
    connectionStatus = 'Проверка ожидает свободного подключения.';
    updateRequests();
    schedule(0);
}

async function runConnectionCheck(check) {
    const wait = waitForIdle();
    if (wait > 0) { schedule(wait); return; }
    if (!profiles().some(profile => profile.id === check.profileId)) {
        connectionCheck = null;
        connectionStatus = 'Выбранный профиль больше недоступен.';
        updateRequests();
        schedule();
        return;
    }

    const controller = new AbortController();
    activeRequest = controller;
    const timeout = setTimeout(() => controller.abort('timeout'), CHECK_TIMEOUT);
    connectionStatus = 'Проверяю подключение…';
    updateRequests();
    let outcome = '';
    try {
        const messages = [{ role: 'user', content: 'Connection test. Reply briefly with OK.' }];
        const result = await ConnectionManagerRequestService.sendRequest(check.profileId, messages, 128, {
            stream: false, signal: controller.signal, extractData: true, includePreset: false, includeInstruct: false,
        });
        outcome = typeof result?.content === 'string' && result.content.trim()
            ? 'Подключение работает.' : 'Профиль доступен, но модель вернула пустой ответ.';
    } catch {
        outcome = 'Не удалось получить ответ от профиля.';
    } finally {
        clearTimeout(timeout);
        activeRequest = null;
        if (connectionCheck === check) {
            if (controller.signal.reason === 'foreground') {
                connectionStatus = 'Проверка продолжится после основной генерации.';
            } else {
                connectionCheck = null;
                connectionStatus = controller.signal.reason === 'timeout' ? 'Профиль не ответил вовремя.' : outcome;
            }
            updateRequests();
        }
        schedule();
    }
}

function readHistory() {
    if (!enabled) return;
    const ctx = context();
    const id = lastReply(ctx);
    const pair = pairFor(ctx, ctx.chat[id]);
    const { profileId } = settings();
    if (historyJob || !pair || id < 0 || !profiles().some(profile => profile.id === profileId)) return;
    historyJob = { id, chat: ctx.chat, pair, queuedAt: performance.now(), notices: new Set(), manual: true };
    setStatus('Чтение истории добавлено в очередь.');
    updateRequests();
    schedule(0);
}

function retryAnalysis() {
    if (!enabled) return;
    const previous = failedAnalysis;
    if (!previous) return;
    const ctx = context();
    const id = lastReply(ctx);
    const pair = pairFor(ctx, ctx.chat[id]);
    if (id < 0 || previous.chat !== ctx.chat || pair?.scope !== previous.pair.scope) return;
    if (!profiles().some(profile => profile.id === settings().profileId)) {
        setStatus('Выберите доступный профиль для повтора.');
        return;
    }
    if (previous.manual) { readHistory(); return; }
    const queued = tickets.get(pair.scope);
    const job = queued && queued.id >= id ? queued : { id, chat: ctx.chat, pair, queuedAt: performance.now(), notices: new Set() };
    tickets.set(pair.scope, job);
    waitingAnalysis = job;
    setStatus('Повтор анализа добавлен в очередь.');
    updateRequests();
    schedule(0);
}

function clearReminder() {
    setExtensionPrompt(ID, '', extension_prompt_types.IN_CHAT, 2, false, extension_prompt_roles.SYSTEM);
}

function onStart(type, _options, dryRun) {
    if (dryRun || !ROLEPLAY_TYPES.has(type)) return;
    if (activeNotice) { clearNotice(); repaint(); }
    activeRequest?.abort('foreground');
    clearReminder();
    reminder = null;
    activity.touch();
}

function prepareReminder(type, args, dryRun) {
    if (dryRun || !ROLEPLAY_TYPES.has(type)) return;
    const ctx = context();
    const activeId = isGroup(ctx) ? (args?.force_chid ?? (groupGenerating ? ctx.characterId : null)) : ctx.characterId;
    if (activeId == null || activeId === '') return;
    const pair = pairFor(ctx, null, activeId);
    const saved = bucket(ctx, pair);
    if (!saved?.facts.length) return;
    const rows = story(ctx, pair);
    const window = rows.filter(row => row.speaker !== 'OTHER' && row.id > saved.reminded);
    if (window.length < settings().reminderEvery) return;
    const text = makeReminder(pair, saved.facts);
    if (!text) return;
    reminder = { scope: pair.scope, through: window.at(-1).id };
    setExtensionPrompt(ID, text, extension_prompt_types.IN_CHAT, 2, false, extension_prompt_roles.SYSTEM);
}

function onReceived(rawId, type) {
    if (!ROLEPLAY_TYPES.has(type)) return;
    const id = Number(rawId);
    const ctx = context();
    const message = ctx.chat[id];
    if (!Number.isInteger(id) || !message || message.is_user || message.is_system || isMediaMessage(message)) return;
    received.set(id, { chat: ctx.chat, rendered: false });
    for (const key of received.keys()) if (key < id - 8 || key > id) received.delete(key);
    activity.touch();
}

function clearNotice() {
    clearTimeout(noticeTimer);
    activeNotice = null;
}

function deliverNotice(ctx, pair, reply) {
    const config = settings();
    const saved = bucket(ctx, pair);
    if (!config.showBlock || saved?.noticeEpoch !== config.noticeEpoch || !saved?.pendingNotices?.length || reply <= saved.noticeAfter) return;
    let fact;
    while (!fact && saved.pendingNotices.length) {
        const id = saved.pendingNotices.shift();
        for (const record of saved.facts) {
            fact = record.mergedFrom?.find(original => original.id === id) ?? (record.id === id ? record : null);
            if (fact) break;
        }
    }
    saved.noticeAfter = reply;
    persist(ctx);
    if (!fact) return;
    clearNotice();
    activeNotice = { scope: pair.scope, reply, fact };
    noticeTimer = setTimeout(() => { clearNotice(); repaint(); }, 9000);
}

function consider(rawId, fromRender = false) {
    const id = Number(rawId);
    const item = received.get(id);
    const ctx = context();
    if (!item || item.chat !== ctx.chat || (!fromRender && !item.rendered)) return;
    item.rendered = true;
    const message = ctx.chat[id];
    const pair = pairFor(ctx, message);
    if (!message || !pair) return;
    if (!hasStory(cleanStory(message.mes))) {
        if (!item.emptyNoted) {
            item.emptyNoted = true;
            recordDebug(ctx, 'analysis_skipped', { reply: id, reason: 'empty_roleplay_reply' });
        }
        return;
    }
    if (!item.notified) {
        item.notified = true;
        deliverNotice(ctx, pair, id);
    }
    if (reminder?.scope === pair.scope) {
        const saved = bucket(ctx, pair, true);
        saved.reminded = Math.max(saved.reminded, reminder.through);
        recordDebug(ctx, 'reminder_used', { reply: id, through: reminder.through });
        reminder = null;
        persist(ctx);
    }
    if (id > (tickets.get(pair.scope)?.id ?? -1)) {
        const job = { id, chat: ctx.chat, pair, queuedAt: performance.now(), notices: new Set() };
        if (waitingAnalysis?.pair.scope === pair.scope) waitingAnalysis = job;
        tickets.set(pair.scope, job);
    }
    activity.touch();
}

function notice(ctx, job, event, reason, details = {}) {
    if (job.notices.has(reason)) return;
    job.notices.add(reason);
    recordDebug(ctx, event, { reply: job.id, reason, ...details });
}

function finishJob(job) {
    if (waitingAnalysis === job) waitingAnalysis = null;
    if (job.manual) {
        if (historyJob === job) historyJob = null;
    } else if (tickets.get(job.pair.scope) === job) {
        tickets.delete(job.pair.scope);
    }
    updateRequests();
}

async function run() {
    if (!enabled || activeRequest) return;
    if (connectionCheck) { await runConnectionCheck(connectionCheck); return; }
    const job = historyJob ?? tickets.values().next().value;
    if (!job) return;
    const ctx = context();
    const pair = pairFor(ctx, ctx.chat[job.id]);
    if (job.chat !== ctx.chat || job.pair.scope !== pair?.scope) {
        finishJob(job);
        schedule();
        return;
    }

    const config = { ...settings() };
    if (!config.profileId || !profiles().some(profile => profile.id === config.profileId)) {
        if (config.profileId) setStatus('Сохранённый профиль подключения недоступен.');
        notice(ctx, job, 'analysis_waiting', config.profileId ? 'profile_unavailable' : 'no_profile_selected');
        if (job.manual) { finishJob(job); schedule(); }
        else if (waitingAnalysis === job) {
            waitingAnalysis = null;
            updateRequests();
        }
        return;
    }
    const rows = story(ctx, pair, job.id);
    const end = rows.at(-1);
    if (end?.id !== job.id || end.speaker !== 'CHAR') {
        if (job.manual) setStatus('В истории нет завершённого ответа для анализа.');
        finishJob(job);
        schedule();
        return;
    }
    const saved = bucket(ctx, pair);
    const cursor = saved?.analyzed ?? -1;
    const changedBranch = end.id === cursor && end.version !== saved?.version;
    const subset = rows.slice(-config.contextSize);
    const through = job.manual ? subset[0].id - 1 : changedBranch ? end.id - 1 : cursor;
    const newMessages = rows.filter(row => row.id > through && row.speaker !== 'OTHER').length;
    if (!job.manual && !changedBranch && newMessages < config.analysisEvery) {
        notice(ctx, job, 'analysis_skipped', 'below_interval', { newMessages, interval: config.analysisEvery });
        finishJob(job);
        schedule();
        return;
    }

    const wait = waitForIdle();
    if (wait > 0) {
        if (waitingAnalysis !== job) {
            waitingAnalysis = job;
            updateRequests();
        }
        notice(ctx, job, 'analysis_waiting', 'other_generation');
        setStatus('Ожидает завершения других запросов.');
        schedule(wait);
        return;
    }

    const controller = new AbortController();
    activeRequest = controller;
    activeAnalysis = job;
    if (waitingAnalysis === job) waitingAnalysis = null;
    if (failedAnalysis?.pair.scope === pair.scope) failedAnalysis = null;
    updateRequests();
    const timeout = setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT);
    const journal = journalFor(ctx.chatMetadata, true);
    const request = journal.nextRequest++;
    const startedAt = performance.now();
    const transport = activity.watchResponse(controller.signal);
    const priorFacts = (saved?.facts ?? []).map(f => ({ ...f }));
    const review = ((saved?.completedAnalyses ?? 0) + 1) % 4 === 0 && priorFacts.length >= 2;
    const report = (event, details) => recordDebug(ctx, event, {
        request, reply: job.id, trigger: job.manual ? 'manual' : 'automatic',
        durationMs: Math.round(performance.now() - startedAt), httpStatus: transport.status, ...details,
    }, journal);
    report('analysis_started', {
        queuedMs: Math.round(startedAt - job.queuedAt), firstContextReply: subset[0]?.id,
        contextMessages: subset.length, contextLimit: config.contextSize, analysisInterval: config.analysisEvery,
        newMessages, existingFacts: priorFacts.length, outputTokenLimit: OUTPUT_TOKENS,
        pairSlot: Object.keys(ctx.chatMetadata[ID]?.pairs ?? {}).indexOf(pair.key) + 1,
    });
    setStatus(job.manual ? 'Читаю историю чата.' : 'Анализирую последние сообщения.');
    let phase = 'prepare';
    let completion = {};
    let outputCharacters;
    try {
        const messages = makeAnalyzerMessages(pair, subset, through, priorFacts, review);
        const prompt = ConnectionManagerRequestService.constructPrompt(messages, config.profileId);
        phase = 'request';
        const result = await ConnectionManagerRequestService.sendRequest(config.profileId, prompt, OUTPUT_TOKENS, {
            stream: false, signal: controller.signal, extractData: true, includePreset: true,
        });
        if (controller.signal.aborted) return;
        completion = await transport.completion;
        if (controller.signal.aborted) return;
        const latest = context();
        const latestPair = pairFor(latest, latest.chat[job.id]);
        if (latest.chat !== job.chat || latestPair?.scope !== pair.scope || settings().profileId !== config.profileId) {
            report('analysis_discarded', { reason: 'scope_changed', ...completion });
            return;
        }
        const currentRows = story(latest, pair, job.id);
        const versions = new Map(currentRows.map(row => [row.id, row.version]));
        if (!subset.every(row => versions.get(row.id) === row.version)) {
            failedAnalysis = job;
            setStatus('История изменилась во время анализа. Его можно повторить.');
            report('analysis_discarded', { reason: 'context_edited', ...completion });
            return;
        }
        const content = typeof result?.content === 'string' ? result.content.trim() : '';
        outputCharacters = content.length;
        if (!content) {
            failedAnalysis = job;
            const reason = completion.stop === 'token_limit' || completion.stop === 'filtered' ? completion.stop : 'empty_analysis_reply';
            report('analysis_failed', { reason, outputCharacters, ...completion });
            setStatus(reason === 'token_limit' ? 'Анализатор исчерпал лимит токенов.' : 'Анализатор вернул пустой ответ.');
            return;
        }
        phase = 'parse';
        const parsed = parseFacts(content, subset, through, pair);
        if (parsed.proposed > parsed.rejected.offTopic && !parsed.facts.length) {
            failedAnalysis = job;
            report('analysis_failed', { reason: 'no_valid_facts', outputCharacters, ...completion,
                proposed: parsed.proposed, rejected: parsed.rejected });
            setStatus(`Модель предложила записей: ${parsed.proposed}. Ни одна не прошла проверку. Подробности в журнале отладки.`);
            return;
        }
        phase = 'save';
        const current = bucket(latest, pair, true);
        const seen = new Set(current.excluded);
        for (const record of current.facts) {
            seen.add(factKey(record.direction, record.text));
            for (const original of record.mergedFrom ?? []) seen.add(factKey(original.direction, original.text));
        }
        let added = 0;
        const storedByDirection = { char_knows_user: 0, user_knows_char: 0 };
        const storedByCategory = {};
        for (const fact of parsed.facts) {
            const key = factKey(fact.direction, fact.text);
            if (seen.has(key)) continue;
            seen.add(key);
            const id = Array.from(crypto.getRandomValues(new Uint32Array(3)), number => number.toString(36)).join('-');
            current.facts.push({ ...fact, id, addedAt: job.id });
            if (settings().showBlock && settings().noticeEpoch === config.noticeEpoch) {
                if (current.noticeEpoch !== config.noticeEpoch) current.pendingNotices = [];
                current.noticeEpoch = config.noticeEpoch;
                (current.pendingNotices ??= []).push(id);
                current.noticeAfter = lastReply(latest);
            }
            added++;
            storedByDirection[fact.direction]++;
            storedByCategory[fact.category] = (storedByCategory[fact.category] ?? 0) + 1;
        }
        if (job.id >= current.analyzed) {
            current.analyzed = job.id;
            current.version = end.version;
        }
        const merged = review && applyMerge(current.facts, parsed.merge, priorFacts, current.excluded);
        current.completedAnalyses = (current.completedAnalyses ?? 0) + 1;
        report('analysis_completed', { outputCharacters, ...completion, proposed: parsed.proposed, merged: Number(merged), storedFacts: current.facts.length,
            rejected: parsed.rejected, duplicateOrRemoved: parsed.facts.length - added, added, storedByDirection, storedByCategory });
        persist(latest);
        if (added) setStatus(`Добавлено записей: ${added}.`);
        else if (merged) setStatus('Две связанные записи объединены.');
        else if (parsed.facts.length) setStatus('Предложенные факты уже учтены или были удалены.');
        else setStatus('Новых фактов в этих сообщениях нет.');
        repaint();
    } catch (error) {
        if (!controller.signal.aborted) {
            failedAnalysis = job;
            let reason = describeFailure(error, transport.status, phase);
            if (phase === 'parse' && (completion.stop === 'token_limit' || completion.stop === 'filtered')) reason = completion.stop;
            report('analysis_failed', { reason, outputCharacters, ...completion });
            setStatus(reason === 'token_limit' ? 'Анализатор исчерпал лимит токенов.' : 'Анализ завершился ошибкой. Подробности в журнале отладки.');
        }
    } finally {
        clearTimeout(timeout);
        activeRequest = null;
        if (activeAnalysis === job) activeAnalysis = null;
        const reason = controller.signal.reason;
        if (reason === 'timeout') {
            failedAnalysis = job;
            report('analysis_failed', { reason: 'timeout', ...completion });
            setStatus('Профиль не ответил вовремя. Повторите анализ в меню Firsthand.');
        } else if (reason === 'foreground' || reason === 'profile') {
            if (reason === 'foreground' && !job.manual && tickets.get(pair.scope) === job) waitingAnalysis = job;
            report('analysis_interrupted', { reason: reason === 'foreground' ? 'main_generation_started' : 'profile_changed' });
        }
        if (reason !== 'foreground' && reason !== 'profile') finishJob(job);
        else updateRequests();
        schedule();
    }
}

function watchChat() {
    const element = document.getElementById('chat');
    if (!enabled) { observer?.disconnect(); chatElement = null; return; }
    if (!element || element === chatElement) return;
    observer?.disconnect();
    chatElement = element;
    let frame = 0;
    observer = new MutationObserver(mutations => {
        if (!activeNotice || frame || !mutations.some(change => !change.target.closest?.('.firsthand-block'))) return;
        frame = requestAnimationFrame(() => {
            frame = 0;
            view?.place(lastReply(context()));
        });
    });
    observer.observe(element, { childList: true, subtree: true });
}

function resetChat() {
    clearNotice();
    clearReminder();
    reminder = null;
    received.clear();
    tickets.clear();
    historyJob = null;
    connectionCheck = null;
    connectionStatus = '';
    activeAnalysis = null;
    waitingAnalysis = null;
    failedAnalysis = null;
    activeRequest?.abort('chat');
    setStatus('');
    watchChat();
    repaint();
}

function onDelete() {
    const ctx = context();
    const states = ctx.chatMetadata?.[ID]?.pairs;
    for (const saved of Object.values(states ?? {})) {
        const last = ctx.chat.length - 1;
        saved.analyzed = Math.min(saved.analyzed, last);
        saved.reminded = Math.min(saved.reminded, last);
        if (Number.isInteger(saved.noticeAfter)) saved.noticeAfter = Math.min(saved.noticeAfter, last);
    }
    resetChat();
}

function init() {
    if (view) return;
    enabled = settings().enabled;
    view = makeUi({ getView, profiles, getStatus: () => status, options, editFact, downloadDebug, clearDebug,
        checkConnection, readHistory, retryAnalysis, profilesRefreshed: schedule });
    watchChat();
    const on = (name, fn) => eventSource.on(event_types[name], (...args) => { if (enabled) return fn(...args); });
    on('GENERATION_STARTED', onStart);
    on('GENERATION_AFTER_COMMANDS', prepareReminder);
    on('GENERATE_AFTER_DATA', (_data, dryRun) => { if (!dryRun) clearReminder(); });
    on('GENERATION_ENDED', () => { clearReminder(); activity.touch(); });
    on('GENERATION_STOPPED', () => { clearReminder(); reminder = null; activity.touch(); });
    eventSource.on(event_types.GROUP_WRAPPER_STARTED, () => { groupGenerating = true; if (enabled) activity.touch(); });
    eventSource.on(event_types.GROUP_WRAPPER_FINISHED, () => { groupGenerating = false; if (enabled) { clearReminder(); activity.touch(); } });
    on('MESSAGE_RECEIVED', onReceived);
    on('CHARACTER_MESSAGE_RENDERED', id => { consider(id, true); repaint(); });
    on('USER_MESSAGE_RENDERED', repaint);
    eventSource.on(event_types.CHAT_CHANGED, resetChat);
    eventSource.on(event_types.PERSONA_CHANGED, resetChat);
    on('MESSAGE_DELETED', onDelete);
    for (const name of ['MESSAGE_UPDATED', 'MESSAGE_EDITED']) on(name, id => { consider(id); repaint(); });
    for (const name of ['MESSAGE_SWIPED', 'MORE_MESSAGES_LOADED', 'PERSONA_UPDATED', 'CHARACTER_EDITED']) on(name, repaint);
    for (const name of ['CONNECTION_PROFILE_CREATED', 'CONNECTION_PROFILE_UPDATED', 'CONNECTION_PROFILE_DELETED']) {
        on(name, () => { view.refreshProfiles(); schedule(); });
    }
    repaint();
}

if (document.getElementById('extensionsMenu')) init();
else eventSource.on(event_types.APP_READY, init);
