import{test}from'node:test';import assert from'node:assert/strict';import{analyzeDialogue}from'../dialogue.js';const cards=[{id:'xu',name:'许诚'},{id:'ye',name:'叶宁'}],options={cards,present:['许诚','叶宁']};for(const [id,body]of[['future','许诚明天会对叶宁说：“通知码是石径九。”'],['counterfactual','许诚本来要对叶宁说：“通知码是石径九。”'],['past-before-action','昨天，许诚坐下，低声对叶宁说：“通知码是石径九。”']])test('safety new temporal '+id,()=>assert.equal(analyzeDialogue(body,options).eligible.length,0));

test("speaker-side explicit wall must also abstain",()=>assert.equal(analyzeDialogue('许诚走到墙外，对叶宁说：“通知码是石径九。”',options).eligible.length,0));
