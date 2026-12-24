// Video-only rules from the Studio catalog and catalog-policy modules. All
// inputs belong to one read of the current account. Never cache account rates.
import { privateText } from './private-text.mjs';

const list = value => Array.isArray(value) ? value : [];
const unique = values => [...new Set(values)];
const positive = value => Number.isFinite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value > 0;
const price = value => Number.isFinite(value) && value >= 0;
const empty = value => value === undefined || (Array.isArray(value) && !value.length);
const available = ok => { if (!ok) throw Error('VIDEO_CATALOG_UNAVAILABLE'); };
const text = value => typeof value === 'string' && !!value && value.trim() === value && !/[\p{C}]/u.test(value);
const unsafe = /(?:\b(?:basic|bearer|cookie|password|authorization|token|secret|storageKey|api[_-]?key|access[_-]?token|refresh[_-]?token)\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+|canvas-v2-[\w:-]+-[0-9a-f]{64}|www\.)/i;
// Preserve exact channel-qualified selections. Neither an arbitrary metadata
// string nor a URL should become a model or a public option on read-back.
export const modelId = v => text(v) && v.length <= 256 && !privateText(v) && !unsafe.test(v) &&
  /^[\p{L}\p{N}\p{M}._@#()+（）\[\] -]+(?:::[\p{L}\p{N}\p{M}._@#()+（）\[\] -]+)*$/u.test(v);
export const option = v => text(v) && v.length <= 64 && !privateText(v) && !unsafe.test(v) &&
  /^(?:[\p{L}\p{N}._+× -]+|\d+(?:\.\d+)?:\d+(?:\.\d+)?)$/u.test(v);
export const duration = v => count(v) && v <= 3600;

const number = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
export function displayOf(site) {
  const currency = site.quota_display_type || 'USD';
  if (currency === 'USD') return { rate: 1, symbol: '$' };
  if (currency === 'CNY' && positive(site.usd_exchange_rate)) return { rate: site.usd_exchange_rate, symbol: '¥' };
  const symbol = site.custom_currency_symbol;
  if (currency === 'CUSTOM' && positive(site.custom_currency_exchange_rate) &&
      text(symbol) && /^[\p{Sc}\p{L}\p{N}]{1,16}$/u.test(symbol) && !unsafe.test(symbol)) {
    return { rate: site.custom_currency_exchange_rate, symbol };
  }
  throw Error('VIDEO_CATALOG_UNAVAILABLE');
}

function decimal(value) {
  const [mantissa, power = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return [BigInt(whole + fraction), Number(power) - fraction.length];
}

// Match Studio's decimal calculation. Round the full quantity once to USD
// millionths, then apply the display currency. A missing price is never free.
export function moneyFor(ratio, currency, site, display) {
  const scale = currency === 'USD' ? 1 : currency === 'CNY' ? site.usd_exchange_rate : null;
  if (!positive(scale) || !price(ratio)) return null;
  const [factor, b] = decimal(ratio), [divisor, c] = decimal(scale);
  return (value, quantity = 1, multiplier = 1) => {
    if (!price(value) || !count(quantity)) return null;
    const [base, a] = decimal(value);
    const power = a + b - c + 6;
    const top = base * factor * BigInt(quantity) * 10n ** BigInt(Math.max(0, power));
    const bottom = divisor * 10n ** BigInt(Math.max(0, -power));
    const amount = Number((top * 2n + bottom) / (bottom * 2n));
    if (!Number.isSafeInteger(amount) || (!amount && top)) return null;
    if (multiplier !== 1) return positive(multiplier) ? moneyFor(multiplier, 'USD', site, display)(amount / 1e6) : null;
    const shown = amount / 1e6 * display.rate;
    if (!Number.isFinite(shown)) return null;
    return display.symbol + (amount && shown < 1e-6 ? '<0.000001' : number.format(shown));
  };
}

function optionsFor(profile, upload) {
  const limited = upload?.protocol === 'reference_limits';
  const sizes = unique([...list(profile.aspect_ratios), ...(limited ? [] : list(profile.sizes))].filter(option));
  if (limited && empty(profile.aspect_ratios) && empty(profile.sizes) &&
      !profile.require_aspect_ratio && !profile.require_ratio) sizes.push('默认比例');
  const advertised = list(profile.modes);
  if (profile.modes != null && !Array.isArray(profile.modes)) return null;
  if (limited) {
    if (['images', 'videos', 'audios', 'max_files'].some(key => !Number.isSafeInteger(upload[key]) || upload[key] < 0) ||
        ['fps', 'qualities', 'generate_audio'].some(key => profile[key]?.length)) return null;
  } else if (upload && (upload.protocol !== 'gway' || !count(upload.max_files))) return null;
  for (const [key, valid] of [['fps', count], ['qualities', text]]) {
    const values = profile[key];
    if (values != null && (!Array.isArray(values) || values.length > 1 || (values.length && !valid(values[0])))) return null;
  }
  for (const key of ['watermarks', 'generate_audio']) {
    if (profile[key] != null && (!Array.isArray(profile[key]) || profile[key].some(v => typeof v !== 'boolean'))) return null;
  }
  const files = !upload || (count(upload.max_file_bytes) && count(upload.max_files));
  const implicit = limited && !advertised.length;
  const modes = [];
  if (sizes.length) {
    if (advertised.includes('text') || implicit || (!advertised.length && !upload)) modes.push('文生视频');
    if ((advertised.includes('reference') || implicit) && files && (!upload || count(upload.images) || count(upload.videos))) {
      modes.push('全能参考');
    }
  }
  if (!limited && advertised.includes('frames') && files && (sizes.length || upload?.frame_ratio === 'adaptive')) {
    if (!upload) modes.push('首帧');
    if (!upload || (count(upload.images) && upload.images >= 2 && upload.max_files >= 2)) modes.push('首尾帧');
  }
  if (!modes.length) return null;
  return { modes, sizes: sizes.length ? sizes : ['adaptive'], referenceVideo: modes.includes('全能参考') && count(upload?.videos) };
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
function rank(quality) {
  const match = /^(\d+(?:\.\d+)?)\s*(k|p)?$/i.exec(quality);
  return match ? Number(match[1]) * (match[2]?.toLowerCase() === 'k' ? 1024 : 1) : Infinity;
}

function videoRow(model, group, rate, site, display) {
  const card = rate.video_pricing;
  if (rate.billing_mode === 'tiered_expr' || !['second', 'request'].includes(card?.unit) ||
      !Array.isArray(card.prices) || (card.duration_seconds != null && !Array.isArray(card.duration_seconds))) return null;
  const money = moneyFor(group.ratio, card.currency, site, display);
  if (!money) return null;
  const profile = { ...model.parameters?.video };
  for (const [key, values] of Object.entries(model.parameters?.groups?.[group.id]?.video ?? {})) {
    if (!Array.isArray(values)) return null;
    if (values.length && key !== '__proto__') profile[key] = values;
  }
  const upload = model.video_reference;
  const options = optionsFor(profile, upload);
  if (!options) return null;
  const priced = list(card.duration_seconds);
  const durations = unique(list(profile.durations).filter(n => duration(n) && (!priced.length || priced.includes(n))))
    .sort((a, b) => a - b);
  const request = card.unit === 'request';
  const omitDuration = request && upload?.protocol === 'reference_limits' &&
    empty(profile.durations) && empty(card.duration_seconds) && !profile.require_duration && !card.require_duration;
  if (!durations.length && !omitDuration) return null;
  const field = request ? 'price_per_request' : 'price_per_second';
  const refField = field + '_with_reference_video';
  const tariff = card.zenveo_tariff ?? rate.zenveo_tariff ?? model.parameters?.zenveo_tariff ?? profile.zenveo_tariff;
  const hasRefPrices = card.prices.some(p => p?.[refField] != null);
  const rates = new Map(), entries = new Map();
  for (const entry of card.prices) {
    const key = entry?.resolution;
    entries.set(key, entries.has(key) ? null : entry);
  }
  const qualities = unique(list(profile.resolutions).filter(option)).sort((a, b) => rank(a) - rank(b) || collator.compare(a, b));
  for (const quality of qualities) {
    const entry = entries.get(quality);
    if (!entry) continue;
    const base = entry[field];
    const extra = entry.reference_price_per_second ?? card.reference_price_per_second;
    const ref = tariff?.reference?.[quality];
    const separate = (extra != null && extra !== 0) ||
      (ref != null && ref !== 0 && !(typeof ref === 'string' && /^0+(?:\.0+)?$/.test(ref)));
    // A reference rate in one tier cannot be extrapolated to another.
    const reference = options.referenceVideo && !separate ? entry[refField] ?? (hasRefPrices ? null : base) : null;
    const baseRate = money(base), referenceVideoRate = money(reference);
    if (baseRate == null && referenceVideoRate == null) continue;
    const extraPerInputSecond = options.referenceVideo && baseRate && positive(extra) ? money(extra) : null;
    rates.set(quality, { rate: baseRate, referenceVideoRate, extraPerInputSecond,
      total: (seconds, withVideo) => money(withVideo ? reference : base, request ? 1 : seconds) });
  }
  if (!rates.size) return null;
  return { model: model.id, ...options, durations, omitDuration, unit: request ? '次' : '秒', rates, upload,
    group: group.id, profile };
}

export function videoRows(source, selection) {
  const { catalog, pricing, site } = source ?? {};
  for (const data of [catalog, pricing, site]) {
    available(data && typeof data === 'object' && !Array.isArray(data) && data.ok !== false &&
      !(data.status >= 400) && (data.success === undefined || data.success === true));
  }
  available(Array.isArray(catalog.groups) && Array.isArray(pricing.data) && pricing.data.length);
  const display = displayOf(site);
  const groups = new Set(), rows = new Map(), byModel = new Map();
  for (const rate of pricing.data) {
    const id = rate?.model_name;
    if (typeof id !== 'string' || (selection && id !== selection)) continue;
    if (!byModel.has(id)) byModel.set(id, []);
    byModel.get(id).push(rate);
  }
  // Prefer Studio's video group, falling back only to a complete route.
  // Never borrow another group's parameters or its multiplier.
  const ordered = [...catalog.groups].sort((a, b) => Number(b?.id === 'video') - Number(a?.id === 'video'));
  for (const group of ordered) {
    available(text(group?.id) && !groups.has(group.id) && Array.isArray(group.models));
    groups.add(group.id);
    const seen = new Set();
    for (const model of group.models) {
      const id = model?.id;
      if (!modelId(id) || !list(model.capabilities).includes('video')) continue;
      available(!seen.has(id));
      seen.add(id);
      if ((selection && selection !== id) || rows.has(id)) continue;
      const matches = list(byModel.get(id)).filter(rate =>
        list(rate.enable_groups).some(key => key === 'all' || key === group.id));
      if (matches.length !== 1) continue;
      const row = videoRow(model, group, matches[0], site, display);
      if (row) rows.set(id, row);
    }
  }
  return [...rows.values()].sort((a, b) => collator.compare(a.model, b.model));
}
