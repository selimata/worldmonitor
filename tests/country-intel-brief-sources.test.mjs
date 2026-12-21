import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeBriefHeadings, parseCountryBriefSources } from '../server/worldmonitor/intelligence/v1/get-country-intel-brief.ts';

describe('country intel brief source parsing', () => {
  it('parses bounded structured source lines from the context snapshot', () => {
    const sources = parseCountryBriefSources([
      'Country: United States (US)',
      'Brief source articles:',
      'Source [1]: {"title":"US headline | with delimiter","source":"Example | Wire","url":"https://example.com/us","publishedAt":"2026-06-07T00:00:00.000Z"}',
      'Source [2]: {"title":"Unsafe headline","source":"Bad Feed","url":"javascript:alert(1)"}',
      'Source [3]: {"title":"Duplicate headline","source":"Example Wire","url":"https://example.com/us"}',
      'Source [4]: Second headline | Agency | http://example.com/second',
    ].join('\n'));

    assert.deepEqual(sources, [
      {
        title: 'US headline | with delimiter',
        source: 'Example | Wire',
        url: 'https://example.com/us',
        publishedAt: '2026-06-07T00:00:00.000Z',
      },
      {
        title: 'Second headline',
        source: 'Agency',
        url: 'http://example.com/second',
        publishedAt: '',
      },
    ]);
  });
});

describe('country intel brief heading normalization', () => {
  it('unwraps markdown around whole-line headings and leaves the rest alone', () => {
    const input = [
      '**SITUATION NOW**',
      'Text with **bold** inside [1].',
      '## WHAT THIS MEANS FOR HU',
      '• **Ceyhan Port**: flows cut — 12%',
      '**KEY RISKS:**',
      'OUTLOOK',
      'NEXT 24H: one sentence',
      '**WATCH ITEMS**  ',
    ].join('\n');
    assert.equal(normalizeBriefHeadings(input), [
      'SITUATION NOW',
      'Text with **bold** inside [1].',
      'WHAT THIS MEANS FOR HU',
      '• **Ceyhan Port**: flows cut — 12%',
      'KEY RISKS',
      'OUTLOOK',
      'NEXT 24H: one sentence',
      'WATCH ITEMS',
    ].join('\n'));
  });
});
