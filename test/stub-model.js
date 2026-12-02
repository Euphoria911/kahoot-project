// A fake Claude for mechanics tests: answers from the quiz's own answer key (window.__kwQuiz,
// the public kahoot JSON). Pins have no public key, so it returns window.__kwTest.pin.
window.__kwStub = (body, override) => {
    const norm = s => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const content = body.messages[0].content;
    const text = content.find(b => b.type === 'text').text;
    const urls = content.filter(b => b.type === 'image').map(b => b.source.url || 'inline');
    const schema = body.output_config && body.output_config.format && body.output_config.format.schema;
    // Without a schema (plain requests to older models) the kind is read off the prompt.
    const props = schema ? schema.properties
        : /pin answer/.test(text) ? { x: 1, y: 1 }
        : /puzzle \/ reorder/.test(text) ? { order: 1 }
        : /slider question/.test(text) ? { answer: { type: 'number' } }
        : /Kahoot (type|wordcloud|openended) question/.test(text) ? { answer: { type: 'string' } }
        : /multi-select/.test(text) ? { answers: 1 } : { answer: { type: 'integer' } };
    const q = norm((/Question: ([\s\S]*?)\n\n/.exec(text) || [])[1]);
    const opts = [...text.matchAll(/^(\d+): (.*)$/gm)].map(m => ({ i: +m[1], text: m[2] }));
    const note = (/Attached images, in order: (.*)$/m.exec(text) || [])[1] || '';
    const slots = note.split(',').map(s => s.trim()).filter(Boolean);          // e.g. "[question image]", "option 4", "tile 2"
    const urlOf = label => { const k = slots.indexOf(label); return k >= 0 ? urls[k] : ''; };
    const idOf = c => (c.image && c.image.id) || '';
    const qImg = x => String(x.image || '').split('/').pop();
    let cands = window.__kwQuiz.questions.filter(x => norm(x.question) === q);
    if (cands.length > 1 && urls[0]) cands = cands.filter(x => qImg(x) && urls[0].includes(qImg(x))).concat(cands).slice(0, cands.length);   // same title twice: the one with this picture first
    const matchChoice = (x, o, word) => (x.choices || []).findIndex(c =>
        (c.answer && norm(c.answer) === norm(o.text)) || (idOf(c) && urlOf(word + ' ' + o.i).includes(idOf(c))));
    const reply = obj => ({ status: 200, json: { type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } });
    if (override !== undefined) return reply(override);

    if (props.x && props.y) return reply((window.__kwTest && window.__kwTest.pin) || { x: 30, y: 40 });
    if (props.order) {
        const x = cands.find(x => x.type === 'jumble');
        const order = x.choices.map(c => { const o = opts.find(o => matchChoice({ choices: [c] }, o, 'tile') === 0); if (!o) throw new Error('tile not found for ' + (c.answer || idOf(c))); return o.i; });
        return reply({ order });
    }
    if (props.answer && props.answer.type === 'number') return reply({ answer: cands.find(x => x.choiceRange).choiceRange.correct });
    if (props.answer && props.answer.type === 'string') return reply({ answer: cands.find(x => x.type === 'open_ended').choices.find(c => c.correct).answer });
    const x = cands.find(x => opts.length && opts.every(o => matchChoice(x, o, 'option') >= 0));
    if (!x) throw new Error('no quiz question matches "' + q + '" with options ' + JSON.stringify(opts));
    const right = opts.filter(o => x.choices[matchChoice(x, o, 'option')].correct).map(o => o.i);
    if (props.answers) return reply({ answers: right.length ? right : [0] });
    return reply({ answer: right.length ? right[0] : 0 });
};
