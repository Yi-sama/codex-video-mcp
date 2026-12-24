import assert from 'node:assert/strict';
import test from 'node:test';
import { listVideo, readVideo, resolveVideo, validateVideoArgs, validateVideoInputs, videoTool } from '../lib/video.mjs';

const model = 'A::Demo Video（A）';
const upload = { protocol: 'gway', images: 2, videos: 1, audios: 1, max_files: 3, max_file_bytes: 1024 };
function fixture() {
  const profile = { resolutions: ['1080p', '720p', '4K'], durations: [10, 5, 6, 15],
    aspect_ratios: ['9:16', '16:9'], modes: ['text', 'frames', 'reference'] };
  const clip = { id: model, capabilities: ['video'], parameters: { video: profile,
    groups: { video: { video: { durations: [5, 10, 6], resolutions: [] } } } } };
  const group = { id: 'video', ratio: 1.5, models: [clip] };
  const card = { currency: 'USD', unit: 'second', duration_seconds: [10, 5, 15], prices: [
    { resolution: '720p', price_per_second: 0.001001 },
    { resolution: '1080p', price_per_second: 0.2 },
  ] };
  const rate = { model_name: model, enable_groups: ['all'], video_pricing: card };
  const catalog = { groups: [{ ...group, id: 'other', ratio: 3 }, group] };
  const pricing = { success: true, data: [rate] }, site = { quota_display_type: 'USD' };
  return { source: { catalog, pricing, site }, clip, profile, group, pricing, card, rate, site };
}

test('tool schema and server checks agree on exact, bounded, read-only parameters', () => {
  assert.equal(videoTool.name, 'studio_v2_list_video_models');
  assert.equal(videoTool.inputSchema.additionalProperties, false);
  assert.equal(videoTool.inputSchema.properties.limit.maximum, 32);
  validateVideoArgs({ model, seconds: 5, quality: '720p', size: '16:9', videoMode: '全能参考', referenceVideo: true });
  for (const args of [null, [], { offset: -1 }, { offset: 0.5 }, { limit: 33 }, { limit: 0 }, { referenceVideo: 1 },
    { seconds: '5' }, { seconds: 5.1 }, { seconds: 0 }, { seconds: 3601 }, { videoMode: '视频编辑' },
    { group: 'video' }, { generate: true }, { model: '' }, { model: 'A'.repeat(257) }, { size: 'local:asset' }]) {
    assert.throws(() => validateVideoArgs(args), /INVALID_ARGUMENTS/);
  }
  assert.throws(() => validateVideoArgs({ referenceVideo: true, videoMode: '首帧' }), /INVALID_VIDEO_SETTINGS/);
});

test('model, options and quote come from the same enabled group, rounding only the final quantity', () => {
  const { source, group, pricing, rate, clip, site } = fixture();
  Object.assign(clip, { display_name: 'https://example.invalid', vendor: 'private-vendor' });
  Object.assign(site, { private: 'private-site', quota: 123456 });
  pricing.data.push({ ...rate, model_name: 'not-in-profile' });
  group.models.push({ ...clip, id: 'unpriced' }, { ...clip, id: 'text-only', capabilities: ['text'] });
  const before = structuredClone(source);
  const result = listVideo(source, { quality: '720p', seconds: 10 });
  assert.deepEqual(result, { offset: 0, limit: 32, total: 1, models: [{
    model, unit: '秒', durations: [5, 10], omitDuration: false, sizes: ['9:16', '16:9'],
    modes: ['文生视频', '全能参考', '首帧', '首尾帧'], referenceVideo: false, qualities: ['720p', '1080p'],
    rates: [
      { quality: '720p', rate: '$0.001502', referenceVideoRate: null, extraPerInputSecond: null },
      { quality: '1080p', rate: '$0.30', referenceVideoRate: null, extraPerInputSecond: null },
    ],
    estimate: { model, quality: '720p', seconds: 10, videoMode: '文生视频', size: '16:9',
      referenceVideo: false, rate: '$0.001502', total: '$0.015015' },
  }] });
  assert.deepEqual(source, before);
  assert.equal(listVideo(source).models[0].estimate.total, '$1.50');
  assert.equal(listVideo(source, { size: '1:1' }).total, 0);
  assert.throws(() => listVideo(source, { model: 'Demo Video（A）' }), /INVALID_VIDEO_SETTINGS/);
  assert.throws(() => listVideo(source, { model, seconds: 15 }), /INVALID_VIDEO_SETTINGS/);
});

test('pagination follows filtering, preserves exact IDs and never returns unsafe selections', () => {
  const { source, clip, group, pricing, rate } = fixture();
  for (const id of [...Array.from({ length: 36 }, (_, i) => 'clip-' + i), 'local:clip', 'https://example.invalid']) {
    group.models.push({ ...clip, id });
    pricing.data.push({ ...rate, model_name: id });
  }
  const first = listVideo(source), second = listVideo(source, { offset: 32 });
  assert.equal(first.total, 37);
  assert.equal(first.models.length, 32);
  assert.equal(second.models.length, 5);
  assert.equal(new Set([...first.models, ...second.models].map(m => m.model)).size, 37);
  assert.deepEqual(listVideo(source, { model: 'clip-1', limit: 1 }).models.map(m => m.model), ['clip-1']);
  assert.equal(listVideo(source, { offset: 37 }).models.length, 0);
});

test('edits preserve compatible settings, repair defaults on model change and reject unsupported explicit choices', () => {
  const { source } = fixture();
  const original = { model: 'previous', quality: '720p', seconds: '10', size: '9:16', videoMode: '首帧' };
  const selected = resolveVideo(source, original, { model });
  assert.deepEqual(selected, { ...original, model });
  assert.deepEqual(resolveVideo(source, selected, { seconds: 5 }), { ...selected, seconds: '5' });
  assert.deepEqual(readVideo(selected), { ...selected, seconds: 10 });
  assert.deepEqual(resolveVideo(source, { quality: '4K', seconds: '8', size: '1:1', videoMode: 'old' }, { model }),
    { model, quality: '1080p', size: '16:9', videoMode: '文生视频', seconds: '5' });
  for (const edit of [{ model: 'other' }, { seconds: 6 }, { seconds: 15 }, { quality: '4K' }, { size: '1:1' }]) {
    assert.throws(() => resolveVideo(source, selected, edit), /INVALID_VIDEO_SETTINGS/);
  }
  assert.throws(() => resolveVideo(source, {}, { seconds: 5 }), /INVALID_VIDEO_SETTINGS/);
  assert.throws(() => resolveVideo(source, { ...selected, quality: 'stale' }, { seconds: 5 }), /INVALID_VIDEO_SETTINGS/);
  assert.throws(() => resolveVideo(source, selected, { seconds: '10' }), /INVALID_ARGUMENTS/);
});

test('optional duration and aspect ratio require complete per-request capabilities', () => {
  const { source, card, clip, profile, site } = fixture();
  clip.video_reference = { ...upload, protocol: 'reference_limits' };
  delete clip.parameters.groups;
  Object.assign(profile, { durations: [], aspect_ratios: [], modes: [] });
  Object.assign(card, { currency: 'CNY', unit: 'request', duration_seconds: [],
    prices: [{ resolution: '720p', price_per_request: 0.7 }] });
  Object.assign(site, { quota_display_type: 'CNY', usd_exchange_rate: 7 });
  const row = listVideo(source).models[0];
  assert.deepEqual(row.modes, ['文生视频', '全能参考']);
  assert.equal(row.unit, '次');
  assert.equal(row.omitDuration, true);
  assert.equal(row.estimate.total, '¥1.05');
  assert.equal(row.estimate.size, '默认比例');
  const saved = resolveVideo(source, {}, { model });
  assert.equal(saved.seconds, '');
  assert.equal(Object.hasOwn(readVideo(saved), 'seconds'), false);
  assert.throws(() => resolveVideo(source, {}, { model, seconds: 1 }), /INVALID_VIDEO_SETTINGS/);
  Object.assign(site, { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 5, custom_currency_symbol: '点' });
  assert.equal(listVideo(source, { model }).models[0].estimate.total, '点0.75');
  card.require_duration = true;
  assert.equal(listVideo(source).total, 0);
});

test('reference bands, input surcharges and upload limits are independent from output seconds', () => {
  const { source, clip, card } = fixture();
  clip.video_reference = upload;
  card.prices[0].price_per_second_with_reference_video = 0.1;
  const query = { model, referenceVideo: true, seconds: 10 };
  const row = listVideo(source, query).models[0];
  assert.deepEqual(row.modes, ['文生视频', '全能参考', '首尾帧']);
  assert.deepEqual(row.qualities, ['720p']);
  assert.equal(row.estimate.quality, '720p');
  assert.equal(row.estimate.total, '$1.50');
  assert.throws(() => listVideo(source, { ...query, quality: '1080p' }), /INVALID_VIDEO_SETTINGS/);
  const saved = resolveVideo(source, {}, { model }, { referenceVideo: true });
  assert.equal(saved.videoMode, '全能参考');
  validateVideoInputs(source, saved, ['text', 'image', 'video']);
  assert.throws(() => validateVideoInputs(source, saved, ['video', 'video']), /INVALID_REFERENCE/);
  assert.throws(() => resolveVideo(source, saved, { videoMode: '首帧' }), /INVALID_VIDEO_SETTINGS/);
  assert.equal(resolveVideo(source, saved, { videoMode: '文生视频' }, { referenceVideo: true }).videoMode, '文生视频');
  card.prices[0].reference_price_per_second = 0.05;
  const partial = listVideo(source, query).models[0].estimate;
  assert.equal(partial.total, null);
  assert.equal(partial.subtotal, '$0.015015');
  assert.equal(partial.extraPerInputSecond, '$0.075');
  assert.throws(() => resolveVideo(source, {}, { model }, { referenceVideo: true }), /INVALID_VIDEO_SETTINGS/);
  assert.throws(() => validateVideoInputs(source, saved, ['video']), /INVALID_VIDEO_SETTINGS/);
});

test('nullable optional controls are absent, while incompatible controls and ambiguous price tiers are excluded', () => {
  const { source, card, profile } = fixture();
  Object.assign(profile, { modes: null, fps: null, qualities: null, watermarks: null, generate_audio: null });
  card.duration_seconds = null;
  card.prices.push({ ...card.prices[0] });
  const row = listVideo(source).models[0];
  assert.deepEqual(row.qualities, ['1080p']);
  assert.deepEqual(row.modes, ['文生视频']);
  assert.deepEqual(row.durations, [5, 6, 10]);
  profile.fps = [24, 30];
  assert.equal(listVideo(source).total, 0);
});

test('missing, ambiguous and invalid sources never revive an old price or invent a free price', () => {
  for (const invalidate of [
    f => { delete f.source.site; }, f => { f.site.quota_display_type = 'other'; },
    f => { f.pricing.success = false; }, f => { f.pricing.status = 401; }, f => { f.pricing.data = []; },
    f => { f.source.catalog.groups.push(f.group); }, f => { f.group.models.push(f.clip); },
  ]) {
    const f = fixture();
    assert.equal(listVideo(f.source).total, 1);
    invalidate(f);
    assert.throws(() => listVideo(f.source), /VIDEO_CATALOG_UNAVAILABLE/);
    assert.throws(() => resolveVideo(f.source, {}, { model }), /VIDEO_CATALOG_UNAVAILABLE/);
  }
  for (const invalidate of [
    f => { f.rate.enable_groups = ['none']; }, f => { f.pricing.data.push(f.rate); },
    f => { f.rate.billing_mode = 'tiered_expr'; }, f => { f.card.currency = 'EUR'; },
    f => { f.card.prices.push(...f.card.prices); }, f => { f.profile.resolutions = []; },
    f => { f.profile.aspect_ratios = []; }, f => { f.clip.video_reference = { protocol: 'unknown' }; },
    f => { f.card.duration_seconds = [1]; },
    ...[null, -1, '1', 1e-10, 1e20].map(value => f => { for (const p of f.card.prices) p.price_per_second = value; }),
  ]) {
    const f = fixture();
    invalidate(f);
    assert.equal(listVideo(f.source).total, 0);
    assert.throws(() => resolveVideo(f.source, {}, { model }), /INVALID_VIDEO_SETTINGS/);
  }
  const { source, card } = fixture();
  card.prices[1].price_per_second = 0;
  assert.equal(listVideo(source).models[0].estimate.total, '$0.00');
});

test('read-back only exposes bounded settings and drops sensitive, malformed and unrelated fields', () => {
  assert.deepEqual(readVideo({ model: 'local:bad', quality: 'token=bad', size: 'https://example.invalid',
    seconds: '05', videoMode: 'obsolete', private: 'hidden' }), {});
  for (const value of ['Bearer abc', 'data:abc', 'file://bad', 'a\nb', 'a\u202eb', 'sk-0123456789AB',
    'www.example.invalid', 'canvas-v2-x-' + 'a'.repeat(64)]) {
    assert.deepEqual(readVideo({ model: value, size: value, quality: value }), {});
  }
});
