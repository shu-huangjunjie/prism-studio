import { expect, test } from 'vitest';
import { groupModelQuotas, splitAntigravityQuotaWindows } from './quotaGroups';

const model = (label: string, used: number, resets_at?: string) => ({ kind: label.toLowerCase(), label, used_percent: used, resets_at });

test('models are grouped by family, and the scarcest model decides the line', () => {
  const groups = groupModelQuotas([
    model('Gemini 3.5 Flash (High)', 0, '2026-10-25T18:00:00Z'),
    model('Claude Sonnet 5.5 (Low)', 0, '2026-10-25T18:00:00Z'),
    model('Gemini 3.1 Flash Image', 10),
    model('Claude Opus 5.5 (High)', 60, '2026-10-25T16:00:00Z'),
    model('GPT-OSS 120B (Medium)', 0),
    model('Gemini 2.5 Pro', 25),
    model('Gemini 3 Flash', 0),
    model('Some New Model', 50),
  ]);
  expect(groups.map((g) => [g.name, g.remaining, g.models.length])).toEqual([
    ['Claude', 40, 2],
    ['Gemini Pro', 75, 1],
    ['Gemini Flash', 100, 2],
    ['Gemini Image', 90, 1],
    ['GPT-OSS', 100, 1],
    ['Some New Model', 50, 1],
  ]);
  expect(groups[0].resetsAt).toBe('2026-10-25T16:00:00Z');
  expect(groups[0].models.map((m) => m.name)).toEqual(['Opus 5.5 (High)', 'Sonnet 5.5 (Low)']);
  expect(groups[2].models.map((m) => m.name).sort()).toEqual(['3 Flash', '3.5 Flash (High)']);
  expect(groups[4].models[0].name).toBe('GPT-OSS 120B (Medium)');
});

test('Gemini 4 element variants are grouped together and summary buckets are separated', () => {
  const windows = [
    { kind: 'summary:gemini-5h', label: 'Gemini', used_percent: 2.2, window_minutes: 300, resets_at: '2026-11-29T06:41:00Z' },
    { kind: 'summary:gemini-weekly', label: 'Gemini', used_percent: 16.4, window_minutes: 10080, resets_at: '2026-12-03T07:07:43Z' },
    model('Gemini 4 Argon (High)', 2),
    model('Gemini 4 Carbon (Medium)', 2),
    model('Gemini 4 Hydrogen (XHigh)', 2),
    model('Gemini 4 Neon (Low)', 5),
    model('Gemini 3.8 Flash (High)', 2),
  ];
  const { summary, models } = splitAntigravityQuotaWindows(windows);
  expect(summary).toHaveLength(2);
  expect(models).toHaveLength(5);

  const groups = groupModelQuotas(windows);
  expect(groups.map((g) => [g.name, g.remaining, g.models.length])).toEqual([
    ['Gemini 4', 95, 4],
    ['Gemini Flash', 98, 1],
  ]);
  expect(groups[0].models.map((m) => m.name)).toEqual([
    'Argon (High)',
    'Carbon (Medium)',
    'Hydrogen (XHigh)',
    'Neon (Low)',
  ]);
});
