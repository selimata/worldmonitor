// EMSC is additive in this fork: only events no other agency lists are added,
// and the USGS/NRCan part of the payload must stay exactly as it was.
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  EMSC_ONLY_HOLD_MS,
  addEmscOnlyEarthquakes,
} from '../scripts/seismology/nrcan-atom.mjs';
import { parseEmscGeojson } from '../scripts/seismology/emsc-geojson.mjs';

const NOW = Date.parse('2026-12-21T19:00:00Z');
const CATALOG_URL = 'https://www.seismicportal.eu/fdsnws/event/1/query?format=json&limit=2000&minmag=4.5';

function usgsEq(overrides = {}) {
  return {
    id: 'us7000test',
    place: '28 km W of Liuli, Tanzania',
    magnitude: 4.9,
    depthKm: 10,
    location: { latitude: -11.1023, longitude: 34.3729 },
    occurredAt: Date.parse('2026-12-21T12:00:00Z'),
    sourceUrl: 'https://earthquake.usgs.gov/earthquakes/eventpage/us7000test',
    source: 'usgs',
    ...overrides,
  };
}

function emscEq(overrides = {}) {
  return {
    id: 'emsc:20261221_0000138',
    source: 'emsc',
    sourceUrl: 'https://www.seismicportal.eu/eventdetails.html?unid=20261221_0000138',
    location: { latitude: -20.1, longitude: -174.2 },
    depthKm: 10,
    magnitude: 4.8,
    place: 'Tonga',
    occurredAt: Date.parse('2026-12-21T08:00:00Z'),
    ...overrides,
  };
}

function emscFeature(overrides = {}) {
  return {
    type: 'Feature',
    id: '20261221_0000138',
    geometry: { type: 'Point', coordinates: [-174.2, -20.1, -10] },
    properties: {
      source_catalog: 'EMSC-RTS',
      unid: '20261221_0000138',
      time: '2026-12-21T08:00:00.0Z',
      lastupdate: '2026-12-21T08:20:00.0Z',
      lat: -20.1,
      lon: -174.2,
      depth: 10,
      mag: 4.8,
      evtype: 'ke',
      flynn_region: 'TONGA',
      ...overrides,
    },
  };
}

describe('addEmscOnlyEarthquakes', () => {
  it('returns the very same list when EMSC has nothing to add', () => {
    const merged = [usgsEq()];
    assert.equal(addEmscOnlyEarthquakes(merged, [], NOW), merged);
    assert.equal(addEmscOnlyEarthquakes(merged, undefined, NOW), merged);
    // Same quake as USGS, reported 4 s later, 40 km away, 0.3 lower.
    const same = emscEq({
      location: { latitude: -11.4, longitude: 34.2 },
      magnitude: 4.6,
      occurredAt: usgsEq().occurredAt + 4_000,
    });
    assert.equal(addEmscOnlyEarthquakes(merged, [same], NOW), merged);
  });

  it('appends an unlisted EMSC event after the existing ones, untouched', () => {
    const merged = [usgsEq(), usgsEq({ id: 'us7000other', occurredAt: Date.parse('2026-12-20T03:00:00Z') })];
    const out = addEmscOnlyEarthquakes(merged, [emscEq()], NOW);
    assert.deepEqual(out.slice(0, 2), merged);
    assert.deepEqual(out.slice(2), [emscEq()]);
  });

  it('treats an event within 60 s and 300 km as listed, whatever its magnitude', () => {
    const merged = [usgsEq({ magnitude: 6.4 })];
    const aftershock = emscEq({
      location: { latitude: -12.9, longitude: 34.3729 }, // about 200 km south
      magnitude: 4.6,
      occurredAt: usgsEq().occurredAt + 55_000,
    });
    assert.equal(addEmscOnlyEarthquakes(merged, [aftershock], NOW), merged);
    const later = { ...aftershock, occurredAt: usgsEq().occurredAt + 61_000 };
    assert.equal(addEmscOnlyEarthquakes(merged, [later], NOW).length, 2);
    const farther = { ...aftershock, location: { latitude: -14.0, longitude: 34.3729 } }; // about 320 km
    assert.equal(addEmscOnlyEarthquakes(merged, [farther], NOW).length, 2);
  });

  it('holds an EMSC-only event until USGS has had an hour to list it', () => {
    const merged = [usgsEq()];
    const fresh = emscEq({ occurredAt: NOW - EMSC_ONLY_HOLD_MS + 1_000 });
    assert.equal(addEmscOnlyEarthquakes(merged, [fresh], NOW), merged);
    const held = emscEq({ occurredAt: NOW - EMSC_ONLY_HOLD_MS });
    assert.equal(addEmscOnlyEarthquakes(merged, [held], NOW).length, 2);
  });

  it('drops EMSC events below M4.5, older than the week, repeated, or not from EMSC', () => {
    const merged = [usgsEq()];
    const out = addEmscOnlyEarthquakes(merged, [
      emscEq({ id: 'emsc:small', magnitude: 4.4 }),
      emscEq({ id: 'emsc:old', occurredAt: NOW - 8 * 24 * 60 * 60 * 1000 }),
      emscEq({ id: 'emsc:other-agency', source: 'usgs' }),
      emscEq(),
      emscEq(),
    ], NOW);
    assert.deepEqual(out.map((eq) => eq.id), ['us7000test', 'emsc:20261221_0000138']);
  });
});

describe('parseEmscGeojson', () => {
  it('maps an EMSC feature to the published earthquake shape', () => {
    const parsed = parseEmscGeojson(
      { type: 'FeatureCollection', features: [emscFeature()] },
      { catalogUrl: CATALOG_URL, nowMs: NOW },
    );
    assert.deepEqual(parsed.earthquakes, [emscEq()]);
  });

  it('keeps only the latest revision of an event and skips non-earthquakes', () => {
    const parsed = parseEmscGeojson({
      type: 'FeatureCollection',
      features: [
        emscFeature({ mag: 4.6, lastupdate: '2026-12-21T08:05:00.0Z' }),
        emscFeature(),
        { ...emscFeature({ unid: '20261221_0000200', evtype: 'km' }), id: '20261221_0000200' },
      ],
    }, { catalogUrl: CATALOG_URL, nowMs: NOW });
    assert.deepEqual(parsed.earthquakes.map((eq) => [eq.id, eq.magnitude]), [['emsc:20261221_0000138', 4.8]]);
  });

  it('rejects a page that fills the requested limit', () => {
    assert.throws(() => parseEmscGeojson(
      { type: 'FeatureCollection', features: [emscFeature()] },
      { catalogUrl: `${CATALOG_URL.replace('limit=2000', 'limit=1')}`, nowMs: NOW },
    ), /Incomplete EMSC earthquake collection/);
  });
});
