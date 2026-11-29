import { aboutParticipant, CATEGORIES, CHAR_KNOWS_USER, DIRECTIONS, USER_KNOWS_CHAR } from './model.js';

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

function subjectLabel(subject, direction) {
    return `Факты ${aboutParticipant(subject.name, direction === USER_KNOWS_CHAR ? 'персонаже' : 'персоне')}`;
}

function narrativeNode(node) {
    if (node.nodeType === Node.TEXT_NODE) return !!node.textContent.trim();
    if (!(node instanceof Element) || !node.textContent.trim()) return false;
    return node.matches('p, blockquote, ul, ol, h1, h2, h3, h4, table, pre, div:not([class]):not([id])');
}

export function makeUi({ getView, profiles, getStatus, options, editFact, downloadDebug, clearDebug,
    checkConnection, readHistory, retryAnalysis, profilesRefreshed }) {
    const block = element('section', 'firsthand-block firsthand-theme');
    block.setAttribute('aria-label', 'Кто что знает');
    const shell = element('div', 'firsthand-shell');
    const header = element('div', 'firsthand-header');
    const faces = element('div', 'firsthand-faces');
    const toggle = button('Развернуть факты', 'fa-chevron-down');
    toggle.classList.add('firsthand-fold');
    toggle.setAttribute('aria-controls', 'firsthand-chat-panel');
    const panel = element('div', 'firsthand-fold-space');
    panel.id = 'firsthand-chat-panel';
    const inner = element('div', 'firsthand-fold-inner');
    const preview = element('div', 'firsthand-lists');
    inner.append(preview);
    panel.append(inner);
    header.append(faces, toggle);
    const blockContent = element('div', 'firsthand-block-content');
    blockContent.append(header, panel);
    const progress = element('div', 'firsthand-analysis-progress');
    progress.setAttribute('role', 'status');
    progress.hidden = true;
    const progressIcon = icon('fa-hourglass-half');
    const progressText = element('span');
    progress.append(progressIcon, progressText);
    const retryBar = element('div', 'firsthand-retry-bar');
    retryBar.hidden = true;
    const retry = button('Повторить анализ сообщений', 'fa-rotate-right');
    retry.title = 'Анализ не завершился. Повторить';
    retry.onclick = retryAnalysis;
    retryBar.append(retry);
    shell.append(blockContent, progress, retryBar);
    block.append(shell);

    const dialog = element('dialog', 'firsthand-window firsthand-theme');
    dialog.setAttribute('aria-labelledby', 'firsthand-title');
    const close = button('Закрыть', 'fa-xmark');
    close.classList.add('firsthand-close');
    const title = element('h2', '', 'Firsthand');
    title.id = 'firsthand-title';
    const toolbar = element('div', 'firsthand-toolbar');
    const headerProfile = profilePicker('Профиль подключения');
    const history = button('Прочитать историю', 'fa-book-open', true);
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
    const factsLists = element('div', 'firsthand-lists firsthand-editor-lists');
    manager.append(folders, factsLists);
    const config = element('div', 'firsthand-settings');
    const status = element('p', 'firsthand-status firsthand-window-status');
    status.setAttribute('role', 'status');
    const fields = {};
    const live = element('p', 'firsthand-status');
    live.setAttribute('role', 'status');
    dialog.append(toolbar, status, tabs, manager, config);
    document.body.append(dialog);

    let current;
    let selected = USER_KNOWS_CHAR;
    let expanded = false;
    let activeTab = 'facts';
    let rendered = '';
    let categoryFilter = '';
    let debug = { scope: null, count: 0 };
    let pendingClear = null;
    let available = false;
    let requests = { checking: false, reading: false, connectionStatus: '', waitingScopes: [] };
    let profileFeedback = '';
    const played = new Set();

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
        const folder = button(label, glyph, true);
        folder.classList.add('firsthand-folder');
        folder.dataset.category = key;
        if (key === 'family') folder.append(icon('fa-heart'));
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
        test.disabled = !available || state.checking;
        history.disabled = !available || state.reading || !current?.pair || current.replyId < 0;
        showButtonBusy(test, state.checking, 'fa-plug-circle-check');
        showButtonBusy(history, state.reading, 'fa-book-open');
        connectionInfo.textContent = state.checking ? state.connectionStatus : (profileFeedback || state.connectionStatus);
        connectionInfo.hidden = !connectionInfo.textContent;

        const scope = current?.pair?.scope;
        const running = Boolean(scope && scope === state.activeScope);
        const waiting = Boolean(scope && state.waitingScopes.includes(scope));
        const busy = running || waiting;
        const phase = running ? 'running' : waiting ? 'waiting' : 'idle';
        if (shell.dataset.analysis !== phase) {
            shell.dataset.analysis = phase;
            blockContent.inert = busy;
            progress.hidden = !busy;
            progressIcon.classList.toggle('fa-spinner', running);
            progressIcon.classList.toggle('fa-hourglass-half', !running);
            progressText.textContent = running ? 'Анализ сообщений…' : waiting ? 'Анализ в очереди' : '';
        }
        retryBar.hidden = busy || !scope || scope !== state.failedScope;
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
        const edit = button('Править факт', 'fa-pen');
        const remove = button('Удалить факт', 'fa-trash-can');
        actions.append(edit, remove);
        node.append(actions);

        remove.onclick = () => {
            const confirm = button('Удалить', 'fa-trash-can', true);
            const cancel = button('Отмена', 'fa-xmark', true);
            actions.replaceChildren(confirm, cancel);
            confirm.onclick = () => {
                if (editFact(current.pair.scope, fact.id, null)) showManagerFeedback('Факт удалён.');
            };
            cancel.onclick = () => actions.replaceChildren(edit, remove);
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
            form.append(text, category, controls, message);
            node.hidden = true;
            node.after(form);
            text.focus();
            text.select();
            cancel.onclick = () => { form.remove(); node.hidden = false; edit.focus(); };
            form.onsubmit = event => {
                event.preventDefault();
                if (editFact(current.pair.scope, fact.id, { text: text.value, category: category.value })) showManagerFeedback('Факт сохранён.');
                else message.textContent = 'Введите короткий факт, которого ещё нет в списке.';
            };
        };
    }

    function showManagerFeedback(text) {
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

    function showFactActions(fact) {
        categoryFilter = fact.category;
        openWindow('facts');
        const item = Array.from(factsLists.querySelectorAll('[data-fact-id]')).find(node => node.dataset.factId === fact.id);
        item?.querySelector('button')?.focus();
    }

    function renderLists(target, managing) {
        target.replaceChildren();
        if (!current?.pair) {
            if (managing) target.append(element('p', 'firsthand-empty', 'Откройте чат с персонажем.'));
            return;
        }
        for (const direction of DIRECTIONS) {
            const column = element('section', 'firsthand-list');
            column.dataset.direction = direction;
            const [learner, subject] = owner(current.pair, direction);
            const label = subjectLabel(subject, direction);
            column.setAttribute('aria-label', `${learner.name}. ${label}`);
            if (managing) column.append(participant(learner, label, direction));
            for (const [category, [label, glyph]] of Object.entries(CATEGORIES)) {
                if (managing && categoryFilter && categoryFilter !== category) continue;
                const group = current.facts.filter(fact => fact.direction === direction && fact.category === category);
                if (!group.length) continue;
                const body = element('section', 'firsthand-category');
                body.dataset.category = category;
                const name = element('h4');
                name.append(icon(glyph), label);
                if (managing && category === 'family') name.append(icon('fa-heart'));
                body.append(name);
                for (const fact of group) {
                    const node = element('div', 'firsthand-fact');
                    node.dataset.factId = fact.id;
                    node.classList.toggle('firsthand-new', fact.fresh);
                    node.append(element('span', 'firsthand-text', fact.text));
                    if (managing) {
                        manageFact(node, fact);
                    } else {
                        const actions = button('Править или удалить факт', 'fa-ellipsis');
                        actions.classList.add('firsthand-fact-menu');
                        actions.onclick = () => showFactActions(fact);
                        node.append(actions);
                    }
                    body.append(node);
                }
                column.append(body);
            }
            if (!column.querySelector('.firsthand-category')) column.append(element('p', 'firsthand-empty', 'Пока нет фактов.'));
            target.append(column);
        }
    }

    function highlight() {
        if (!expanded || !block.isConnected) return;
        for (const node of preview.querySelectorAll('.firsthand-new')) {
            if (!node.getClientRects().length || played.has(node.dataset.factId)) continue;
            played.add(node.dataset.factId);
            node.classList.add('firsthand-trace');
        }
    }

    function syncHeader() {
        block.classList.toggle('firsthand-open', expanded);
        block.dataset.side = selected;
        panel.inert = !expanded;
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', expanded ? 'Свернуть факты' : 'Развернуть факты');
        for (const face of faces.children) face.setAttribute('aria-pressed', String(face.dataset.side === selected));
        requestAnimationFrame(highlight);
    }

    function renderFaces() {
        faces.replaceChildren();
        if (!current.pair) return;
        for (const direction of DIRECTIONS) {
            const [learner, subject] = owner(current.pair, direction);
            const label = subjectLabel(subject, direction);
            const face = button(`${learner.name}. ${label}`);
            face.classList.add('firsthand-person', direction === CHAR_KNOWS_USER ? 'firsthand-character' : 'firsthand-persona');
            face.dataset.side = direction;
            face.append(...participantContents(learner, label, direction));
            face.onclick = () => { selected = direction; expanded = true; syncHeader(); };
            faces.append(face);
        }
    }

    function participantContents(learner, label, direction) {
        const image = element('img', 'firsthand-avatar');
        Object.assign(image, { src: learner.thumb, alt: '', width: 34, height: 34, decoding: 'async' });
        const name = element('span', 'firsthand-name');
        name.append(element('strong', '', learner.name), element('small', '', label));
        const count = element('span', 'firsthand-count', String(current.facts.filter(fact => fact.direction === direction).length));
        return [image, name, count];
    }

    function participant(learner, label, direction) {
        const heading = element('h3', `firsthand-owner ${direction === CHAR_KNOWS_USER ? 'firsthand-character' : 'firsthand-persona'}`);
        heading.append(...participantContents(learner, label, direction));
        return heading;
    }

    function renderManager() {
        if (!dialog.open || activeTab !== 'facts') return;
        for (const folder of folders.children) folder.setAttribute('aria-pressed', String(folder.dataset.category === categoryFilter));
        renderLists(factsLists, true);
    }

    function place(replyId) {
        if (!current?.settings.showBlock || !current.pair || replyId < 0) { block.remove(); return; }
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
        requestAnimationFrame(highlight);
    }

    function render(data) {
        const changedScope = current?.pair?.scope !== data.pair?.scope;
        if (changedScope) { expanded = false; selected = USER_KNOWS_CHAR; categoryFilter = ''; profileFeedback = ''; played.clear(); }
        current = data;
        showDebug(data.debug);
        showRequests(data.requests);
        const limitText = `Чтение использует до ${data.settings.contextSize} последних сообщений текущего чата.`;
        history.title = limitText;
        historyLimit.textContent = limitText;
        const signature = JSON.stringify([data.pair, data.facts]);
        if (rendered !== signature) {
            rendered = signature;
            renderFaces();
            renderLists(preview, false);
            syncHeader();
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

    toggle.onclick = () => { expanded = !expanded; syncHeader(); };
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
