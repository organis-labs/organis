import test from 'node:test';
import assert from 'node:assert/strict';
import {benchmark,syntheticTokens} from '../tools/recall-benchmark.mjs';

test('synthetic token units include JSON punctuation and preserve mixed-language runs',()=>{
  assert.equal(syntheticTokens(''),0);
  assert.equal(syntheticTokens('["GPU2", "관측 12"]'),10);
  assert.equal(syntheticTokens('x + y 🔍'),4);
});

test('incident recall quality, budget and latency accounting stay reproducible',async()=>{
  const report=await benchmark();
  assert.equal(report.events,12);
  assert.equal(report.cases.length,9);
  assert.equal(report.answerable,8);
  assert.equal(report.positives,10);
  assert.equal(report.negatives,98);
  const retrieved=report.cases.flatMap(({expected,found})=>found.map(id=>expected.includes(id)));
  assert.equal(report.truePositives,retrieved.filter(Boolean).length);
  assert.equal(report.falsePositives,retrieved.filter(hit=>!hit).length);
  assert.equal(report.hits,report.cases.filter(({expected,found})=>found.some(id=>expected.includes(id))).length);
  assert.equal(report.hitRate,report.hits/8);
  assert.equal(report.recall,report.truePositives/10);
  assert.equal(report.falsePositiveRate,report.falsePositives/98);
  // Bound regressions while allowing future cross-language matches and disambiguation.
  assert.ok(report.hitRate>=7/8);
  assert.ok(report.recall>=0.9);
  assert.ok(report.falsePositives<=1);
  assert.deepEqual(report.cases.find(row=>!row.expected.length).found,[]);
  assert.ok(report.returnedTokens>0 && report.returnedTokens<=report.budget*report.cases.length);
  assert.equal(report.savedTokens,report.baselineTokens-report.returnedTokens);
  assert.equal(report.savedFraction,report.savedTokens/report.baselineTokens);
  assert.ok(report.savedFraction>0.8);
  const {samples,p50,p95}=report.latencyMs;
  assert.equal(samples,180);
  assert.ok(Number.isFinite(p95) && p95>=p50 && p50>=0);
});

test('guided retrieval measures strict matching separately from the unassisted baseline',async()=>{
  const guided=await benchmark({guided:true});
  assert.equal(guided.guided,true);
  assert.equal(guided.hits,8);
  assert.ok(guided.truePositives>=9);
  assert.equal(guided.falsePositives,0);
  assert.deepEqual(guided.cases.find(c=>c.query==='인쇄 대기열').found,['l']);
  assert.deepEqual(guided.cases.find(c=>c.query==='worker queue').found,['a','d']);
});

test('optional cross-tier task context retains labelled evidence within the original budget',async()=>{
  await assert.rejects(benchmark({followTask:true}),/guided/);
  const strict=await benchmark({guided:true});
  const context=await benchmark({guided:true,followTask:true});
  assert.equal(context.budget,strict.budget);
  assert.equal(context.baselineTokens,strict.baselineTokens);
  assert.equal(context.truePositives,context.positives);
  assert.equal(context.falsePositives,0);
  assert.equal(context.savedFraction>0.8,true);
  assert.deepEqual(context.cases.find(c=>c.query==='GPU energy').found,['g','k']);
});
