#!/usr/bin/env python3
"""Bundle the GM shim + stub model + userscript into one expression for `bsk evaluate`.
usage: build.py <quiz.json> [stub|live] > bundle.js"""
import json, sys, pathlib
here = pathlib.Path(__file__).resolve().parent
quiz = json.load(open(sys.argv[1]))
mode = sys.argv[2] if len(sys.argv) > 2 else 'stub'
slim = {'questions': [{k: q.get(k) for k in ('type', 'question', 'image', 'choices', 'choiceRange')} for q in quiz['questions']]}
script = next(here.parent.glob('*.user.js')).read_text()
print('(() => {')
print('window.__kwQuiz = ' + json.dumps(slim) + ';')
print('window.__kwTest = Object.assign({ mode: %s, delay: 600, faults: [] }, window.__kwTest || {});' % json.dumps(mode))
print('window.__kwStore = Object.assign({ claude_key: "stub-key", kw_autoclick: true }, window.__kwStore || {});')
print((here / 'stub-model.js').read_text())
print((here / 'gm-shim.js').read_text())
print(script)
print('return "kahoot-winner injected (" + window.__kwTest.mode + ")";')
print('})()')
