import { validateProjectArgs } from './studio-projects.mjs';
import { displayOf, modelId, moneyFor, option } from './video-policy.mjs';

export const imageProperties = {
  model: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact model ID from studio_v2_list_image_models.' },
  quality: { type: 'string', minLength: 1, maxLength: 64, description: 'Image resolution tier or quality from qualities.' },
  size: { type: 'string', minLength: 1, maxLength: 64, description: 'Aspect ratio or output size from sizes.' },
};
export const imageTool = {
  name: 'studio_v2_list_image_models',
  description: 'List text-to-image models and current account estimates for one image. Filter by exact model ID and settings. ' +
    'Sizes apply to the selected quality. Query a different quality to check its sizes. Only priceStatus ok has a known total. ' +
    'Dynamic or usage billing cannot be estimated or submitted. No generation or charge.',
  inputSchema: { type: 'object', properties: {
    ...imageProperties,
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 32, default: 32 },
  }, required: [], additionalProperties: false },
};

const check = (ok, code = 'INVALID_IMAGE_SETTINGS') => { if (!ok) throw Error(code); };
const available = ok => check(ok, 'IMAGE_CATALOG_UNAVAILABLE');
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = v => Array.isArray(v) ? v : [];
const unique = values => [...new Set(values)];
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const textModes = ['text', 't2i', 'text-to-image', '文生图'];

export function validateImageArgs(args) {
  validateProjectArgs(imageTool.name, args, [imageTool]);
  for (const key of Object.keys(imageProperties)) {
    if (Object.hasOwn(args, key)) check((key === 'model' ? modelId : option)(args[key]), 'INVALID_ARGUMENTS');
  }
}

// A nonempty group override replaces only its own axis. Reject malformed
// restrictions instead of treating them as permission to use the base profile.
function profileFor(parameters = {}, group) {
  if (!object(parameters) || (parameters.groups != null && !object(parameters.groups))) return;
  const override = Object.hasOwn(parameters.groups ?? {}, group) ? parameters.groups[group] : {};
  if (!object(override)) return;
  const profile = { sizes: [], resolutions: [], qualities: [], aspect_ratios: [], counts: [], modes: [] };
  for (const entry of [parameters.image, override.image]) {
    if (entry === undefined) continue;
    if (!object(entry)) return;
    for (const key of Object.keys(profile)) {
      const values = entry[key];
      if (values === undefined) continue;
      const valid = key === 'counts' ? n => Number.isSafeInteger(n) && n > 0 : option;
      if (!Array.isArray(values) || !values.every(valid)) return;
      if (values.length) profile[key] = unique(values);
    }
  }
  if (profile.counts.length && !profile.counts.includes(1)) return;
  const mode = textModes.find(mode => profile.modes.includes(mode));
  if (profile.modes.length && !mode) return;
  return { ...profile, mode, override: override.image };
}

// The Studio workbench translates canvas quality/size into a *pair* of
// supported settings. These adapters only run for exact account catalog IDs.
const ratios = ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const tiers = ['1K', '2K', '4K'];
const presets = new Set(['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-1.5', 'gpt-image-1.5-2025-12-16']);
const custom = new Set(['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
  'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']);
const nativeSeedream = new Set(['seedream-5.5', 'seedream-5.5（A）', 'seedream-5.0-pro（A）']);
const seedreamRatios = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'];
const seedreamSizes = {
  '1K': ['1024x1024', '832x1248', '1248x832', '864x1152', '1152x864', '800x1424', '1424x800', '1568x672'],
  '1.5K': ['1536x1536', '1248x1872', '1872x1248', '1344x1792', '1792x1344', '1152x2048', '2048x1152', '2352x1008'],
  '2K': ['2048x2048', '1664x2496', '2496x1664', '1776x2368', '2368x1776', '1584x2816', '2816x1584', '3136x1344'],
};
const grok = new Set(['grok-imagine-image', 'grok-imagine-image-2.0', 'grok-imagine-image-2.0-文生']);
const ratioSize = new Set(['seedream-5.0-pro', 'gemini-3-pro-image-preview', 'gemini-3.1-flash-image-preview']);

function dimensions(value) {
  const dims = /^(\d+)[x×](\d+)$/i.exec(value)?.slice(1).map(Number);
  return dims?.every(n => Number.isSafeInteger(n) && n > 0) ? dims : null;
}

function ratioOf(w, h) {
  let a = w, b = h;
  while (b) [a, b] = [b, a % b];
  const ratio = `${w / a}:${h / a}`;
  return ratio === '7:3' ? '21:9' : ratio;
}

const validPixels = (w, h) => w % 16 === 0 && h % 16 === 0 && Math.max(w, h) <= 3840 &&
  Math.max(w, h) <= 3 * Math.min(w, h) && w * h >= 655360 && w * h <= 8294400;

function gptSize(id, quality, ratio) {
  const classic = quality === '1K' && ({ '1:1': '1024x1024', '2:3': '1024x1536', '3:2': '1536x1024' })[ratio];
  if (classic || presets.has(id)) return classic;
  const edge = { '1K': 1024, '2K': 2048, '4K': 3840 }[quality];
  const [w, h] = (ratio === '21:9' ? '7:3' : ratio).split(':').map(Number);
  const steps = edge / (16 * Math.max(w, h));
  const unit = 16 * (quality === '1K' ? Math.max(Math.round(steps), Math.ceil(Math.sqrt(655360 / (w * h)) / 16))
    : Math.floor(steps));
  if (validPixels(w * unit, h * unit)) return `${w * unit}x${h * unit}`;
}

function choicesFor(id, profile) {
  const { qualities, sizes, resolutions, aspect_ratios: aspects } = profile;
  const gpt = custom.has(id) || presets.has(id);
  const allows = (key, ...values) => {
    const options = profile[key];
    if (!options.length) return true;
    if (options.every(v => v === 'auto') && (key === 'resolutions' ||
        (gpt && !profile.override?.[key]?.length))) return true;
    return options.some(v => values.some(value => value?.toLowerCase() === v.toLowerCase()));
  };
  // Canvas quality is the resolution tier where available. The workbench
  // independently picks the native quality (medium if allowed).
  let native = qualities;
  if (gpt) {
    const extra = custom.has(id) && id !== 'gpt-image-2' ? ['xhigh', 'max'] : [];
    native = ['low', 'medium', 'high', ...extra, 'auto'].filter(q => allows('qualities', q));
  } else if (grok.has(id)) {
    native = id === 'grok-imagine-image' ? [] : ['low', 'medium', 'auto'].filter(q => allows('qualities', q));
  } else if (nativeSeedream.has(id) || ratioSize.has(id)) native = [];
  const quality = native.includes('medium') ? 'medium' : native[0];
  const choices = [];
  const add = (tier, ratio, wire) => {
    if (!allows('resolutions', tier) || !allows('aspect_ratios', ratio) || !allows('sizes', wire.size, tier)) return;
    choices.push({ quality: tier, size: ratio, wire: { ...wire, ...(quality && { quality }) } });
  };
  if (gpt) {
    if (!quality) return [];
    for (const tier of tiers) for (const ratio of ratios.slice(1)) {
      const size = gptSize(id, tier, ratio);
      if (size) add(tier, ratio, { size });
    }
    add('auto', 'auto', { size: 'auto' });
    if (custom.has(id)) for (const size of sizes) {
      const dims = dimensions(size);
      if (!dims || !validPixels(...dims) || choices.some(c => c.wire.size === size)) continue;
      if (allows('aspect_ratios', ratioOf(...dims)) && allows('resolutions', 'auto')) {
        choices.push({ size, wire: { size, quality } });
      }
    }
  } else if (nativeSeedream.has(id)) {
    for (const [tier, pixels] of Object.entries(seedreamSizes)) {
      add(tier, 'auto', { size: tier });
      seedreamRatios.forEach((ratio, i) => add(tier, ratio, { size: pixels[i] }));
    }
  } else if (grok.has(id) || ratioSize.has(id)) {
    const tierCount = id.endsWith('-文生') ? 1 : grok.has(id) || id === 'seedream-5.0-pro' ? 2 : 3;
    for (const tier of tiers.slice(0, tierCount)) for (const ratio of ratios) {
      if (grok.has(id) && ['4:5', '5:4'].includes(ratio)) continue;
      add(tier, ratio, { resolution: tier.toLowerCase(), [grok.has(id) ? 'aspect_ratio' : 'size']: ratio });
    }
  } else {
    // Generic routes must advertise their geometry. Keep explicit pixel
    // sizes (including DALL-E) selectable independently of native quality.
    for (const size of sizes) {
      const dims = dimensions(size);
      if (dims) {
        const tier = ({ 1024: '1K', 2048: '2K', 3840: '4K', 4096: '4K' })[Math.max(...dims)];
        if (!allows('aspect_ratios', ratioOf(...dims)) || !allows('resolutions', tier)) continue;
      } else if (aspects.length && size !== 'auto') {
        for (const ratio of aspects) add(size, ratio, { size, aspect_ratio: ratio });
        continue;
      } else if (!allows('resolutions', size) || !allows('aspect_ratios', size)) continue;
      for (const q of qualities.length ? qualities : [undefined]) {
        choices.push({ quality: q, size, wire: { size, ...(q && { quality: q }) } });
      }
    }
    if (!sizes.length) for (const ratio of aspects) {
      if (resolutions.length) {
        for (const resolution of resolutions) add(resolution, ratio, { resolution, aspect_ratio: ratio });
      } else for (const q of qualities) choices.push({ quality: q, size: ratio, wire: { quality: q, aspect_ratio: ratio } });
    }
  }
  return choices;
}

function multiplier(id, { size, quality }) {
  if (!id.startsWith('dall-e')) return 1;
  const base = ({ '256x256': 0.4, '512x512': 0.45, '1024x1792': 2, '1792x1024': 2 })[size] ?? 1;
  return id === 'dall-e-3' && quality === 'hd' ? base * (base === 2 ? 1.5 : 2) : base;
}

function route(model, group, rate, site, display) {
  const id = model.id.split('::').at(-1);
  if (/^(?:midjourney|mj)(?:\d|$|[-_.\s])/i.test(id)) return;
  const profile = profileFor(model.parameters, group.id);
  if (!profile) return;
  const money = moneyFor(group.ratio, 'USD', site, display);
  if (!money) return;
  const priceStatus = rate.billing_mode === 'tiered_expr' ? 'dynamic' : rate.quota_type === 0 ? 'usage' : 'ok';
  if (priceStatus === 'ok' && (rate.quota_type !== 1 || money(rate.model_price) == null)) return;
  const choices = choicesFor(id, profile);
  if (!choices.length) return;
  // Studio omits n for native Seedream and routes with an implicit single
  // output. Custom GPT and ratio-size routes have a built-in count selector.
  const sendCount = !nativeSeedream.has(id) && (profile.counts.length || custom.has(id) || ratioSize.has(id));
  const fields = { model: model.id, ...(sendCount && { n: 1 }), ...(profile.mode && { mode: profile.mode }) };
  return { model: model.id, group: group.id, fields, choices, priceStatus,
    quote: wire => priceStatus === 'ok' ? money(rate.model_price, 1, multiplier(id, wire)) : null };
}

function imageRows(source, selection) {
  const { catalog, pricing, site } = source ?? {};
  for (const data of [catalog, pricing, site]) {
    available(object(data) && data.ok !== false && !(data.status >= 400) &&
      (data.success === undefined || data.success === true));
  }
  available(Array.isArray(catalog.groups) && Array.isArray(pricing.data) && pricing.data.length);
  let display;
  try { display = displayOf(site); } catch { throw Error('IMAGE_CATALOG_UNAVAILABLE'); }
  const groups = new Set(), rows = new Map(), byModel = new Map();
  for (const rate of pricing.data) {
    const id = rate?.model_name;
    if (typeof id !== 'string' || (selection && id !== selection)) continue;
    if (!byModel.has(id)) byModel.set(id, []);
    byModel.get(id).push(rate);
  }
  const ordered = [...catalog.groups].sort((a, b) => Number(b?.id === 'images') - Number(a?.id === 'images'));
  for (const group of ordered) {
    const key = group?.id;
    available(typeof key === 'string' && key && key.trim() === key && !/[\p{C}]/u.test(key) &&
      !groups.has(key) && Array.isArray(group.models));
    groups.add(key);
    const seen = new Set();
    for (const model of group.models) {
      const id = model?.id;
      if (!modelId(id) || !list(model.capabilities).includes('image')) continue;
      available(!seen.has(id));
      seen.add(id);
      if ((selection && selection !== id) || rows.get(id)?.priceStatus === 'ok') continue;
      const rates = list(byModel.get(id)).filter(r => list(r.enable_groups).some(g => g === key || g === 'all'));
      if (rates.length !== 1) continue;
      const row = route(model, group, rates[0], site, display);
      if (row && (!rows.has(id) || row.priceStatus === 'ok')) rows.set(id, row);
    }
  }
  return [...rows.values()].sort((a, b) => collator.compare(a.model, b.model));
}

function selection(row, args) {
  const { choices, model, priceStatus } = row;
  const prefer = (options, ...defaults) => defaults.find(value => options.includes(value)) ?? options[0];
  const filtered = choices.filter(c => args.size === undefined || c.size === args.size);
  const qualities = unique(filtered.map(c => c.quality).filter(Boolean));
  const quality = args.quality ?? prefer(qualities, '2K', '1K', 'auto', 'medium');
  const sizes = unique(choices.filter(c => c.quality === quality).map(c => c.size));
  const size = args.size ?? prefer(sizes, '16:9', '1:1', 'auto');
  const choice = filtered.find(c => c.quality === quality && c.size === size);
  if (!choice) return;
  const rate = row.quote(choice.wire);
  if (priceStatus === 'ok' && rate == null) return;
  const unit = '张';
  const estimate = { model, ...(quality && { quality }), size, count: 1, unit, rate, total: rate };
  const fields = { ...row.fields, ...choice.wire };
  return { info: { model, unit, qualities, sizes, priceStatus, estimate }, fields };
}

export function listImage(source, args = {}) {
  validateImageArgs(args);
  const { offset = 0, limit = 32 } = args;
  const models = [];
  let total = 0;
  for (const row of imageRows(source, args.model)) {
    const choice = selection(row, args);
    if (!choice) continue;
    total++;
    if (total > offset && models.length < limit) models.push(choice.info);
  }
  check(!args.model || total > 0);
  return { total, offset, limit, models };
}

export function selectImage(source, args) {
  validateImageArgs(args);
  check(args.model && args.offset === undefined && args.limit === undefined, 'INVALID_ARGUMENTS');
  const [row] = imageRows(source, args.model);
  const choice = row && selection(row, args);
  check(choice);
  check(row.priceStatus === 'ok', 'IMAGE_PRICE_UNAVAILABLE');
  return { group: row.group, estimate: choice.info.estimate, fields: choice.fields };
}
