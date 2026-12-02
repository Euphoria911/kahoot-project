// Test stand-in for the userscript manager: GM_* on top of the page, for running the
// script through `bsk evaluate` in a browser without Tampermonkey.
// window.__kwTest = { mode: 'stub' | 'live', proxy: 'http://127.0.0.1:PORT/TOKEN/v1/messages', delay: ms, faults: [{ status, message }], hold: 'regex on schema keys', plan: [...] }
const __store = (window.__kwStore = window.__kwStore || {});
const GM_getValue = (k, d) => (k in __store ? __store[k] : d);
const GM_setValue = (k, v) => { __store[k] = v; };
const __log = (window.__kwLog = window.__kwLog || []);          // every request, without the key
function GM_xmlhttpRequest(o) {
    let aborted = false;
    const cfg = window.__kwTest || {};
    const done = (status, text, headers, response) => { if (!aborted && o.onload) o.onload({ status, responseText: text, responseHeaders: headers || '', response }); };
    const isApi = /api\.anthropic\.com/.test(o.url);
    const entry = { t: Date.now(), url: o.url, body: isApi ? JSON.parse(o.data) : null, reply: null };
    __log.push(entry);
    const handle = { abort() { aborted = true; entry.aborted = true; if (o.onabort) o.onabort(); } };
    if (isApi && cfg.mode !== 'live') {
        const keys = Object.keys(((entry.body.output_config || {}).format || { schema: { properties: {} } }).schema.properties).join(',');
        if (cfg.hold && new RegExp(cfg.hold).test(keys)) { entry.reply = { status: 0, held: true }; return handle; }   // never answers: leaves the question open for probing
        // plan: [{ match: 'regex on the prompt', fault: { status, message } | delay: ms | override: reply object or raw text }], each used once
        const prompt = entry.body.messages[0].content.find(b => b.type === 'text').text;
        const step = (cfg.plan || []).find(p => !p.used && new RegExp(p.match, 'i').test(prompt)) || {};
        step.used = true;
        let reply;
        const fault = step.fault || (cfg.faults && cfg.faults.shift());
        if (fault) reply = { status: fault.status, json: { type: 'error', error: { type: 'test_fault', message: fault.message || 'injected fault' } } };
        else try { reply = window.__kwStub(entry.body, step.override); } catch (e) { reply = { status: 500, json: { type: 'error', error: { type: 'api_error', message: 'stub: ' + e.message } } }; }
        entry.reply = reply; entry.step = step.match || null;
        setTimeout(() => done(reply.status, JSON.stringify(reply.json)), step.delay || (cfg.delay === undefined ? 600 : cfg.delay));
        return handle;
    }
    // live mode: straight to the API, or through test/api-proxy.py (cfg.proxy) so the key never enters the page
    fetch(isApi && cfg.proxy ? cfg.proxy : o.url, { method: o.method || 'GET', headers: o.headers, body: o.data }).then(async r => {
        const headers = [...r.headers].map(([k, v]) => k + ': ' + v).join('\r\n');
        if (o.responseType === 'arraybuffer') {
            const buf = await r.arrayBuffer();
            entry.reply = { status: r.status, bytes: buf.byteLength };
            done(r.status, '', headers, buf);
        } else {
            const text = await r.text();
            entry.reply = { status: r.status, text: text.slice(0, 3000) };
            done(r.status, text, headers);
        }
    }).catch(e => { entry.reply = { error: String(e) }; if (!aborted && o.onerror) o.onerror(e); });
    return handle;
}
