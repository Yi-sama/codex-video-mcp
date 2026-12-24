import test from 'node:test';
import assert from 'node:assert/strict';
import { imageTool, listImage, selectImage, validateImageArgs } from '../lib/image.mjs';

// Synthetic account, public price table and site currency. No Studio requests.
const model = 'demo::Photo（A）';
function fixture(id = model, profile = { resolutions: ['1K', '2K'], aspect_ratios: ['1:1', '16:9'], counts: [1, 2] }) {
  const picture = { id, capabilities: ['image'], parameters: { image: profile } };
  const group = { id: 'images', ratio: 1.5, models: [picture] };
  const rate = { model_name: id, enable_groups: ['all'], quota_type: 1, model_price: 0.001001 };
  const catalog = { groups: [group] }, pricing = { success: true, data: [rate] }, site = {};
  return { source: { catalog, pricing, site }, picture, profile, group, rate, catalog, pricing, site };
}

test('schema and server validate exact, bounded parameters and keep generation fields private', () => {
  assert.equal(imageTool.name, 'studio_v2_list_image_models');
  assert.equal(imageTool.inputSchema.additionalProperties, false);
  assert.equal(imageTool.inputSchema.properties.limit.maximum, 32);
  validateImageArgs({ model, quality: '2K', size: '16:9', offset: 0, limit: 32 });
  for (const args of [null, [], { offset: -1 }, { limit: 0 }, { limit: 33 }, { limit: 0.5 }, { model: '' },
    { model: 'x'.repeat(257) }, { model: 'local:asset' }, { size: 'https://example.invalid' }, { quality: 'Bearer abc' },
    { quality: 2 }, { size: ' 1:1' }, { quality: 'x'.repeat(65) }, { group: 'images' }, { count: 2 }, { n: 1 },
    { prompt: 'sample' }, { nodeId: 'node' }, { idempotencyKey: 'key' }, { image: 'reference' }]) {
    assert.throws(() => validateImageArgs(args), /INVALID_ARGUMENTS/);
  }
  for (const args of [{}, { model, offset: 1 }, { model, limit: 1 }, { model, prompt: 'sample' }]) {
    assert.throws(() => selectImage(fixture().source, args), /INVALID_ARGUMENTS/);
  }
});

test('quote and submit bind to the same account route and never expose unrelated catalog data', () => {
  const { source, picture, catalog, group, pricing, rate, site } = fixture();
  catalog.groups.unshift({ ...group, id: 'other', ratio: 3 });
  picture.parameters.groups = { images: { image: { modes: ['edit', 't2i'], resolutions: [], aspect_ratios: ['9:16'] } } };
  picture.description = 'private model metadata';
  site.quota = 123;
  pricing.data.push({ ...rate, model_name: 'public-only' });
  const before = structuredClone(source);
  const estimate = { model, quality: '2K', size: '9:16', count: 1, unit: '张', rate: '$0.001502', total: '$0.001502' };
  assert.deepEqual(listImage(source), { offset: 0, limit: 32, total: 1, models: [{
    model, unit: '张', priceStatus: 'ok', qualities: ['1K', '2K'], sizes: ['9:16'], estimate,
  }] });
  assert.deepEqual(selectImage(source, { model }), { group: 'images', estimate,
    fields: { model, n: 1, mode: 't2i', aspect_ratio: '9:16', resolution: '2K' } });
  assert.deepEqual(source, before);
  assert.equal(listImage(source, { size: '16:9' }).total, 0);
  for (const args of [{ model: 'Photo（A）' }, { model: 'public-only' }, { model: model.toLowerCase() },
    { model, quality: '4K' }, { model, size: '16:9' }]) {
    assert.throws(() => listImage(source, args), /INVALID_IMAGE_SETTINGS/);
    assert.throws(() => selectImage(source, args), /INVALID_IMAGE_SETTINGS/);
  }
  rate.enable_groups = ['other'];
  const changed = selectImage(source, { model });
  assert.equal(changed.group, 'other');
  assert.equal(changed.estimate.total, '$0.003003');
  assert.deepEqual(changed.fields, { model, n: 1, resolution: '2K', aspect_ratio: '16:9' });
});

test('pagination follows filtering and ignores unsafe IDs, other capabilities, missing rates and unrelated accounts', () => {
  const { source, group, picture, rate, pricing } = fixture();
  for (const id of [...Array.from({ length: 36 }, (_, i) => 'photo-' + i), 'local:item', 'token secret',
    'https://example.invalid', 'demo::mj8', 'demo::Midjourney-全系列', 'other-type']) {
    group.models.push({ ...picture, id, ...(id === 'other-type' && { capabilities: ['text'] }) });
    pricing.data.push({ ...rate, model_name: id });
  }
  group.models.push({ ...picture, id: 'unpriced' });
  const page = listImage(source), more = listImage(source, { offset: 32 });
  assert.equal(page.total, 37);
  assert.equal(page.models.length, 32);
  assert.equal(more.models.length, 5);
  assert.equal(new Set([...page.models, ...more.models].map(row => row.model)).size, 37);
  assert.equal(listImage(source, { model: 'photo-1', limit: 1 }).total, 1);
  assert.equal(listImage(source, { offset: 37 }).models.length, 0);
  assert.throws(() => selectImage(fixture().source, { model: 'photo-1' }), /INVALID_IMAGE_SETTINGS/);
});

test('invalid account data, ambiguous prices and incompatible modes never revive an old quote', () => {
  for (const invalidate of [
    f => { delete f.source.site; }, f => { f.site.quota_display_type = 'unknown'; },
    f => { f.pricing.success = false; }, f => { f.pricing.data = []; }, f => { f.catalog.status = 403; },
    f => { f.catalog.groups.push(f.group); }, f => { f.group.models.push(f.picture); },
  ]) {
    const f = fixture();
    assert.equal(listImage(f.source).total, 1);
    invalidate(f);
    assert.throws(() => listImage(f.source), /IMAGE_CATALOG_UNAVAILABLE/);
    assert.throws(() => selectImage(f.source, { model }), /IMAGE_CATALOG_UNAVAILABLE/);
  }
  for (const invalidate of [
    f => { f.rate.enable_groups = ['other']; }, f => { f.pricing.data.push(f.rate); },
    f => { f.group.ratio = -1; }, f => { f.rate.quota_type = '1'; }, f => { f.picture.parameters = null; },
    f => { f.profile.counts = [2, 4]; }, f => { f.profile.modes = ['edit']; }, f => { f.profile.modes = 'text'; },
    f => { f.profile.aspect_ratios = ['local:image']; }, f => { f.profile.resolutions = []; },
    f => { f.picture.parameters.groups = { images: { image: { counts: '1' } } }; },
    ...[undefined, null, -1, '1', 1e-10, 1e20].map(value => f => { f.rate.model_price = value; }),
  ]) {
    const f = fixture();
    invalidate(f);
    assert.equal(listImage(f.source).total, 0);
    assert.throws(() => selectImage(f.source, { model }), /INVALID_IMAGE_SETTINGS/);
  }
});

test('rates update per call, support display currencies and distinguish explicitly free, dynamic and usage billing', () => {
  const { source, rate, site } = fixture();
  Object.assign(site, { quota_display_type: 'CNY', usd_exchange_rate: 7 });
  rate.model_price = 0.1;
  assert.equal(selectImage(source, { model }).estimate.total, '¥1.05');
  Object.assign(site, { quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 5, custom_currency_symbol: '点' });
  assert.equal(listImage(source).models[0].estimate.total, '点0.75');
  rate.model_price = 0;
  assert.equal(selectImage(source, { model }).estimate.total, '点0.00');
  for (const [status, fields] of [['usage', { quota_type: 0 }], ['dynamic', { billing_mode: 'tiered_expr' }]]) {
    Object.assign(rate, fields);
    const row = listImage(source, { model }).models[0];
    assert.equal(row.priceStatus, status);
    assert.equal(row.estimate.total, null);
    assert.equal(row.estimate.rate, null);
    assert.throws(() => selectImage(source, { model }), /IMAGE_PRICE_UNAVAILABLE/);
  }
});

test('GPT wire sizes honor the pixel grid, exact model adapters, auto pairing and group constraints', () => {
  const model = 'channel::gpt-image-2.6-sunburst';
  const { source, picture } = fixture(model, { resolutions: ['auto'], counts: [1] });
  const fields = (quality, size) => selectImage(source, { model, quality, size }).fields;
  assert.deepEqual(fields('2K', '16:9'), { model, n: 1, size: '2048x1152', quality: 'medium' });
  assert.equal(fields('4K', '9:16').size, '2160x3840');
  assert.equal(fields('1K', '2:3').size, '1024x1536');
  assert.equal(fields('auto', 'auto').size, 'auto');
  assert.ok(!listImage(source, { quality: '4K' }).models[0].sizes.includes('1:1'));
  for (const args of [['4K', '1:1'], ['auto', '16:9'], ['1K', 'auto'], ['8K', '16:9']]) {
    assert.throws(() => fields(...args), /INVALID_IMAGE_SETTINGS/);
  }
  picture.parameters.groups = { images: { image: { qualities: ['high'], sizes: ['1024x1024'] } } };
  assert.deepEqual(fields('1K', '1:1'), { model, n: 1, quality: 'high', size: '1024x1024' });
  assert.throws(() => fields('2K', '1:1'), /INVALID_IMAGE_SETTINGS/);
  assert.equal(listImage(fixture('gpt-image-unknown', {}).source).total, 0);
  assert.equal(listImage(fixture('gpt-image-1', {}).source, { quality: '2K' }).total, 0);
});

test('native, aspect-ratio and generic size routes use their own Studio request fields', () => {
  for (const [model, profile, params] of [
    ['seedream-5.5', { counts: [1] }, { size: '2816x1584' }],
    ['seedream-5.0-pro', {}, { n: 1, size: '16:9', resolution: '2k' }],
    ['gemini-3-pro-image-preview', {}, { n: 1, size: '16:9', resolution: '2k' }],
    ['grok-imagine-image-2.0', {}, { aspect_ratio: '16:9', resolution: '2k', quality: 'medium' }],
    ['tier', { sizes: ['2K'], aspect_ratios: ['16:9'] }, { size: '2K', aspect_ratio: '16:9' }],
    ['native', { aspect_ratios: ['16:9'], qualities: ['2K'] }, { quality: '2K', aspect_ratio: '16:9' }],
  ]) {
    const { source } = fixture(model, profile);
    const query = { model, quality: '2K', size: '16:9' };
    const { estimate, fields } = selectImage(source, query);
    assert.equal(estimate.count, 1);
    assert.deepEqual(fields, { model, ...params });
    assert.deepEqual(estimate, listImage(source, query).models[0].estimate);
  }
});

test('DALL-E pricing uses the selected wire size, quality and rounded USD base before currency conversion', () => {
  const model = 'channel::dall-e-3';
  const { source, rate } = fixture(model, { sizes: ['1024x1024', '1792x1024'], qualities: ['standard', 'hd'] });
  const quote = (quality, size) => selectImage(source, { model, quality, size }).estimate.total;
  assert.equal(quote('standard', '1024x1024'), '$0.001502');
  assert.equal(quote('hd', '1024x1024'), '$0.003004');
  assert.equal(quote('standard', '1792x1024'), '$0.003004');
  assert.equal(quote('hd', '1792x1024'), '$0.004506');
  rate.model_price = 0.04;
  assert.equal(listImage(source, { model, quality: 'hd', size: '1792x1024' }).models[0].estimate.total, '$0.18');
  assert.throws(() => quote('high', '1024x1024'), /INVALID_IMAGE_SETTINGS/);
  const small = fixture('dall-e-2', { sizes: ['256x256', '512x512'] });
  small.rate.model_price = 0.02;
  assert.equal(selectImage(small.source, { model: 'dall-e-2', size: '256x256' }).estimate.total, '$0.012');
  assert.equal(selectImage(small.source, { model: 'dall-e-2', size: '512x512' }).estimate.total, '$0.0135');
});
