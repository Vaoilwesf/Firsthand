import { CATEGORIES, CHAR_KNOWS_USER, DIRECTIONS, USER_KNOWS_CHAR } from './model.js';

function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function icon(name) {
    const node = element('i', `fa-solid ${name}`);
    node.setAttribute('aria-hidden', 'true');
    return node;
}

function button(label, glyph, visible = false) {
    const node = element('button', 'firsthand-button');
    node.type = 'button';
    if (glyph) node.append(icon(glyph));
    if (visible) node.append(label);
    else node.setAttribute('aria-label', label);
    return node;
}

function showButtonBusy(control, busy, glyph) {
    control.setAttribute('aria-busy', String(busy));
    const symbol = control.firstElementChild;
    symbol.classList.toggle(glyph, !busy);
    symbol.classList.toggle('fa-spinner', busy);
}

function option(value, name) {
    const node = element('option', '', name);
    node.value = value;
    return node;
}

function owner(pair, direction) {
    return direction === USER_KNOWS_CHAR ? [pair.persona, pair.character] : [pair.character, pair.persona];
}

function narrativeNode(node) {
    if (node.nodeType === Node.TEXT_NODE) return !!node.textContent.trim();
    return node instanceof Element && node.matches('p, blockquote, ul, ol, h1, h2, h3, h4, table, pre, div:not([class]):not([id])') && !!node.textContent.trim();
}

export function makeUi({ getView, profiles, getStatus, options, editFact, downloadDebug, clearDebug,
    checkConnection, readHistory, retryAnalysis, profilesRefreshed }) {
    const block = element('section', 'firsthand-block firsthand-theme');
    block.setAttribute('role', 'status');
    block.setAttribute('aria-label', 'Новый факт');
    const noticeAvatar = element('img', 'firsthand-notice-avatar');
    noticeAvatar.alt = '';
    noticeAvatar.decoding = 'async';
    const noticeCopy = element('div', 'firsthand-notice-copy');
    const noticeName = element('strong');
    const noticeText = element('span');
    noticeCopy.append(noticeName, noticeText);
    block.append(noticeAvatar, noticeCopy);
    const retry = button('Повторить анализ сообщений', 'fa-rotate-right');
    retry.title = 'Повторить анализ';
    retry.hidden = true;
    retry.onclick = retryAnalysis;

    const dialog = element('dialog', 'firsthand-window firsthand-theme');
    dialog.setAttribute('aria-labelledby', 'firsthand-title');
    const close = button('Закрыть', 'fa-xmark');
    close.classList.add('firsthand-close');
    const title = element('h2', '', 'Firsthand');
    title.id = 'firsthand-title';
    const toolbar = element('div', 'firsthand-toolbar');
    const headerProfile = profilePicker('Профиль подключения');
    const history = button('Прочитать историю', 'fa-book-open');
    history.classList.add('firsthand-read');
    toolbar.append(title, history, headerProfile.field, close);
    const tabs = element('nav', 'firsthand-tabs');
    const factsTab = button('Факты', 'fa-list', true);
    const settingsTab = button('Настройки', 'fa-gear', true);
    tabs.setAttribute('aria-label', 'Разделы Firsthand');
    tabs.append(factsTab, settingsTab);
    const manager = element('div', 'firsthand-manager');
    const folders = element('nav', 'firsthand-folders');
    folders.setAttribute('aria-label', 'Категории фактов');
    const menuCovers = element('nav', 'firsthand-faces firsthand-menu-covers');
    menuCovers.setAttribute('aria-label', 'Выбор героя');
    const factsLists = element('div', 'firsthand-editor-lists');
    manager.append(menuCovers, folders, factsLists);
    const config = element('div', 'firsthand-settings');
    const status = element('p', 'firsthand-status firsthand-window-status');
    status.setAttribute('role', 'status');
    const fields = {};
    const live = element('p', 'firsthand-status');
    live.setAttribute('role', 'status');
    const feedback = element('div', 'firsthand-feedback');
    feedback.append(status, retry);
    dialog.append(toolbar, feedback, tabs, manager, config);
    document.body.append(dialog);

    let current;
    let selected = USER_KNOWS_CHAR;
    let activeTab = 'facts';
    let rendered = '';
    let categoryFilter = '';
    let debug = { scope: null, count: 0 };
    let pendingClear = null;
    let available = false;
    let requests = { checking: false, reading: false, connectionStatus: '', waitingScopes: [] };
    let profileFeedback = '';

    function profilePicker(label) {
        const select = element('select', 'firsthand-select');
        select.setAttribute('aria-label', label);
        const field = element('div', 'firsthand-profile');
        const caption = element('span', 'firsthand-profile-label');
        caption.setAttribute('aria-hidden', 'true');
        field.append(icon('fa-plug'), caption, select, icon('fa-chevron-down'));
        return { field, select, caption };
    }

    function section(label, glyph, kind) {
        const card = element('section', 'firsthand-setting-card');
        card.dataset.kind = kind;
        const heading = element('h3');
        heading.append(icon(glyph), label);
        card.append(heading);
        config.append(card);
        return card;
    }

    function addSetting(card, key, label, glyph, field, read, unit = '') {
        fields[key] = field;
        const row = element('label', 'firsthand-setting');
        const name = element('span', 'firsthand-setting-name');
        name.append(icon(glyph), label);
        const control = element('span', 'firsthand-setting-control');
        control.append(field);
        if (unit) control.append(element('span', 'firsthand-unit', unit));
        row.append(name, control);
        card.append(row);
        field.addEventListener('change', () => options({ [key]: read(field) }));
    }

    function numberSetting(card, key, label, glyph) {
        const min = 1;
        const max = 100;
        const input = element('input');
        Object.assign(input, { type: 'number', min, max, step: 1, required: true, inputMode: 'numeric' });
        addSetting(card, key, label, glyph, input, field => {
            const value = Number.isFinite(field.valueAsNumber) ? Math.floor(field.valueAsNumber) : current.settings[key];
            field.value = Math.max(min, Math.min(max, value));
            return Number(field.value);
        }, 'сообщений');
    }

    const power = element('input', 'firsthand-switch');
    power.type = 'checkbox';
    power.setAttribute('role', 'switch');
    addSetting(config, 'enabled', 'Включить Firsthand', 'fa-power-off', power, field => field.checked);
    const connectionCard = section('Подключение', 'fa-plug', 'connection');
    const settingsProfile = profilePicker('Профиль подключения в настройках');
    const profileRow = element('div', 'firsthand-profile-row');
    const profileActions = element('div', 'firsthand-profile-actions');
    const test = button('Проверить подключение', 'fa-plug-circle-check');
    test.title = 'Проверить подключение';
    const refresh = button('Обновить список профилей', 'fa-arrows-rotate');
    refresh.title = 'Обновить список профилей';
    const historyLimit = element('p', 'firsthand-status firsthand-history-limit');
    const connectionInfo = element('p', 'firsthand-status');
    connectionInfo.setAttribute('role', 'status');
    profileActions.append(test, refresh);
    profileRow.append(settingsProfile.field, profileActions);
    connectionCard.append(profileRow, historyLimit, connectionInfo);

    for (const { select } of [headerProfile, settingsProfile]) {
        select.addEventListener('change', () => {
            profileFeedback = '';
            options({ profileId: select.value });
            refreshProfiles();
        });
    }
    test.onclick = () => { profileFeedback = ''; checkConnection(); };
    refresh.onclick = () => {
        profileFeedback = 'Список профилей обновлён.';
        refreshProfiles();
        profilesRefreshed();
    };
    history.onclick = () => { profileFeedback = ''; showRequests(requests); readHistory(); };

    const analysisCard = section('Анализ и память', 'fa-brain', 'analysis');
    numberSetting(analysisCard, 'analysisEvery', 'Частота анализа', 'fa-repeat');
    numberSetting(analysisCard, 'contextSize', 'Размер контекста', 'fa-layer-group');
    numberSetting(analysisCard, 'reminderEvery', 'Частота напоминаний', 'fa-bell');

    const displayCard = section('Инфоблок в чате', 'fa-message', 'display');
    const show = element('input');
    show.type = 'checkbox';
    show.className = 'firsthand-switch';
    show.setAttribute('role', 'switch');
    addSetting(displayCard, 'showBlock', 'Показывать в чате', 'fa-eye', show, field => field.checked);

    const positionLabel = element('div', 'firsthand-setting-name');
    positionLabel.append(icon('fa-align-center'), 'Положение');
    const positions = element('div', 'firsthand-positions');
    positions.setAttribute('role', 'group');
    positions.setAttribute('aria-label', 'Положение инфоблока');
    for (const [key, label, glyph] of [['top', 'Сверху', 'fa-arrow-up'], ['middle', 'Между абзацами', 'fa-bars'], ['bottom', 'Снизу', 'fa-arrow-down']]) {
        const choice = button(label, glyph, true);
        choice.dataset.position = key;
        choice.onclick = () => options({ position: key });
        positions.append(choice);
    }
    displayCard.append(positionLabel, positions);

    const debugCard = section('Журнал отладки', 'fa-file-lines', 'debug');
    const debugText = element('p', 'firsthand-status');
    debugText.setAttribute('role', 'status');
    debugText.tabIndex = -1;
    const debugActions = element('div', 'firsthand-debug-actions');
    const saveDebug = button('Скачать JSON', 'fa-file-arrow-down', true);
    const removeDebug = button('Очистить', 'fa-trash-can', true);
    const confirm = element('div', 'firsthand-debug-confirm');
    confirm.hidden = true;
    const yes = button('Очистить журнал', 'fa-trash-can', true);
    const cancel = button('Отмена', 'fa-xmark', true);
    const confirmButtons = element('div', 'firsthand-debug-actions');
    confirmButtons.append(yes, cancel);
    confirm.append(element('p', '', 'Удалить записи отладки этого чата?'), confirmButtons);
    debugActions.append(saveDebug, removeDebug);
    debugCard.append(debugText, debugActions, confirm);

    function showDebug(summary) {
        if (debug.scope !== summary.scope) pendingClear = null;
        debug = summary;
        confirm.hidden = !pendingClear;
        saveDebug.disabled = removeDebug.disabled = !debug.scope || !debug.count;
        debugText.textContent = debug.count
            ? `Записей в этом чате — ${debug.count}. Можно скачать для диагностики.`
            : 'Пока нет записей отладки в этом чате.';
    }

    saveDebug.onclick = downloadDebug;
    removeDebug.onclick = () => {
        pendingClear = debug.scope;
        showDebug(debug);
        cancel.focus();
    };
    cancel.onclick = () => { pendingClear = null; showDebug(debug); removeDebug.focus(); };
    yes.onclick = () => {
        if (pendingClear && debug.scope === pendingClear) clearDebug();
        pendingClear = null;
        showDebug(debug);
        debugText.focus();
    };

    for (const [key, [label, glyph]] of [['', ['Все', 'fa-folder-open']], ...Object.entries(CATEGORIES)]) {
        const folder = button(label, glyph);
        folder.title = label;
        folder.classList.add('firsthand-folder');
        folder.dataset.category = key;
        folder.onclick = () => { categoryFilter = key; renderManager(); };
        folders.append(folder);
    }

    function refreshProfiles() {
        if (!dialog.open || !current) return;
        const stored = current.settings.profileId;
        const choices = profiles();
        available = choices.some(item => item.id === stored);
        for (const { select, caption } of [headerProfile, settingsProfile]) {
            select.replaceChildren(option('', 'Выбрать профиль'), ...choices.map(({ id, name }) => option(id, name)));
            if (stored && !available) {
                const missing = option(stored, 'Сохранённый профиль недоступен');
                missing.disabled = true;
                select.append(missing);
            }
            select.value = stored;
            select.title = select.selectedOptions[0]?.textContent || 'Профиль подключения';
            caption.textContent = select.title;
        }
        showRequests(requests);
        showStatus(getStatus());
    }

    function showRequests(state) {
        requests = state;
        const off = !current?.settings.enabled;
        test.disabled = off || !available || state.checking;
        history.disabled = off || !available || state.reading || !current?.pair || current.replyId < 0;
        showButtonBusy(test, state.checking, 'fa-plug-circle-check');
        connectionInfo.textContent = state.checking ? state.connectionStatus : (profileFeedback || state.connectionStatus);
        connectionInfo.hidden = !connectionInfo.textContent;

        const scope = current?.pair?.scope;
        const running = Boolean(scope && scope === state.activeScope);
        const waiting = Boolean(scope && state.waitingScopes.includes(scope));
        const busy = running || waiting;
        showButtonBusy(history, busy, 'fa-book-open');
        retry.hidden = !current?.settings.enabled || busy || !scope || scope !== state.failedScope;
    }

    function showStatus(text) {
        status.textContent = text;
        status.hidden = !text;
    }

    function showTab(tab) {
        activeTab = tab;
        const isFacts = tab === 'facts';
        factsTab.setAttribute('aria-pressed', String(isFacts));
        settingsTab.setAttribute('aria-pressed', String(!isFacts));
        manager.hidden = !isFacts;
        config.hidden = isFacts;
        if (isFacts) renderManager();
        else showStatus(getStatus());
    }

    function manageFact(node, fact) {
        const actions = element('div', 'firsthand-fact-actions');
        const more = button('Действия с записью', 'fa-ellipsis');
        const edit = button('Править факт', 'fa-pen');
        const remove = button('Удалить факт', 'fa-trash-can');
        const back = button('Закрыть действия', 'fa-xmark');
        const controls = [edit, remove, back];
        if (fact.mergedFrom) {
            const split = button('Разделить на исходные записи', 'fa-code-branch', true);
            split.onclick = () => { if (editFact(current.pair.scope, fact.id, { split: true })) showManagerFeedback('Исходные записи восстановлены.'); };
            controls.splice(1, 0, split);
        }
        more.onclick = () => { actions.replaceChildren(...controls); edit.focus(); };
        back.onclick = () => { actions.replaceChildren(more); more.focus(); };
        actions.append(more);
        node.append(actions);

        remove.onclick = () => {
            const confirm = button('Удалить', 'fa-trash-can', true);
            const cancel = button('Отмена', 'fa-xmark', true);
            actions.replaceChildren(confirm, cancel);
            confirm.onclick = () => {
                if (editFact(current.pair.scope, fact.id, null)) showManagerFeedback('Факт удалён.');
            };
            cancel.onclick = () => { actions.replaceChildren(...controls); remove.focus(); };
            cancel.focus();
        };

        edit.onclick = () => {
            const form = element('form', 'firsthand-edit');
            const text = element('textarea');
            text.value = fact.text;
            text.required = true;
            text.maxLength = 180;
            text.rows = 2;
            text.setAttribute('aria-label', 'Текст факта');
            const note = element('input');
            note.type = 'text';
            note.value = fact.sourceNote ?? '';
            note.maxLength = 100;
            note.placeholder = 'Как об этом узнали';
            note.setAttribute('aria-label', 'Сноска к факту');
            const category = element('select', 'firsthand-select');
            category.setAttribute('aria-label', 'Категория');
            category.append(...Object.entries(CATEGORIES).map(([key, [label]]) => option(key, label)));
            category.value = fact.category;
            const save = button('Сохранить', 'fa-check', true);
            save.type = 'submit';
            const cancel = button('Отмена', 'fa-xmark', true);
            const message = element('p', 'firsthand-status');
            message.setAttribute('role', 'alert');
            const controls = element('div', 'firsthand-fact-actions');
            controls.append(save, cancel);
            form.append(text, note, category, controls, message);
            node.hidden = true;
            node.after(form);
            text.focus();
            text.select();
            cancel.onclick = () => { form.remove(); node.hidden = false; edit.focus(); };
            form.onsubmit = event => {
                event.preventDefault();
                if (editFact(current.pair.scope, fact.id, { text: text.value, category: category.value, sourceNote: note.value })) showManagerFeedback('Факт сохранён.');
                else message.textContent = 'Введите короткий факт, которого ещё нет в списке.';
            };
        };
    }

    function showManagerFeedback(text) {
        renderManager();
        live.textContent = text;
        manager.append(live);
        folders.querySelector('[aria-pressed="true"]')?.focus();
    }

    function openWindow(tab = activeTab) {
        if (!dialog.open) dialog.showModal();
        render(getView());
        refreshProfiles();
        showTab(tab);
    }


    function cover(direction) {
        const [learner, subject] = owner(current.pair, direction);
        const label = `Знает · ${learner.name}`;
        const face = button(`${subject.name}. ${label}`);
        face.classList.add('firsthand-cover');
        face.dataset.direction = direction;
        const image = element('img', 'firsthand-cover-art');
        image.alt = '';
        image.decoding = 'async';
        image.loading = 'lazy';
        image.draggable = false;
        image.onerror = () => {
            image.onerror = () => { image.hidden = true; };
            image.src = subject.thumb;
        };
        image.src = subject.portrait || subject.thumb;
        const caption = element('span', 'firsthand-cover-copy');
        caption.append(element('strong', '', subject.name), element('small', '', label));
        face.append(image, caption);
        face.onclick = () => { selected = direction; renderManager(); };
        return face;
    }

    function renderCovers() {
        menuCovers.replaceChildren();
        if (!current.pair) return;
        for (const direction of DIRECTIONS) {
            menuCovers.append(cover(direction));
        }
    }

    function factCard(fact) {
        const [category, glyph] = CATEGORIES[fact.category];
        const card = element('article', 'firsthand-fact');
        card.dataset.factId = fact.id;
        card.dataset.category = fact.category;
        card.dataset.direction = fact.direction;
        card.classList.toggle('firsthand-new', fact.fresh);
        const copy = element('div', 'firsthand-text');
        const meta = element('small', 'firsthand-meta', category);
        copy.append(meta, element('span', '', fact.text));
        if (fact.sourceNote) {
            const note = element('small', 'firsthand-source-note');
            note.append(icon('fa-quote-left'), fact.sourceNote);
            copy.append(note);
        }
        card.append(icon(glyph), copy);
        manageFact(card, fact);
        return card;
    }

    function renderNotice(data) {
        const notice = data.notice;
        if (!notice || !data.settings.enabled || !data.settings.showBlock) { block.remove(); return; }
        const [, subject] = owner(data.pair, notice.fact.direction);
        if (noticeAvatar.getAttribute('src') !== subject.thumb) noticeAvatar.src = subject.thumb;
        block.dataset.direction = notice.fact.direction;
        noticeName.textContent = subject.name;
        noticeText.textContent = notice.fact.text;
    }

    function renderManager() {
        if (!dialog.open || activeTab !== 'facts') return;
        menuCovers.dataset.selected = selected;
        for (const face of menuCovers.children) face.setAttribute('aria-pressed', String(face.dataset.direction === selected));
        for (const folder of folders.children) folder.setAttribute('aria-pressed', String(folder.dataset.category === categoryFilter));
        factsLists.replaceChildren();
        if (!current?.pair) {
            factsLists.append(element('p', 'firsthand-empty', 'Откройте чат с персонажем.'));
            return;
        }
        const [learner, subject] = owner(current.pair, selected);
        const title = element('h3', 'firsthand-subject');
        title.append(subject.name, element('small', '', `Знает · ${learner.name}`));
        factsLists.append(title);
        const facts = current.facts.filter(fact => fact.direction === selected && (!categoryFilter || fact.category === categoryFilter));
        for (const fact of facts.reverse()) factsLists.append(factCard(fact));
        if (!facts.length) factsLists.append(element('p', 'firsthand-empty', 'Здесь пока нет записей.'));
    }

    function place(replyId) {
        if (!current?.settings.enabled || !current.settings.showBlock || !current.notice || current.notice.reply !== replyId) { block.remove(); return; }
        const text = document.querySelector(`#chat .mes[mesid="${replyId}"] .mes_text`);
        if (!text) { block.remove(); return; }
        if (current.settings.position === 'top') {
            if (text.previousElementSibling !== block) text.before(block);
            return;
        }
        const nodes = Array.from(text.childNodes).filter(narrativeNode);
        const index = current.settings.position === 'middle' ? Math.ceil(nodes.length / 2) - 1 : nodes.length - 1;
        const target = nodes[index] ?? text;
        if (target.nextSibling !== block) target.after(block);
    }

    function render(data) {
        const changedScope = current?.pair?.scope !== data.pair?.scope;
        const coversChanged = changedScope || JSON.stringify(current?.pair) !== JSON.stringify(data.pair);
        if (changedScope) { selected = USER_KNOWS_CHAR; categoryFilter = ''; profileFeedback = ''; }
        current = data;
        showDebug(data.debug);
        showRequests(data.requests);
        renderNotice(data);
        const limitText = `Чтение использует до ${data.settings.contextSize} последних сообщений текущего чата.`;
        history.title = `Прочитать историю. ${limitText}`;
        historyLimit.textContent = limitText;
        const signature = JSON.stringify([data.pair, data.facts]);
        if (rendered !== signature) {
            rendered = signature;
            if (coversChanged) renderCovers();
            renderManager();
        }
        if (dialog.open && activeTab === 'settings') {
            for (const [key, field] of Object.entries(fields)) {
                if (field.type === 'checkbox') field.checked = data.settings[key];
                else if (field !== document.activeElement) field.value = data.settings[key];
            }
            for (const choice of positions.children) choice.setAttribute('aria-pressed', String(choice.dataset.position === data.settings.position));
        }
        place(data.replyId);
    }

    close.onclick = () => dialog.close();
    dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
    dialog.addEventListener('close', () => { pendingClear = null; confirm.hidden = true; });
    factsTab.onclick = () => showTab('facts');
    settingsTab.onclick = () => { showTab('settings'); render(getView()); };

    const entry = element('div', 'extension_container');
    const wand = element('div', 'list-group-item flex-container flexGap5 interactable');
    wand.id = 'firsthand-wand';
    wand.tabIndex = 0;
    wand.setAttribute('role', 'button');
    const wandIcon = element('div', 'fa-solid fa-address-card extensionsMenuExtensionButton');
    wandIcon.setAttribute('aria-hidden', 'true');
    wand.append(wandIcon, element('span', '', 'Firsthand'));
    wand.onclick = () => openWindow();
    entry.append(wand);
    document.getElementById('extensionsMenu')?.append(entry);

    return { render, place, refreshProfiles, showStatus, showDebug, showRequests };
}
