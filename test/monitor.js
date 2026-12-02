// Test monitor for Kahoot solo games: logs every question card and its result banner into
// window.__kwRes, steps over scoreboards, and dumps the markup of types named in window.__kwProbeFor.
(() => {
    for (const t of window.__kwTimers || []) clearInterval(t);
    const res = (window.__kwRes = window.__kwRes || []);
    const probes = (window.__kwProbe = window.__kwProbe || {});
    const active = () => document.querySelector('[data-functional-selector^="nano-game-block"][data-functional-selector$="-active"]');
    const rp = el => { const k = Object.keys(el).find(k => k.startsWith('__reactProps$')); return k ? el[k] : {}; };
    const describe = el => {
        const p = rp(el), r = el.getBoundingClientRect();
        const h = Object.keys(p).filter(k => typeof p[k] === 'function');
        return el.tagName.toLowerCase() + ' [' + [...el.attributes].filter(a => !/^(class|d|points|font-size)$/.test(a.name)).map(a => a.name + '=' + a.value.slice(0, 70)).join(' ') + '] .' +
            String(el.className.baseVal === undefined ? el.className : el.className.baseVal).split(' ')[0].replace(/-sc-.*/, '') + ' ' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) +
            (h.length ? ' H:' + h.map(n => n + '=' + String(p[n]).replace(/\s+/g, ' ').slice(0, 260)).join(' | ') : '') +
            (el.children.length === 0 && el.textContent.trim() ? ' "' + el.textContent.trim().slice(0, 40) + '"' : '');
    };
    const dump = (blk, keep) => { const out = []; const walk = (el, d) => { if (keep(el)) out.push(' '.repeat(d) + describe(el)); for (const c of el.children) if (c.tagName !== 'svg' || c.getAttribute('data-functional-selector')) walk(c, d + 1); }; walk(blk, 0); return out.slice(0, 160); };
    let cur = res[res.length - 1] || null;
    window.__kwTimers = [setInterval(() => {
        const blk = active();
        if (blk) {
            const name = blk.getAttribute('data-functional-selector');
            if (!cur || cur.name !== name) res.push(cur = { name, t0: Date.now(), title: (blk.querySelector('[data-functional-selector="block-title"]')?.innerText || '').slice(0, 70), result: null, ms: null, note: '' });
            const banner = blk.querySelector('[data-functional-selector^="nano-result-banner"]');
            if (banner && !cur.result) { cur.result = banner.getAttribute('data-functional-selector').replace('nano-result-banner-', ''); cur.ms = Date.now() - cur.t0; }
            for (const [key, sel] of Object.entries(window.__kwProbeFor || {})) {
                if (!probes[key] && blk.querySelector(sel)) { probes[key] = 'pending'; setTimeout(() => { probes[key] = dump(blk, el => Object.keys(rp(el)).some(k => /^on[A-Z]/.test(k)) || /^(input|textarea|button|form|label|li|ul|ol|img)$/i.test(el.tagName) || el.hasAttribute('data-functional-selector') || el.hasAttribute('role') || el.hasAttribute('draggable') || el.hasAttribute('tabindex') || [...el.attributes].some(a => /^aria-|^data-(?!functional)/.test(a.name))); }, 900); }
            }
        }
        const seg = document.querySelector('[data-functional-selector^="nano-segment"][data-functional-selector$="-active"]');
        if (seg && !document.querySelector('[data-functional-selector="join-button"]')) {
            const me = [...seg.querySelectorAll('[data-functional-selector^="player-scoreboard-entry"]')].find(e => /You/.test(e.innerText));
            if (me) window.__kwScore = me.innerText.replace(/\s+/g, ' ').trim();
            if (/podium|game-over|end/i.test(seg.innerHTML.slice(0, 4000)) && !window.__kwEnd) window.__kwEnd = seg.innerText.replace(/\s+/g, ' ').slice(0, 300);
        }
    }, 250), setInterval(() => {
        const seg = document.querySelector('[data-functional-selector^="nano-segment"][data-functional-selector$="-active"]');
        const done = cur && cur.result && Date.now() - cur.t0 - cur.ms > 2500 && active()?.getAttribute('data-functional-selector') === cur.name;   // ungraded cards wait for "next"
        const slide = cur && !cur.result && Date.now() - cur.t0 > 5000 && active() && !active().querySelector('[data-functional-selector="line-countdown"]');   // content slide: no timer
        if ((seg && !document.querySelector('[data-functional-selector="join-button"]')) || done || slide) document.querySelector('[data-functional-selector="nano-next-button"]')?.click();
    }, 1500)];
    return 'monitor on';
})()
