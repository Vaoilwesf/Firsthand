import { describeCompletion } from './debug.js';

const QUIET_MS = 1250;
const LOCAL_GENERATION_ROUTE = /^\/api\/(?:backends\/(?:chat-completions|text-completions|kobold|koboldhorde|ai21)\/generate|novelai\/generate(?:-image|-audio)?|horde\/generate-image|(?:sd(?:\/[\w-]+)?|openai|google|openrouter\/image)\/generate(?:-image|-video)?)\/?$/i;

export function makeActivityMonitor(onChange, isEnabled = () => true) {
    let active = 0;
    let changedAt = performance.now();
    const followed = new WeakMap();

    function touch() {
        changedAt = performance.now();
        onChange();
    }

    function track() {
        active++;
        touch();
        return () => {
            active--;
            touch();
        };
    }

    function isGeneration(input, method = 'GET') {
        if (typeof input !== 'string' && !(input instanceof URL)) return false;
        if (String(method).toUpperCase() !== 'POST') return false;
        try {
            const url = new URL(input, window.location.href);
            return url.origin === window.location.origin && LOCAL_GENERATION_ROUTE.test(url.pathname);
        } catch {
            return false;
        }
    }

    // Observe the lifecycle of known local generation routes. Keep the original promise and arguments.
    const originalFetch = window.fetch;
    window.fetch = function (input, options) {
        if (!isEnabled()) return Reflect.apply(originalFetch, this, arguments);
        const url = input instanceof Request ? input.url : input;
        const method = options?.method ?? (input instanceof Request ? input.method : undefined);
        if (!isGeneration(url, method)) return Reflect.apply(originalFetch, this, arguments);
        const done = track();
        const signal = options?.signal ?? (input instanceof Request ? input.signal : null);
        const stats = signal ? followed.get(signal) : null;
        try {
            const request = Reflect.apply(originalFetch, this, arguments);
            request.then(response => {
                if (stats && response) {
                    if (Number.isInteger(response.status) && response.status >= 200 && response.status <= 599) stats.status = response.status;
                    if (response.ok) {
                        try {
                            stats.completion = response.clone().json().then(describeCompletion).catch(() => ({}));
                        } catch {
                            // Keep the original response usable even if a wrapper does not support cloning.
                        }
                    }
                }
                done();
            }, done);
            return request;
        } catch (error) {
            done();
            throw error;
        }
    };

    const ajax = new WeakMap();
    window.jQuery?.(document)
        .on('ajaxSend.firsthand', (_, xhr, settings) => {
            if (isEnabled() && isGeneration(settings.url, settings.type)) ajax.set(xhr, track());
        })
        .on('ajaxComplete.firsthand', (_, xhr) => {
            ajax.get(xhr)?.();
            ajax.delete(xhr);
        });

    // Optional cooperation for extensions with their own queue or external API.
    const externalJobs = new Map();
    document.addEventListener('firsthand:activity', event => {
        const { id, busy } = event.detail ?? {};
        if (typeof id !== 'string' || !id) return;
        if (!isEnabled() && busy !== false) return;
        if (busy === true) externalJobs.set(id, performance.now() + 300_000);
        else if (busy === false) externalJobs.delete(id);
        touch();
    });

    return {
        touch,
        watchResponse(signal) {
            const stats = { status: undefined, completion: Promise.resolve({}) };
            followed.set(signal, stats);
            return stats;
        },
        waiting(chat) {
            const now = performance.now();
            for (const [id, expires] of externalJobs) if (expires <= now) externalJobs.delete(id);
            const mediaIsWorking = chat?.querySelector('[aria-busy="true"], [class$="-loading-placeholder"], [class*="-loading-placeholder "], .mes_button.fa-hourglass-half');
            if (active || externalJobs.size || mediaIsWorking) return 750;
            return Math.max(0, QUIET_MS - (now - changedAt));
        },
    };
}
