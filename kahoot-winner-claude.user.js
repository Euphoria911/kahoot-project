// ==UserScript==
// @name         Kahoot Winner (Claude) Ultimate
// @namespace    kahoot-winner
// @version      9.1
// @description  Type-aware Kahoot helper — all 13 types, Claude only, vision, pin & puzzle & slider support
// @match        https://kahoot.it/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @connect      api.anthropic.com
// @connect      kahoot.it
// ==/UserScript==

(function () {
    'use strict';

    // ─────────────────────────────────────────────────────────────────────
    // Config / storage
    // ─────────────────────────────────────────────────────────────────────
    let claudeKey         = GM_getValue('claude_key', '');
    let claudeModel       = GM_getValue('claude_model', 'claude-haiku-5-5');
    let claudeVisionModel = GM_getValue('claude_vision_model', 'claude-sonnet-5-5');
    let autoClick         = GM_getValue('kw_autoclick', false);
    let stealth           = GM_getValue('kw_stealth', false);

    const TICK_MS     = 400;    // answer poll + overlay re-layout
    const SETTLE_MS   = 180;    // quiet time after DOM mutations before reading the question
    const API_TIMEOUT = 20000;
    const MAX_RETRY   = 2;      // extra attempts per question after a failed one
    const MAX_TOKENS  = 8000;   // thinking is counted against this too
    const IMG_WAIT_MS = 2500;   // how long a question may wait for its picture's address
    const IMG_MAX_W   = 1568;
    const IMG_QUAL    = 0.9;

    let lastKey = '', seenKey = '', busy = false, gen = 0, inflight = null, imgWaitSince = 0;
    let overlays = [];
    const fails = {};
    const plainModels = new Set();   // models that rejected output_config/thinking: plain requests from then on

    // ─────────────────────────────────────────────────────────────────────
    // Question kinds
    // ─────────────────────────────────────────────────────────────────────
    const K = {
        QUIZ:        'quiz',
        MULTI:       'multi',
        TF:          'tf',
        TYPE:        'type',
        WORDCLOUD:   'wordcloud',
        OPENENDED:   'openended',
        SLIDER:      'slider',
        PIN:         'pin',
        PUZZLE:      'puzzle',
        SCALE:       'scale',
        NPS:         'nps',
        LOBBY:       'lobby',
        LEADERBOARD: 'leaderboard',
        UNKNOWN:     'unknown',
    };

    // ─────────────────────────────────────────────────────────────────────
    // DOM helpers
    // ─────────────────────────────────────────────────────────────────────
    const S = (el, css) => { el.setAttribute('style', css); return el; };
    const D = (tag, css) => S(document.createElement(tag), css);
    const root = () => document.body || document.documentElement;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const dfs = el => (el && el.getAttribute && el.getAttribute('data-functional-selector')) || '';

    // The whole UI lives in a closed shadow root: page CSS cannot touch it, page queries
    // cannot see it, and its own updates do not wake the MutationObserver below.
    const host = D('div', 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;');
    const ui = host.attachShadow({ mode: 'closed' });
    const kwStyle = document.createElement('style');
    kwStyle.textContent =
        '@keyframes kwp{from{box-shadow:0 0 12px 3px rgba(0,255,136,.5)}to{box-shadow:0 0 26px 10px rgba(0,255,136,.95)}}' +
        '@keyframes kwpulse{0%,100%{transform:translate(-50%,-50%) scale(1);opacity:1}50%{transform:translate(-50%,-50%) scale(1.15);opacity:.7}}';
    ui.appendChild(kwStyle);

    // ─────────────────────────────────────────────────────────────────────
    // Floating badge + panel UI
    // ─────────────────────────────────────────────────────────────────────
    const badge = D('div',
        'position:fixed;top:10px;right:10px;z-index:2147483647;' +
        'background:#111827;color:#e3b341;border:2px solid #e3b341;' +
        'border-radius:20px;font-family:monospace;font-size:13px;' +
        'padding:6px 14px;cursor:pointer;user-select:none;' +
        'box-shadow:0 2px 14px rgba(0,0,0,.8);pointer-events:auto;white-space:nowrap;');
    badge.textContent = '🎯 kahoot++';

    const panel = D('div',
        'display:none;position:fixed;top:48px;right:10px;z-index:2147483647;' +
        'background:#0d1117;border:1px solid #30363d;border-radius:10px;' +
        'padding:14px;width:330px;font-family:monospace;font-size:11px;color:#8b949e;' +
        'box-shadow:0 6px 28px rgba(0,0,0,.85);pointer-events:auto;' +
        'max-height:85vh;overflow-y:auto;');

    function mkRow(id, col) {
        const el = D('div',
            'padding:7px 9px;background:#161b22;border:1px solid #21262d;' +
            'border-radius:5px;margin-bottom:7px;word-break:break-word;' +
            'white-space:pre-wrap;line-height:1.45;color:' + col + ';');
        el.id = id; el.textContent = id + ': —'; return el;
    }
    function mkBtn(label, col, fn) {
        const b = D('button',
            'flex:1;border:none;border-radius:4px;padding:5px 7px;font-size:11px;' +
            'font-family:monospace;cursor:pointer;pointer-events:auto;background:' + col + ';color:#fff;');
        b.textContent = label; b.onclick = fn; return b;
    }
    function mkInput(ph, val) {
        const i = D('input',
            'width:100%;background:#161b22;color:#e3b341;border:1px solid #374151;' +
            'border-radius:4px;padding:5px 7px;font-size:11px;font-family:monospace;' +
            'outline:none;box-sizing:border-box;margin-bottom:6px;pointer-events:auto;');
        i.type = 'text'; i.placeholder = ph; i.value = val || '';
        return i;
    }

    const rowQ = mkRow('Q', '#58a6ff');
    const rowK = mkRow('K', '#f0883e');
    const rowA = mkRow('A', '#3fb950');
    const rowR = mkRow('R', '#ffa657');

    const btnRow = D('div', 'display:flex;gap:6px;margin-bottom:10px;');
    btnRow.appendChild(mkBtn('scan DOM', '#1d4ed8', doScan));
    btnRow.appendChild(mkBtn('force now', '#166534', forceNow));

    // Claude section
    const claudeSec = D('div', 'margin-bottom:10px;');
    const ckLbl = D('div', 'color:#8b949e;margin-bottom:4px;'); ckLbl.textContent = 'Claude API key (sk-ant-...)';
    const cki = mkInput('paste Claude key...', claudeKey); cki.type = 'password';
    const btnSaveClaude = mkBtn('save key', '#374151', () => {
        claudeKey = cki.value.trim();
        GM_setValue('claude_key', claudeKey);
        flashStatus('✓ saved', '#3fb950', 1500);
    });
    btnSaveClaude.style.width = '100%';
    const cmLbl = D('div', 'color:#8b949e;margin:6px 0 4px;'); cmLbl.textContent = 'Text model (fast/cheap)';
    const cmi = mkInput('claude-haiku-5-5', claudeModel);
    const cvLbl = D('div', 'color:#8b949e;margin:6px 0 4px;'); cvLbl.textContent = 'Vision model (reads images)';
    const cvi = mkInput('claude-sonnet-5-5', claudeVisionModel);
    const btnSaveModels = mkBtn('save models', '#374151', () => {
        claudeModel       = cmi.value.trim() || 'claude-haiku-5-5';
        claudeVisionModel = cvi.value.trim() || claudeModel;
        GM_setValue('claude_model', claudeModel);
        GM_setValue('claude_vision_model', claudeVisionModel);
        plainModels.clear();
        flashStatus('✓ saved', '#3fb950', 1500); updateInfo();
    });
    btnSaveModels.style.width = '100%';
    claudeSec.appendChild(ckLbl); claudeSec.appendChild(cki); claudeSec.appendChild(btnSaveClaude);
    claudeSec.appendChild(cmLbl); claudeSec.appendChild(cmi);
    claudeSec.appendChild(cvLbl); claudeSec.appendChild(cvi); claudeSec.appendChild(btnSaveModels);

    // Auto-click row
    const acRow = D('div', 'display:flex;gap:6px;margin-bottom:8px;align-items:center;font-size:11px;');
    const acLbl = D('span', 'color:#8b949e;flex:1;'); acLbl.textContent = 'Auto-click (anti-cheat risk)';
    const btnAuto = mkBtn(autoClick ? 'ON' : 'OFF', autoClick ? '#dc2626' : '#374151', () => setAuto(!autoClick));
    btnAuto.style.flex = '0 0 50px';
    acRow.appendChild(acLbl); acRow.appendChild(btnAuto);

    // Stealth row
    const stRow = D('div', 'display:flex;gap:6px;margin-bottom:8px;align-items:center;font-size:11px;');
    const stLbl = D('span', 'color:#8b949e;flex:1;'); stLbl.textContent = 'Stealth (no overlays)';
    const btnStealth = mkBtn(stealth ? 'ON' : 'OFF', stealth ? '#6366f1' : '#374151', () => setStealth(!stealth));
    btnStealth.style.flex = '0 0 50px';
    stRow.appendChild(stLbl); stRow.appendChild(btnStealth);

    function setAuto(on) {
        autoClick = on;
        GM_setValue('kw_autoclick', autoClick);
        btnAuto.textContent = autoClick ? 'ON' : 'OFF';
        btnAuto.style.background = autoClick ? '#dc2626' : '#374151';
        flashStatus(autoClick ? '🤖 AUTO-CLICK ON' : '🤖 AUTO-CLICK OFF', autoClick ? '#dc2626' : '#8b949e', 2500);
        console.log('[kw] auto-click', autoClick ? 'ON' : 'OFF');
    }
    function setStealth(on) {
        stealth = on;
        GM_setValue('kw_stealth', stealth);
        btnStealth.textContent = stealth ? 'ON' : 'OFF';
        btnStealth.style.background = stealth ? '#6366f1' : '#374151';
        if (stealth) clearOverlays();
        flashStatus(stealth ? '🥷 STEALTH ON' : '🥷 STEALTH OFF', stealth ? '#6366f1' : '#8b949e', 2500);
        console.log('[kw] stealth', stealth ? 'ON' : 'OFF');
    }

    const infoLbl = D('div', 'color:#3fb950;font-size:11px;text-align:center;padding:6px 0;border-top:1px solid #21262d;margin-top:4px;');
    function updateInfo() {
        infoLbl.textContent = '🧠 ' + claudeModel + ' / vision: ' + claudeVisionModel;
    }
    updateInfo();

    const titleRow = D('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;');
    const titleEl  = D('span', 'color:#e3b341;font-weight:bold;font-size:12px;'); titleEl.textContent = 'kahoot++ v9 debug';
    const closeBtn = D('button', 'background:none;border:none;color:#8b949e;cursor:pointer;font-size:16px;pointer-events:auto;padding:0;');
    closeBtn.textContent = '✕'; closeBtn.onclick = () => { panel.style.display = 'none'; };
    titleRow.appendChild(titleEl); titleRow.appendChild(closeBtn);

    [titleRow, rowQ, rowK, rowA, rowR, btnRow, claudeSec, acRow, stRow, infoLbl].forEach(el => panel.appendChild(el));
    ui.appendChild(badge); ui.appendChild(panel);

    badge.onclick = () => {
        panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
        if (panel.style.display === 'block') {
            cki.value = claudeKey;
            cmi.value = claudeModel; cvi.value = claudeVisionModel;
            doScan();
        }
    };

    function ensureInDOM() {
        const r = root();
        if (r && host.parentNode !== r) r.appendChild(host);
    }

    let statusSeq = 0;
    function setStatus(t, c) {
        statusSeq++;
        badge.textContent = t;
        badge.style.color = c || '#e3b341';
        badge.style.borderColor = c || '#e3b341';
    }
    function resetBadge() {
        if (stealth) { setStatus(autoClick ? '🥷 [AUTO]' : '🥷', '#6366f1'); return; }
        setStatus('🎯 kahoot++' + (autoClick ? ' [AUTO]' : ''), autoClick ? '#dc2626' : '#e3b341');
    }
    // Show a notice, then go back to the idle badge — unless something newer (an answer) is on it by then.
    function flashStatus(t, c, ms) {
        setStatus(t, c);
        const seq = statusSeq;
        setTimeout(() => { if (statusSeq === seq) resetBadge(); }, ms);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Overlays (re-laid out on every tick, so they follow their target)
    // ─────────────────────────────────────────────────────────────────────
    function clearOverlays() { overlays.forEach(o => o.el.remove()); overlays = []; }

    // find(): element the overlay sticks to; place(el, rect): positions it. Both optional.
    function addOverlay(el, find, place) {
        const o = { el, find, place, display: el.style.display };
        ui.appendChild(el); overlays.push(o);
        layoutOverlay(o);
        return el;
    }
    function layoutOverlay(o) {
        if (!o.place) return;
        const target = o.find();
        const r = target && target.isConnected ? target.getBoundingClientRect() : null;
        if (!r || !r.width) { o.el.style.display = 'none'; return; }
        o.el.style.display = o.display;
        o.place(o.el, r, target);
    }
    const layoutOverlays = () => overlays.forEach(layoutOverlay);

    function showRing(target, label, find) {
        if (stealth || !target) return;
        find = find || (() => target);
        addOverlay(D('div',
            'position:fixed;pointer-events:none;z-index:2147483646;' +
            'border:4px solid #00ff88;border-radius:8px;box-sizing:border-box;' +
            'animation:kwp .8s ease-in-out infinite alternate;'),
            find, (el, r) => {
                el.style.top    = (r.top    - 5)  + 'px';
                el.style.left   = (r.left   - 5)  + 'px';
                el.style.width  = (r.width  + 10) + 'px';
                el.style.height = (r.height + 10) + 'px';
            });
        if (label === undefined) return;
        const b = D('div',
            'position:fixed;pointer-events:none;z-index:2147483647;' +
            'background:#00ff88;color:#0d1117;border-radius:17px;' +
            'min-width:34px;height:34px;padding:0 8px;box-sizing:border-box;' +
            'display:flex;align-items:center;justify-content:center;' +
            'font-family:monospace;font-size:18px;font-weight:bold;' +
            'box-shadow:0 0 14px rgba(0,255,136,.9);');
        b.textContent = String(label);
        addOverlay(b, find, (el, r) => {
            el.style.top  = (r.top  - 12) + 'px';
            el.style.left = (r.left - 12) + 'px';
        });
    }

    function showTextHint(text, bottom) {
        if (stealth) return;
        const ov = D('div',
            'position:fixed;z-index:2147483646;pointer-events:none;' +
            'left:50%;transform:translateX(-50%);bottom:' + (bottom || 140) + 'px;' +
            'background:#0d1117;border:3px solid #00ff88;border-radius:10px;' +
            'color:#00ff88;font-family:monospace;font-size:20px;font-weight:bold;' +
            'padding:10px 28px;box-shadow:0 0 24px rgba(0,255,136,.5);' +
            'white-space:nowrap;max-width:80vw;overflow:hidden;text-overflow:ellipsis;');
        ov.textContent = '→ ' + text;
        addOverlay(ov);
    }

    function showCrosshair(find, xPct, yPct) {
        if (stealth) return;
        const at = target => {
            const b = imageBox(target);
            return { x: b.left + b.width * xPct / 100, y: b.top + b.height * yPct / 100 };
        };
        addOverlay(D('div',
            'position:fixed;z-index:2147483646;pointer-events:none;' +
            'width:80px;height:80px;border-radius:50%;box-sizing:border-box;' +
            'border:3px dashed #00ff88;' +
            'animation:kwp 1s ease-in-out infinite alternate;'),
            find, (el, r, target) => { const p = at(target); el.style.top = (p.y - 40) + 'px'; el.style.left = (p.x - 40) + 'px'; });
        addOverlay(D('div',
            'position:fixed;z-index:2147483647;pointer-events:none;' +
            'width:28px;height:28px;border-radius:50%;box-sizing:border-box;' +
            'background:#00ff88;border:3px solid #0d1117;' +
            'box-shadow:0 0 20px rgba(0,255,136,.9),0 0 40px rgba(0,255,136,.6);' +
            'animation:kwpulse 1s ease-in-out infinite;'),
            find, (el, r, target) => { const p = at(target); el.style.top = p.y + 'px'; el.style.left = p.x + 'px'; });
    }

    // ─────────────────────────────────────────────────────────────────────
    // Text extraction
    // ─────────────────────────────────────────────────────────────────────
    // innerText flattens <sup>/<sub>: "x<sup>2</sup>" would read "x2" and "e<sup>3x</sup>" "e3x".
    // Math questions depend on them, so they are kept as x^2, e^(3x), a_1.
    function mathText(el) {
        let out = '';
        const shown = getComputedStyle(el).visibility === 'visible';   // like innerText: hidden copies do not count
        for (const n of el.childNodes) {
            if (n.nodeType === 3) { if (shown) out += n.data; continue; }
            if (n.nodeType !== 1 || getComputedStyle(n).display === 'none') continue;
            const inner = mathText(n);
            if (n.tagName === 'SUP' || n.tagName === 'SUB') {
                const t = inner.trim();
                if (t) out += (n.tagName === 'SUP' ? '^' : '_') + (/^(\w|\d+)$/.test(t) ? t : '(' + t + ')');
            } else out += n.tagName === 'BR' ? '\n' : inner;
        }
        return out;
    }

    // Kahoot renders some labels two or three times (visible + assistive copies): collapse them.
    function cleanText(el) {
        const raw = (el.querySelector('sup,sub') ? mathText(el) : (el.innerText || el.textContent || '')).trim();
        if (!raw) return '';
        const len = raw.length;
        for (let n = 2; n <= 4; n++) {
            if (len % n !== 0) continue;
            const part = raw.slice(0, len / n);
            if (part.length >= 4 && raw === part.repeat(n)) return part.trim();
        }
        return raw;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Page reading
    // ─────────────────────────────────────────────────────────────────────
    // Solo / self-paced games keep neighbouring question cards in the DOM: read only the active one.
    function scope() {
        return document.querySelector('[data-functional-selector^="nano-game-block"][data-functional-selector$="-active"]') || document;
    }
    function visible(el) {
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    }

    // Answer buttons / tiles (2–6)
    function getAnswerEls() {
        const sc = scope();
        const byDfs = [...sc.querySelectorAll('[data-functional-selector^="answer-"]')]
            .filter(el => /^answer-\d+$/.test(dfs(el)) && visible(el));
        if (byDfs.length >= 2) return byDfs.slice(0, 6);

        const threshold = window.innerHeight * 0.45;
        const btns = [...sc.querySelectorAll('button,[role="button"]')].filter(b => {
            const r = b.getBoundingClientRect();
            const txt = cleanText(b);
            return r.width > 80 && r.height > 36 && r.top > threshold
                && r.bottom < window.innerHeight + 20 && txt.length > 0 && txt.length < 160;
        }).sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            const dr = Math.round(ra.top / 15) - Math.round(rb.top / 15);
            return dr !== 0 ? dr : ra.left - rb.left;
        });
        if (btns.length >= 2 && btns.length <= 8) return btns.slice(0, 6);
        return [];
    }
    // A picture inside an answer: <img>, SVG <image>, or a div painted with a background-image.
    const answerImg  = el => el.querySelector('img,image,[data-functional-selector="image-answer"],[role="img"][style*="background-image"]');
    function answerText(el) {
        const t = cleanText(el);
        if (t) return t;
        const im = answerImg(el);
        if (!im) return '';
        const alt = (im.getAttribute('aria-label') || im.getAttribute('alt') || '').trim();
        return alt ? '[image: ' + alt + ']' : '[image]';
    }

    function getQuestion() {
        const sc = scope();
        for (const k of ['block-title','question-title','question-text']) {
            const el = sc.querySelector('[data-functional-selector="' + k + '"]');
            if (el) { const t = cleanText(el); if (t.length > 2) return t; }
        }
        for (const f of ['QuestionTitle','QuestionText','questionTitle','question-title']) {
            const el = sc.querySelector('[class*="' + f + '"]');
            if (el) { const t = cleanText(el); if (t.length > 2) return t; }
        }
        const mid = window.innerHeight * 0.5;
        return [...sc.querySelectorAll('p,h1,h2,h3,div,span')]
            .filter(el => {
                if (el.tagName === 'BUTTON' || el.closest('button,[role="button"],label')) return false;
                const r = el.getBoundingClientRect(), t = cleanText(el);
                return t.length > 5 && t.length < 400 && r.width > 120 && r.height > 18
                    && r.top > 40 && r.bottom < window.innerHeight * 0.78 && el.children.length < 4;
            })
            .sort((a, b) => {
                const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
                return Math.abs((ra.top + ra.height/2) - mid) - Math.abs((rb.top + rb.height/2) - mid);
            })[0]?.innerText?.trim() ?? null;
    }

    function getTypeInput() {
        return [...scope().querySelectorAll('input[type="text"],textarea,input:not([type])')].find(el => {
            const r = el.getBoundingClientRect();
            return r.width > 100 && r.top > window.innerHeight * 0.35 && r.bottom < window.innerHeight + 10;
        }) || null;
    }

    function getSliderInput() {
        return [...scope().querySelectorAll('input[type="range"],[role="slider"]')].find(el => {
            const r = el.getBoundingClientRect();
            return r.width > 50 && r.top > 60 && r.bottom < window.innerHeight;
        }) || null;
    }

    function getPinBoard() {
        const sc = scope();
        return sc.querySelector('[data-functional-selector="pin-input-svg"]')
            || sc.querySelector('[data-functional-selector*="pin-answer"]')
            || sc.querySelector('[class*="PinAnswer"],[class*="pin-answer"]');
    }

    // The question picture: an <img>, or an SVG <image> on the pin board.
    function getQuestionImage() {
        const sc = scope();
        for (const sel of [
            '[data-functional-selector="media-container__media-image"]',
            '[data-functional-selector="media-container"] img',
            '[data-functional-selector="block-image"] img',
            '[data-functional-selector="question-image"] img',
            '[data-functional-selector="pin-answer-image"] img',
            '[class*="QuestionImage"] img',
            '[class*="PinAnswerImage"] img',
        ]) {
            // The address is all that is needed (pictures go to the API by URL), so a picture
            // that is still loading counts: on a slow connection it has no size yet.
            const el = sc.querySelector(sel);
            if (el && imageUrl(el)) return el;
        }
        const imgs = [...sc.querySelectorAll('img')].filter(img => {
            if (img.closest('[data-functional-selector^="answer-"],[data-functional-selector="avatar"],button,label')) return false;
            const r = img.getBoundingClientRect();
            return r.width > 100 && r.height > 70 && r.top > 20 && r.top < window.innerHeight * 0.75;
        });
        return imgs.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
    }
    // The card has a media box but its picture has no address yet (slow page): the question is not ready.
    function imagePending() {
        const box = scope().querySelector('[data-functional-selector="media-container"]');
        return !!box && !box.querySelector('video,iframe') && !getQuestionImage();
    }
    function imageUrl(el) {
        if (!el) return '';
        if (el instanceof HTMLImageElement) return el.currentSrc || el.src || '';
        const direct = el.getAttribute('data-media-src') || el.getAttribute('href') || el.getAttribute('xlink:href');
        if (direct) return direct;
        const bg = /url\(["']?([^"')]+)["']?\)/.exec(el.style.backgroundImage || '');
        return bg ? bg[1] : '';
    }
    // Where the picture itself sits on screen (an object-fit:contain <img> is letterboxed inside its box).
    function imageBox(el) {
        const r = el.getBoundingClientRect();
        if (!(el instanceof HTMLImageElement) || !el.naturalWidth) return r;
        const fit = getComputedStyle(el).objectFit;
        if (fit !== 'contain' && fit !== 'scale-down') return r;
        const s = Math.min(r.width / el.naturalWidth, r.height / el.naturalHeight);
        const w = el.naturalWidth * s, h = el.naturalHeight * s;
        return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
    }

    function imgToBase64(imgEl) {
        try {
            const srcW = imgEl.naturalWidth || imgEl.width;
            const srcH = imgEl.naturalHeight || imgEl.height;
            if (!srcW || !srcH) return null;
            const w = Math.min(srcW, IMG_MAX_W);
            const h = Math.round(srcH * w / srcW);
            const c = document.createElement('canvas');
            c.width = w; c.height = h;
            const g = c.getContext('2d');
            g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
            g.drawImage(imgEl, 0, 0, w, h);
            return c.toDataURL('image/jpeg', IMG_QUAL).split(',')[1];
        } catch(e) { return null; }   // cross-origin picture: the canvas is tainted
    }

    // ─────────────────────────────────────────────────────────────────────
    // Kind detection
    // ─────────────────────────────────────────────────────────────────────
    function isLeaderboardScreen() {
        const dq = sel => document.querySelector(sel);
        if (dq('[data-functional-selector="feedback-text"]')) return true;
        if (dq('[data-functional-selector^="podium-"]'))      return true;
        if (dq('[data-functional-selector*="scoreboard"]'))   return true;
        if (dq('[data-functional-selector="correct-answer-text"]')) return true;
        if (dq('[data-functional-selector="incorrect-answer-text"]')) return true;
        if (dq('[class*="Podium"]')) return true;
        return false;
    }

    function isLobbyScreen() {
        return !!(document.querySelector('[data-functional-selector="game-pin-input"]') ||
                  document.querySelector('[data-functional-selector="username-input"]') ||
                  document.querySelector('[data-functional-selector="join-button"]'));
    }

    // The current question was already answered (or timed out): nothing left to do on it.
    function isAnswered() {
        const sc = scope();
        if (sc.querySelector('[data-functional-selector^="nano-result-banner"]')) return true;
        if (sc.querySelector('[data-submitted="true"]')) return true;
        const els = getAnswerEls();
        return els.length >= 2 && els.every(el => el.disabled || el.getAttribute('aria-disabled') === 'true');
    }

    function getSubmitButton() {
        return [...scope().querySelectorAll('button[type="submit"],[data-functional-selector*="submit"],[data-testid*="submit"]')]
            .find(b => !/^answer-\d+$/.test(dfs(b)) && visible(b)) || null;
    }

    function isMultiSelect() {
        const sc = scope();
        if (sc.querySelector('[data-functional-selector="submit-answer-button"]')) return true;
        if (sc.querySelector('[data-functional-selector^="multi-select-"],[data-testid^="multi-select-"]')) return true;
        if (sc.querySelector('[class*="multi-select" i],[class*="multiselect" i],[class*="multi_select" i]')) return true;
        return getAnswerEls().some(el => el.querySelector('input[type="checkbox"]') || el.getAttribute('role') === 'checkbox');
    }

    // Puzzle tiles in their CURRENT order. The DOM order does not follow moves: the position is
    // the number at the end of the tile's selector, or failing that where it sits on screen.
    function getPuzzleTiles() {
        const sc = scope();
        let tiles = [...sc.querySelectorAll('[data-functional-selector^="answer-"]')]
            .filter(el => /^answer-\d+$/.test(dfs(el)) && visible(el));
        if (tiles.length < 2) tiles = [...sc.querySelectorAll('[draggable="true"]')].filter(visible);
        const nums = tiles.map(el => (/-(\d+)$/.exec(dfs(el)) || [])[1]);
        if (nums.every(Boolean) && new Set(nums).size === tiles.length) {
            return tiles.map((el, i) => [+nums[i], el]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
        }
        const at = el => { const r = el.getBoundingClientRect(); return [Math.round(r.top / 12), r.left]; };
        return tiles.sort((a, b) => { const pa = at(a), pb = at(b); return pa[0] - pb[0] || pa[1] - pb[1]; });
    }

    function detectKind() {
        if (isLobbyScreen())       return K.LOBBY;
        if (isLeaderboardScreen()) return K.LEADERBOARD;
        if (isAnswered())          return K.LEADERBOARD;

        const sc = scope();
        if (getPinBoard()) return K.PIN;

        if (sc.querySelector('[data-functional-selector*="puzzle"],[data-functional-selector*="jumble"]')
         || sc.querySelector('[data-functional-selector*="drop-zone"]')
         || sc.querySelector('[class*="Puzzle"],[class*="puzzle"],[class*="jumble" i]')
         || sc.querySelectorAll('[draggable="true"]').length >= 2) {
            return K.PUZZLE;
        }

        const numBtns = [...sc.querySelectorAll('button,[role="button"]')]
            .filter(b => /^(10|[0-9])$/.test(cleanText(b)));
        const slider = getSliderInput();
        if (numBtns.length >= 10 && !slider) return K.NPS;

        if (sc.querySelector('[data-functional-selector^="scale-"]')) return K.SCALE;

        if (slider) return K.SLIDER;

        const input = getTypeInput();
        if (input) {
            if (input.tagName === 'TEXTAREA') return K.OPENENDED;
            const ml = parseInt(input.getAttribute('maxlength') || '0', 10);
            if (ml > 0 && ml <= 25) return K.WORDCLOUD;
            return K.TYPE;
        }

        const btns = getAnswerEls();
        if (btns.length >= 2) {
            if (isMultiSelect()) return K.MULTI;
            return btns.length === 2 ? K.TF : K.QUIZ;
        }

        return K.UNKNOWN;
    }

    // What is on screen right now, plus a key that identifies this exact question.
    function snapshot() {
        const kind = detectKind();
        if (kind === K.LOBBY || kind === K.LEADERBOARD || kind === K.UNKNOWN) return null;
        const q = getQuestion();
        if (!q) return null;
        const sc = scope(), img = getQuestionImage();
        if (!img && imagePending()) {                     // answering without the picture would be a blind guess
            if (!imgWaitSince) imgWaitSince = Date.now();
            if (Date.now() - imgWaitSince < IMG_WAIT_MS) return null;
        } else imgWaitSince = 0;
        const key = [sc === document ? '' : dfs(sc), kind, q,
            getAnswerEls().map(el => answerText(el) + imageUrl(answerImg(el))).sort().join('¦'),
            imageUrl(img)].join('|');
        return { kind, q, key, img };
    }

    // ─────────────────────────────────────────────────────────────────────
    // Claude backend
    // ─────────────────────────────────────────────────────────────────────
    const STALE = { stale: true };

    function gmRequest(opts) {
        return new Promise((resolve, reject) => {
            inflight = GM_xmlhttpRequest(Object.assign({
                timeout: API_TIMEOUT,
                onload: resolve,
                onerror()   { reject('network error'); },
                ontimeout() { reject('timeout'); },
                onabort()   { reject(STALE); },
            }, opts));
        });
    }

    const obj = props => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });
    const indexOf = n => ({ type: 'integer', enum: [...Array(n).keys()] });

    // Seconds left on the question's countdown, or null when the page shows none.
    function secondsLeft() {
        const t = scope().querySelector('[role="timer"],[data-functional-selector="line-countdown"],[data-functional-selector*="countdown"]');
        const m = t && /\d+/.exec(t.textContent || '');
        return m ? parseInt(m[0], 10) : null;
    }
    // How hard the model should think. Measured on 20 picture-only AP Calculus problems (twice):
    // low 14-16/20, medium 16/20, high 20/20, all around 2 s, since thinking only starts when a
    // question needs it. So: high whenever the clock allows, lighter on short timers.
    function pickEffort() {
        const left = secondsLeft();
        if (left === null) return 'medium';
        return left >= 30 ? 'high' : left >= 15 ? 'medium' : 'low';
    }

    function buildBody(model, content, schema, plain, effort) {
        const body = { model, max_tokens: MAX_TOKENS, messages: [{ role: 'user', content }] };
        if (plain) return body;
        // Thinking stays on (adaptive); effort is the lever. Disabling it cost accuracy: Haiku went
        // 19/20 -> 20/20 on calculus text questions for +0.3 s per answer.
        body.output_config = { effort, format: { type: 'json_schema', schema } };
        return body;
    }

    // A picture goes to the API as its URL (no canvas, so cross-origin CDN pictures work);
    // inline data only for data:/blob: sources or after the API failed to fetch the URL.
    function imageSource(el) {
        let url = imageUrl(el);
        if (/^https:\/\/images-cdn\.kahoot\.it\//.test(url)) {    // the CDN resizes on request: no point in more pixels than the model reads
            url = url.replace(/([?&]width=)(\d+)/, (m, k, w) => k + Math.min(+w, IMG_MAX_W));
        }
        if (/^https?:\/\//.test(url)) return { type: 'url', url };
        const m = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/.exec(url);
        if (m) return { type: 'base64', media_type: m[1], data: m[2] };
        const b64 = el instanceof HTMLImageElement ? imgToBase64(el) : null;
        return b64 ? { type: 'base64', media_type: 'image/jpeg', data: b64 } : null;
    }
    async function inlineImage(src) {
        if (src.type !== 'url') return src;
        const res = await gmRequest({ method: 'GET', url: src.url, responseType: 'arraybuffer' });
        const mime = (/content-type:\s*(image\/(?:jpeg|png|gif|webp))/i.exec(res.responseHeaders || '') || [])[1];
        if (res.status !== 200 || !mime || !res.response) throw 'image download failed';
        const bytes = new Uint8Array(res.response);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return { type: 'base64', media_type: mime, data: btoa(bin) };
    }

    function parseReply(text) {
        let data = null;
        try { data = JSON.parse(text); } catch(e) {
            const m = /\{[\s\S]*\}/.exec(text);
            if (m) { try { data = JSON.parse(m[0]); } catch(e2) {} }
        }
        return Object.assign({}, data && typeof data === 'object' ? data : {}, { raw: text });
    }

    // cleanText() writes superscripts as ^ and subscripts as _ ; say so, or "e^2πt" gets read as e^(2πt).
    const NOTATION = 'Notation: ^ marks a superscript and _ a subscript, and each applies only to the single token ' +
        'or the bracket right after it: e^2πt is (e^2)·π·t, e^(2πt) is e to the power 2πt.\n\n';

    // Ask Claude; resolves to the parsed JSON reply (always with .raw = the reply text).
    async function askAI(ctx, prompt, imgEls, schema) {
        if (!claudeKey) { setStatus('⚠ no key', '#ff7b72'); throw 'no claude key'; }
        if (/[\^_]/.test(prompt)) prompt = prompt.replace('Question: ', NOTATION + 'Question: ');
        let images = (imgEls || []).filter(Boolean).map(imageSource).filter(Boolean);
        const model = images.length ? claudeVisionModel : claudeModel;
        let plain = plainModels.has(model), inlined = false, waits = 0;
        const effort = pickEffort();
        rowR.textContent = 'R: using ' + model + ' · ' + effort + (images.length > 1 ? ' (' + images.length + ' imgs)' : '') + '...';

        for (let attempt = 0; attempt < 6; attempt++) {
            if (ctx.stale()) throw STALE;
            const content = images.map(source => ({ type: 'image', source }));
            content.push({ type: 'text', text: prompt });
            const res = await gmRequest({
                method: 'POST',
                url: 'https://api.anthropic.com/v1/messages',
                headers: {
                    'Content-Type': 'application/json',
                    'x-api-key': claudeKey,
                    'anthropic-version': '2023-06-01',
                    'anthropic-dangerous-direct-browser-access': 'true',
                },
                data: JSON.stringify(buildBody(model, content, schema, plain, effort)),
            });
            rowR.textContent = 'R: ' + res.status + ' ' + String(res.responseText).slice(0, 220);
            let parsed = null;
            try { parsed = JSON.parse(res.responseText); } catch(e) {}
            const msg = parsed?.error?.message || ('HTTP ' + res.status);

            if (res.status === 200 && parsed) {
                if (parsed.stop_reason === 'refusal') throw 'refused by the model';
                const text = (parsed.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
                if (!text) throw parsed.stop_reason === 'max_tokens' ? 'ran out of max_tokens' : 'empty reply';
                return parseReply(text);
            }
            if (res.status === 429 || res.status >= 500) {              // rate limit / overloaded (529): brief backoff
                if (waits >= 2) throw msg;
                await sleep(500 * Math.pow(2, waits++));
                continue;
            }
            if (res.status === 400) {
                const urls = images.some(s => s.type === 'url');
                if (urls && !inlined && (plain || /image|url|download|fetch|media/i.test(msg))) {
                    images = await Promise.all(images.map(inlineImage)); inlined = true; continue;
                }
                if (!plain) { plain = true; plainModels.add(model); continue; }   // older model: no effort / JSON schema
            }
            if (res.status === 401 || res.status === 403) setStatus('⚠ bad key', '#ff7b72');
            throw msg;
        }
        throw 'too many attempts';
    }

    // ─────────────────────────────────────────────────────────────────────
    // Response parsers (fallbacks for replies that did not come back as the asked JSON)
    // ─────────────────────────────────────────────────────────────────────
    function parseDigits(raw, count) {
        const max = Math.min(count - 1, 5);
        if (max < 0) return [];
        const re = new RegExp('[0-' + max + ']', 'g');
        const lines = String(raw).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
            const hits = lines[i].match(re);
            if (hits) return [...new Set(hits.map(Number))];
        }
        return [];
    }

    function parseNumber(raw) {
        const m = String(raw).match(/-?\d+(?:\.\d+)?/);
        return m ? parseFloat(m[0]) : null;
    }

    function parsePercent(raw) {
        const nums = String(raw).match(/-?\d+(?:\.\d+)?/g);
        if (!nums || nums.length < 2) return null;
        const x = parseFloat(nums[0]);
        const y = parseFloat(nums[1]);
        if (isNaN(x) || isNaN(y)) return null;
        return { x, y };
    }

    // Exactly the numbers 1..n, each once.
    function parsePermutation(raw, n) {
        const nums = (Array.isArray(raw) ? raw : (String(raw).match(/\d+/g) || [])).map(Number).slice(0, n);
        return nums.length === n && new Set(nums).size === n && nums.every(x => Number.isInteger(x) && x >= 1 && x <= n) ? nums : null;
    }

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    // ─────────────────────────────────────────────────────────────────────
    // Scan debug
    // ─────────────────────────────────────────────────────────────────────
    function doScan() {
        const q = getQuestion();
        const kind = detectKind();
        const els = getAnswerEls();
        const img = getQuestionImage();
        rowQ.textContent = (q ? '✓ Q: "' + q.slice(0, 160) + '"' : '❌ Q: not found') + (img ? ' [📷]' : '');
        rowK.textContent = 'K: ' + kind;
        rowA.textContent = els.length
            ? '✓ A (' + els.length + '):\n' + els.map((e,i) => '  '+i+': "'+answerText(e).slice(0,60)+'"').join('\n')
            : '❌ A: no buttons found';
    }

    // ─────────────────────────────────────────────────────────────────────
    // Input simulation
    // ─────────────────────────────────────────────────────────────────────
    function getReactProps(el) {
        if (!el) return null;
        const node = el.wrappedJSObject || el;
        for (const k of Object.keys(node)) {
            if (k.startsWith('__reactProps$')) return node[k];
            if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
                const p = node[k] && node[k].memoizedProps;
                if (p) return p;
            }
        }
        return null;
    }

    // Kahoot's own handlers test event.isTrusted, so events dispatched from a script are dropped.
    // Calling the React handler directly with an event that says isTrusted gets through.
    function reactEvent(el, type, extra) {
        const r = el.getBoundingClientRect();
        const at = Object.assign({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }, extra);
        return Object.assign({
            preventDefault() {}, stopPropagation() {}, persist() {},
            isDefaultPrevented: () => false, isPropagationStopped: () => false,
            target: el, currentTarget: el, type, isTrusted: true, bubbles: true,
            button: 0, buttons: 0, detail: 1, pageX: at.clientX, pageY: at.clientY,
            nativeEvent: new MouseEvent(type, Object.assign({ bubbles: true, cancelable: true, view: window, button: 0, detail: 1 }, at)),
        }, at);
    }
    // Runs the nearest React handler of that name (the element, then up to 3 ancestors).
    function callReactHandler(el, handlerName, extra) {
        let node = el;
        for (let i = 0; i < 4 && node; i++) {
            const props = getReactProps(node);
            const fn = props && props[handlerName];
            if (typeof fn === 'function') {
                try {
                    fn(Object.assign(reactEvent(el, handlerName.slice(2).toLowerCase(), extra), { currentTarget: node }));
                    return true;
                } catch(e) { console.warn('[kw] ' + handlerName + ' threw:', e); return false; }
            }
            node = node.parentElement;
        }
        return false;
    }

    function dispatchClickChain(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width  / 2;
        const cy = r.top  + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const target = hit && el.contains(hit) ? hit : el;
        const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: cx, clientY: cy };
        const pOpts = Object.assign({}, base, { pointerType: 'mouse', isPrimary: true, pointerId: 1 });
        try {
            target.dispatchEvent(new PointerEvent('pointerover', pOpts));
            target.dispatchEvent(new PointerEvent('pointerenter', pOpts));
            target.dispatchEvent(new MouseEvent('mouseover', base));
            target.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, pOpts, { buttons: 1 })));
            target.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, base, { buttons: 1 })));
            target.dispatchEvent(new PointerEvent('pointerup', pOpts));
            target.dispatchEvent(new MouseEvent('mouseup', base));
            target.dispatchEvent(new MouseEvent('click', base));
            return true;
        } catch(e) { return false; }
    }

    // Everything that changes when a press lands.
    function pressState(el) {
        return [el.isConnected, el.disabled, el.getAttribute('aria-pressed'), el.getAttribute('aria-checked'),
            el.className, isAnswered(), dfs(scope())].join('|');
    }
    async function changed(el, before, ms) {
        for (let t = 0; t < ms; t += 40) {
            if (pressState(el) !== before) return true;
            await sleep(40);
        }
        return pressState(el) !== before;
    }
    // One press: React handler first, DOM events only if that changed nothing. Never both blindly,
    // or a toggle would flip twice.
    async function fireClick(el) {
        if (!el) return false;
        const before = pressState(el);
        if (callReactHandler(el, 'onClick') && await changed(el, before, 320)) {
            console.log('[kw] react onClick fired on', el); return true;
        }
        dispatchClickChain(el);
        const ok = await changed(el, before, 240);
        if (ok) console.log('[kw] event chain fired on', el);
        return ok;
    }

    // Select one answer. Checkbox-style answers are set, never toggled blindly.
    async function selectAnswer(el) {
        if (!el) return false;
        const box = el.matches('input[type="checkbox"],input[type="radio"]') ? el : el.querySelector('input[type="checkbox"],input[type="radio"]');
        if (box) {
            const settled = async () => { for (let t = 0; t < 240 && !box.checked; t += 40) await sleep(40); return box.checked; };
            if (!box.checked) callReactHandler(box, 'onChange', { target: box });
            if (!await settled()) { box.click(); await settled(); }
            return box.checked;
        }
        if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true') return true;
        return fireClick(el);
    }

    function setNativeValue(input, value) {
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, String(value));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Press the question's Submit button (multi-select, type answer, slider, pin, puzzle).
    async function submitAnswer(ctx) {
        let sub = null;
        for (let t = 0; t < 1500 && !ctx.stale(); t += 60) {     // it stays disabled until the answer registers
            sub = getSubmitButton();
            if (sub && !sub.disabled && sub.getAttribute('aria-disabled') !== 'true') break;
            await sleep(60);
        }
        if (!sub || sub.disabled || ctx.stale()) return false;
        if (await fireClick(sub)) return true;
        const form = sub.closest('form');
        if (!form) return false;
        const before = pressState(sub);
        if (!callReactHandler(form, 'onSubmit')) form.requestSubmit ? form.requestSubmit() : form.submit();
        return changed(sub, before, 320);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Per-kind handlers — each resolves true when it produced an answer
    // ─────────────────────────────────────────────────────────────────────
    async function handleChoice(ctx, q, img, multi) {
        const els = getAnswerEls();
        const n = els.length;
        const texts = els.map(answerText);
        rowA.textContent = 'A:\n' + texts.map((t,i) => '  '+i+': "'+t.slice(0,60)+'"').join('\n');

        const images = img ? [img] : [], withImg = [];
        els.forEach((el, i) => { const im = answerImg(el); if (im && imageUrl(im)) { images.push(im); withImg.push(i); } });
        const imgNote = withImg.length
            ? '\n\nAttached images, in order: ' + (img ? '[question image], ' : '') + withImg.map(i => 'option ' + i).join(', ')
            : '';

        const digits = [...Array(n).keys()].join(',');
        const prompt = (multi
            ? 'Kahoot multi-select question (' + n + ' options, ' + digits + '). Reply with ALL correct option numbers as JSON: {"answers":[0,2]}. NOTHING ELSE.\n\n'
            : 'Kahoot ' + (n === 2 ? 'two-option' : 'quiz') + ' question (' + n + ' options, ' + digits + '). Think carefully. Reply with the ONE correct option number as JSON: {"answer":0}. NOTHING ELSE.\n\n')
            + 'Question: ' + q + '\n\n'
            + texts.map((t,i) => i + ': ' + t).join('\n')
            + imgNote
            + '\n\nAnswer:';
        const schema = multi ? obj({ answers: { type: 'array', items: indexOf(n) } }) : obj({ answer: indexOf(n) });

        const res = await askAI(ctx, prompt, images, schema);
        if (ctx.stale()) return true;
        let choices = multi ? res.answers : [res.answer];
        choices = Array.isArray(choices) ? [...new Set(choices)].filter(i => Number.isInteger(i) && i >= 0 && i < n) : [];
        if (!choices.length) choices = parseDigits(res.raw, n);
        if (!multi) choices = choices.slice(0, 1);
        if (!choices.length) { setStatus('⚠ bad', '#ff7b72'); return false; }

        const fresh = getAnswerEls();                     // same question (not stale), so same order
        choices.forEach(i => showRing(fresh[i]));
        setStatus('✓ ' + choices.map(i => (texts[i] || '#' + i).slice(0, 12)).join(' + '), '#00ff88');
        if (!autoClick) return true;

        for (const i of choices) {
            if (ctx.stale()) return true;
            if (!await selectAnswer(fresh[i])) console.warn('[kw] answer ' + i + ' did not register');
        }
        if (multi && !ctx.stale()) await submitAnswer(ctx);
        return true;
    }

    async function handleTypeFamily(ctx, q, img, kind) {
        rowA.textContent = 'A: [' + kind + ']';
        const limit = kind === K.WORDCLOUD ? 20 : (kind === K.TYPE ? 60 : 200);
        const prompt =
            'Kahoot ' + kind + ' question. Reply with ONLY the exact short answer text (<= ' + limit + ' chars) as JSON: {"answer":"..."}. ' +
            'Kahoot compares it with the author\'s accepted answers by spelling, so give the most common everyday word or name for it: ' +
            'no article, no extra detail the question did not ask for (a snake is "snake", not its species), no explanation, nothing else.\n\n' +
            'Question: ' + q + '\n\nAnswer:';
        const res = await askAI(ctx, prompt, img ? [img] : [], obj({ answer: { type: 'string' } }));
        if (ctx.stale()) return true;
        const raw = typeof res.answer === 'string' ? res.answer : res.raw.split('\n')[0];
        const ans = raw.trim().replace(/^["'`]|["'`]$/g, '').slice(0, limit);
        if (!ans) { setStatus('⚠ no ans', '#ff7b72'); return false; }
        showTextHint(ans);
        setStatus('→ ' + ans.slice(0, 24), '#00ff88');
        if (!autoClick) return true;

        const input = getTypeInput();
        if (!input) return true;
        try { setNativeValue(input, ans); } catch(e) { console.warn('[kw] could not fill the input:', e); return true; }
        if (!await submitAnswer(ctx) && !ctx.stale()) {
            const key = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
            if (!callReactHandler(input, 'onKeyDown', key)) input.dispatchEvent(new KeyboardEvent('keydown', key));
        }
        return true;
    }

    async function handleSlider(ctx, q, img) {
        const slider = getSliderInput();
        if (!slider) { setStatus('⚠ no slider', '#ff7b72'); return false; }
        const min = parseFloat(slider.getAttribute('min') || slider.getAttribute('aria-valuemin') || '0');
        const max = parseFloat(slider.getAttribute('max') || slider.getAttribute('aria-valuemax') || '100');
        const step = parseFloat(slider.getAttribute('step') || '1') || 1;
        rowA.textContent = 'A: slider [' + min + '..' + max + ' step ' + step + ']';
        const prompt =
            'Kahoot slider question. Pick a number between ' + min + ' and ' + max + ' (step ' + step + '). ' +
            'Reply with ONLY the number as JSON: {"answer":0}. NOTHING ELSE.\n\n' +
            'Question: ' + q + '\n\nAnswer:';
        const res = await askAI(ctx, prompt, img ? [img] : [], obj({ answer: { type: 'number' } }));
        if (ctx.stale()) return true;
        let num = typeof res.answer === 'number' ? res.answer : parseNumber(res.raw);
        if (num === null || isNaN(num)) { setStatus('⚠ bad num', '#ff7b72'); return false; }
        num = clamp(min + Math.round((num - min) / step) * step, min, max);
        num = parseFloat(num.toFixed(6));                 // 0.1 steps: no 0.30000000000000004
        showTextHint(String(num));
        setStatus('→ ' + num, '#00ff88');
        if (!autoClick) return true;

        if (slider instanceof HTMLInputElement) {
            setNativeValue(slider, num);
        } else {                                          // ARIA slider: walk it with arrow keys
            const cur = parseFloat(slider.getAttribute('aria-valuenow') || String(min));
            const key = num > cur ? 'ArrowRight' : 'ArrowLeft';
            slider.focus();
            for (let i = Math.round(Math.abs(num - cur) / step); i > 0; i--) {
                slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
            }
        }
        await sleep(80);
        if (!ctx.stale()) await submitAnswer(ctx);
        return true;
    }

    async function handleNPS(ctx, q, img) {
        const numBtns = [...scope().querySelectorAll('button,[role="button"]')]
            .filter(b => /^(10|[0-9])$/.test(cleanText(b)))
            .sort((a, b) => parseInt(cleanText(a), 10) - parseInt(cleanText(b), 10));
        if (numBtns.length < 10) { setStatus('⚠ no nps btns', '#ff7b72'); return false; }
        rowA.textContent = 'A: NPS 0-10 (' + numBtns.length + ' buttons)';
        const prompt =
            'Kahoot NPS/scale question (pick 0-' + (numBtns.length - 1) + '). ' +
            'Reply with ONLY the number as JSON: {"answer":0}. NOTHING ELSE.\n\n' +
            'Question: ' + q + '\n\nAnswer:';
        const res = await askAI(ctx, prompt, img ? [img] : [], obj({ answer: { type: 'integer' } }));
        if (ctx.stale()) return true;
        let num = typeof res.answer === 'number' ? res.answer : parseNumber(res.raw);
        if (num === null || isNaN(num)) { setStatus('⚠ bad', '#ff7b72'); return false; }
        num = clamp(Math.round(num), 0, numBtns.length - 1);
        const target = numBtns.find(b => parseInt(cleanText(b), 10) === num);
        if (target) { showRing(target, String(num)); if (autoClick) await fireClick(target); }
        setStatus('→ ' + num, '#00ff88');
        return true;
    }

    async function handlePin(ctx, q, img) {
        if (!img) { setStatus('⚠ no pin img', '#ff7b72'); return false; }
        rowA.textContent = 'A: pin-answer (vision)';
        const prompt =
            'Kahoot "pin answer" / drop-pin question. Look at the attached image. The player taps a point. ' +
            'Reply with the correct point as JSON {"x":50,"y":50}, where x is horizontal (0-100, left=0) and y is vertical (0-100, top=0), ' +
            'both in percent of the image size. Only that, nothing else.\n\n' +
            'Question: ' + q + '\n\nAnswer:';
        const res = await askAI(ctx, prompt, [img], obj({ x: { type: 'number' }, y: { type: 'number' } }));
        if (ctx.stale()) return true;
        let pt = typeof res.x === 'number' && typeof res.y === 'number' ? { x: res.x, y: res.y } : parsePercent(res.raw);
        if (!pt || isNaN(pt.x) || isNaN(pt.y)) { setStatus('⚠ bad coord', '#ff7b72'); return false; }
        pt = { x: clamp(pt.x, 0, 100), y: clamp(pt.y, 0, 100) };
        showCrosshair(getQuestionImage, pt.x, pt.y);
        setStatus('→ ' + pt.x.toFixed(0) + '%,' + pt.y.toFixed(0) + '%', '#00ff88');
        if (!autoClick) return true;

        const pic = getQuestionImage(), board = getPinBoard() || pic;
        const box = imageBox(pic);
        const at = { clientX: box.left + box.width * pt.x / 100, clientY: box.top + box.height * pt.y / 100 };
        // The pin board treats mouse-down + mouse-up on one spot as "put the pin here".
        const down = callReactHandler(board, 'onMouseDown', at);
        const up   = callReactHandler(board, 'onMouseUp', at);
        if (!down && !up) {
            const hit = document.elementFromPoint(at.clientX, at.clientY) || board;
            const opts = Object.assign({ bubbles: true, cancelable: true, composed: true, view: window, button: 0 }, at);
            const pOpts = Object.assign({ pointerType: 'mouse', isPrimary: true, pointerId: 1 }, opts);
            hit.dispatchEvent(new PointerEvent('pointerdown', pOpts));
            hit.dispatchEvent(new MouseEvent('mousedown', opts));
            hit.dispatchEvent(new PointerEvent('pointerup', pOpts));
            hit.dispatchEvent(new MouseEvent('mouseup', opts));
            hit.dispatchEvent(new MouseEvent('click', opts));
        }
        await sleep(350);                                 // the board glides to the new spot
        if (!ctx.stale()) await submitAnswer(ctx);
        return true;
    }

    function ordinal(n) {
        const s = ['th','st','nd','rd'], v = n % 100;
        return n + (s[(v - 20) % 10] || s[v] || s[0]);
    }

    function tileSignature(el) {
        if (!el) return { text: '', imgSrc: '', dfs: '' };
        return { text: cleanText(el) || '', imgSrc: imageUrl(answerImg(el)), dfs: dfs(el) };
    }

    function sigMatchesEl(sig, el) {
        if (!el) return false;
        const cur = tileSignature(el);
        if (sig.imgSrc || cur.imgSrc) return sig.imgSrc === cur.imgSrc && sig.text === cur.text;
        return !!sig.text && sig.text === cur.text;
    }

    function findTileBySig(sig) {
        return getPuzzleTiles().find(el => sigMatchesEl(sig, el))
            || (sig.dfs ? scope().querySelector('[data-functional-selector="' + sig.dfs + '"]') : null);
    }

    // Wait until read() gives the same value for `quiet` ms. The puzzle board shuffles its tiles
    // in with an animation: read too early and both the tile list and their order are wrong.
    async function settle(ctx, read, quiet, max) {
        let last = read(), since = Date.now();
        const t0 = since;
        while (Date.now() - since < quiet && Date.now() - t0 < max) {
            await sleep(60);
            if (ctx.stale()) return false;
            const cur = read();
            if (cur !== last) { last = cur; since = Date.now(); }
        }
        return true;
    }
    const tileKey = el => { const s = tileSignature(el); return s.text + s.imgSrc; };
    const tileSet = () => getPuzzleTiles().map(tileKey).sort().join('¦');
    const tileLayout = () => getPuzzleTiles().map(el => {
        const r = el.getBoundingClientRect();
        return tileKey(el) + '@' + Math.round(r.left) + ',' + Math.round(r.top);
    }).join('¦');

    async function handlePuzzle(ctx, q, img) {
        if (!await settle(ctx, tileSet, 250, 3000)) return true;
        let tiles = getPuzzleTiles();
        if (tiles.length < 2) tiles = getAnswerEls();
        if (tiles.length < 2) { setStatus('⚠ no puzzle tiles', '#ff7b72'); return false; }

        const n = tiles.length;
        const items = tiles.map(cleanText);
        const sigs = tiles.map(tileSignature);
        const tileImgs = tiles.map(answerImg);
        const alts = tileImgs.map(im => im ? (im.getAttribute('aria-label') || im.getAttribute('alt') || '').trim() : '');

        const images = img ? [img] : [];
        const tileLines = [];
        const attachedTiles = [];
        for (let i = 0; i < n; i++) {
            if (tileImgs[i] && imageUrl(tileImgs[i])) {
                images.push(tileImgs[i]);
                attachedTiles.push(i + 1);
                tileLines.push((i + 1) + ': [tile image attached—see images below in order]' + (items[i] ? ' ' + items[i] : (alts[i] ? ' (described as: ' + alts[i] + ')' : '')));
                continue;
            }
            tileLines.push((i + 1) + ': ' + (items[i] || '[blank or unreadable tile]'));
        }

        rowA.textContent = 'A: puzzle (' + n + ')' + (attachedTiles.length ? ' · ' + attachedTiles.length + ' tile imgs' : '') + ':\n'
            + items.map((t,i) => '  ' + (i+1) + ': "' + (t || (tileImgs[i] ? '[img] ' + alts[i] : '[blank]')).slice(0,60) + '"').join('\n');

        const imgOrderNote = images.length
            ? '\n\nAttached images, in order: ' + (img ? '[question/context image]' : '') +
              (attachedTiles.length ? (img ? ', ' : '') + attachedTiles.map(i => 'tile ' + i).join(', ') : '')
            : '';

        const prompt =
            'Kahoot puzzle / reorder question. There are ' + n + ' tiles listed below in their CURRENT (scrambled) order 1..' + n + '. ' +
            'Each tile may be text, an image, or both. ' +
            'Reply with the correct order as JSON, e.g. {"order":[3,1,4,2]} for 4 items: ' +
            'tile #3 goes FIRST, #1 goes SECOND, #4 THIRD, #2 LAST. Each tile number exactly once. Nothing else.\n\n' +
            'Question: ' + q + '\n\n' +
            tileLines.join('\n') +
            imgOrderNote +
            '\n\nCorrect order:';

        const res = await askAI(ctx, prompt, images, obj({ order: { type: 'array', items: { type: 'integer', enum: [...Array(n).keys()].map(i => i + 1) } } }));
        if (ctx.stale()) return true;
        const perm = parsePermutation(res.order, n) || parsePermutation(res.raw, n);
        if (!perm) { setStatus('⚠ bad perm', '#ff7b72'); return false; }

        const entries = perm.map((origIdx, slotIdx) => ({
            sig: sigs[origIdx - 1],
            text: items[origIdx - 1] || alts[origIdx - 1] || (tileImgs[origIdx - 1] ? '[img]' : '[blank]'),
            slot: slotIdx + 1,
        }));
        showTextHint(entries.map(e => ordinal(e.slot) + ': ' + e.text.slice(0, 18)).join('  →  '), 20);
        entries.forEach(e => showRing(tiles[perm[e.slot - 1] - 1], ordinal(e.slot), () => findTileBySig(e.sig)));
        setStatus('→ ' + perm.join(' '), '#00ff88');
        if (!autoClick) return true;

        if (!await settle(ctx, tileLayout, 400, 5000)) return true;
        if (await arrangeTiles(ctx, entries)) await submitAnswer(ctx);
        else if (!ctx.stale()) console.warn('[kw] could not arrange the tiles: order left for you, badges show it');
        return true;
    }

    // Put every tile into its slot, first slot first. True when the board shows the wanted order.
    async function arrangeTiles(ctx, entries) {
        for (const e of entries) {
            for (let guard = 0; guard < entries.length; guard++) {
                if (ctx.stale()) return false;
                const tiles = getPuzzleTiles();
                const from = tiles.findIndex(el => sigMatchesEl(e.sig, el));
                if (from < 0) return false;
                if (from === e.slot - 1) break;
                if (!await moveTile(ctx, tiles[from], from, e.slot - 1)) return false;
            }
        }
        if (!await settle(ctx, tileLayout, 150, 1500)) return false;
        const tiles = getPuzzleTiles();
        return entries.every(e => sigMatchesEl(e.sig, tiles[e.slot - 1]));
    }

    // One step towards the slot. Kahoot's tiles reorder on ArrowUp / ArrowDown, and ignore
    // keys while the previous swap is still animating: wait it out, retry if a key was dropped.
    async function moveTile(ctx, tile, from, to) {
        const key = to < from ? 'ArrowUp' : 'ArrowDown';
        const ev = { key, code: key, keyCode: key === 'ArrowUp' ? 38 : 40, which: key === 'ArrowUp' ? 38 : 40 };
        const moved = async () => {
            for (let t = 0; t < 400; t += 50) {
                await sleep(50);
                if (getPuzzleTiles().indexOf(tile) !== from) return true;
            }
            return false;
        };
        for (let attempt = 0; attempt < 3; attempt++) {
            if (!await settle(ctx, tileLayout, 150, 1500)) return false;
            const props = getReactProps(tile);
            if (props && typeof props.onKeyDown === 'function') {
                try { props.onKeyDown(Object.assign(reactEvent(tile, 'keydown'), ev)); } catch(e) { console.warn('[kw] onKeyDown threw:', e); }
            } else {
                tile.focus();
                tile.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ev)));
            }
            if (await moved()) return true;
        }
        return false;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Main dispatcher
    // ─────────────────────────────────────────────────────────────────────
    // Drop the run in progress: its request is aborted and whatever comes back is ignored.
    function cancelRun() {
        gen++;
        if (inflight && inflight.abort) { try { inflight.abort(); } catch(e) {} }
        inflight = null; busy = false;
    }

    function forceNow() {
        cancelRun();
        lastKey = ''; seenKey = '';
        Object.keys(fails).forEach(k => delete fails[k]);
        tryAnswer(true);
    }

    async function tryAnswer(force) {
        const snap = snapshot();
        if (!snap || snap.key === lastKey) return;
        if (busy) cancelRun();                            // next question is up while the last request is still out
        if (snap.key !== seenKey && force !== true) {     // first sight: let the screen finish rendering
            seenKey = snap.key;
            setTimeout(tryAnswer, 120);
            return;
        }
        const { kind, q, key, img } = snap;

        lastKey = key; busy = true; clearOverlays();
        const my = ++gen;
        const ctx = { stale: () => my !== gen || (snapshot() || {}).key !== key };
        setStatus('⏳ ' + kind, '#58a6ff');
        rowQ.textContent = '⏳ Q: "' + q.slice(0, 160) + '"' + (img ? ' [📷]' : '');
        rowK.textContent = 'K: ' + kind;

        let ok = false;
        try {
            switch (kind) {
                case K.QUIZ:
                case K.TF:
                    ok = await handleChoice(ctx, q, img, false);
                    break;
                case K.MULTI:
                    ok = await handleChoice(ctx, q, img, true);
                    break;
                case K.TYPE:
                case K.WORDCLOUD:
                case K.OPENENDED:
                    ok = await handleTypeFamily(ctx, q, img, kind);
                    break;
                case K.SLIDER:
                case K.SCALE:
                    ok = await handleSlider(ctx, q, img);
                    break;
                case K.NPS:
                    ok = await handleNPS(ctx, q, img);
                    break;
                case K.PIN:
                    ok = await handlePin(ctx, q, img);
                    break;
                case K.PUZZLE:
                    ok = await handlePuzzle(ctx, q, img);
                    break;
            }
        } catch (e) {
            if (e === STALE) ok = true;                   // question went away mid-request: not a failure
            else {
                setStatus('✗ ' + String(e && e.message || e).slice(0, 22), '#ff7b72');
                rowR.textContent = 'R: ERR ' + String(e && e.message || e).slice(0, 200);
                console.error('[kw]', e);
            }
        }

        if (my !== gen) return;                           // superseded by "force now"
        busy = false;
        if (!ok && claudeKey) {                           // failed on a live question: allow a few more tries
            fails[key] = (fails[key] || 0) + 1;
            if (fails[key] <= MAX_RETRY) lastKey = '';
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Hotkeys
    // ─────────────────────────────────────────────────────────────────────
    let uiVisible = true;
    document.addEventListener('keydown', e => {
        if (!e.altKey) return;
        const code = e.code;
        if (code === 'KeyH') {
            e.preventDefault();
            uiVisible = !uiVisible;
            badge.style.opacity       = uiVisible ? '1' : '0';
            badge.style.pointerEvents = uiVisible ? 'auto' : 'none';
            if (!uiVisible) panel.style.display = 'none';
            flashStatus(uiVisible ? '👁 UI shown' : '👁 UI hidden', '#58a6ff', 2000);
        } else if (code === 'KeyA') {
            e.preventDefault();
            setAuto(!autoClick);
        } else if (code === 'KeyS') {
            e.preventDefault();
            setStealth(!stealth);
        }
    }, true);

    // ─────────────────────────────────────────────────────────────────────
    // Watchers
    // ─────────────────────────────────────────────────────────────────────
    setInterval(() => {
        ensureInDOM();
        if (!busy && overlays.length && !snapshot()) clearOverlays();   // question is over: drop its hints
        layoutOverlays();
        tryAnswer();
    }, TICK_MS);

    let moTimer;
    const scheduleAnswer = () => { clearTimeout(moTimer); moTimer = setTimeout(tryAnswer, SETTLE_MS); };
    new MutationObserver(scheduleAnswer).observe(document.documentElement, { childList: true, subtree: true });

    ensureInDOM();
    flashStatus('✓ v9 ready', '#3fb950', 2000);

})();
