import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getIosBundleResponse } from '../server/_shared/ios-bundle';

// Ids compiled into the shipped iOS catalog (SatelliteFeedsView.swift). When the
// bundle has no source for one, the app plays a hardcoded video id that is dead.
const IOS_CHANNEL_IDS = [
  'bloomberg', 'cnbc', 'cnn', 'fox-news', 'cbs-news', 'nbc-news', 'cbc-news',
  'sky', 'euronews', 'dw', 'france24', 'bbc-news', 'trt-haber', 'tagesschau24',
  'nhk-world', 'cna-asia', 'india-today', 'tbs-news', 'abc-news-au',
  'aljazeera', 'alarabiya', 'trt-world', 'sky-arabia', 'kan-11', 'arise-news', 'ktn-news',
];
const IOS_WEBCAM_IDS = [
  'iran-tehran', 'iran-telaviv', 'iran-jerusalem', 'iran-multicam',
  'jerusalem', 'tehran', 'tel-aviv', 'mecca',
  'kyiv', 'odessa', 'paris', 'st-petersburg', 'london',
  'washington', 'new-york', 'los-angeles', 'miami',
  'taipei', 'shanghai', 'tokyo', 'seoul', 'sydney',
];

describe('iOS bundle live sources', () => {
  const { newsChannels, webcamFeeds } = JSON.parse(getIosBundleResponse().body).youtube as {
    newsChannels: { id: string; videoId?: string; hlsUrl?: string }[];
    webcamFeeds: { id: string; videoId: string }[];
  };

  it('has a playable source for every channel in the iOS catalog', () => {
    const missing = IOS_CHANNEL_IDS.filter((id) => !newsChannels.some((c) => c.id === id && (c.videoId || c.hlsUrl)));
    assert.deepEqual(missing, []);
  });

  it('has a video id for every webcam in the iOS catalog', () => {
    const missing = IOS_WEBCAM_IDS.filter((id) => !webcamFeeds.some((f) => f.id === id && f.videoId));
    assert.deepEqual(missing, []);
  });

  it('sends HLS only where no matching YouTube live exists, so the button reads "Open in YouTube"', () => {
    const hls = IOS_CHANNEL_IDS.filter((id) => newsChannels.find((c) => c.id === id)?.hlsUrl);
    assert.deepEqual(hls.sort(), ['bbc-news', 'cbs-news', 'euronews', 'fox-news', 'kan-11', 'tagesschau24']);
  });

  it('never shows a raw stream host on the iOS open button', () => {
    for (const id of IOS_CHANNEL_IDS) {
      const hlsUrl = newsChannels.find((c) => c.id === id)?.hlsUrl;
      if (hlsUrl) assert.equal(hlsUrl, `https://www.worldmonitorapp.com/live/${id}.m3u8`);
    }
  });

  it('serves each id once', () => {
    for (const list of [newsChannels, webcamFeeds]) {
      assert.equal(new Set(list.map((x) => x.id)).size, list.length);
    }
  });
});
