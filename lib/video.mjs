import { validateProjectArgs } from './studio-projects.mjs';
import { duration, modelId, option, videoRows } from './video-policy.mjs';

export const videoProperties = {
  model: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact model ID from studio_v2_list_video_models.' },
  quality: { type: 'string', minLength: 1, maxLength: 64, description: 'Output resolution from qualities.' },
  size: { type: 'string', minLength: 1, maxLength: 64, description: 'Aspect ratio or frame size from sizes.' },
  videoMode: { type: 'string', enum: ['文生视频', '全能参考', '首帧', '首尾帧'] },
  seconds: { type: 'integer', minimum: 1, maximum: 3600, description: 'Output duration from durations. Omit when omitDuration is true.' },
};
export const videoFields = Object.keys(videoProperties);
export const videoTool = {
  name: 'studio_v2_list_video_models',
  description: 'List selectable video models and current account prices, or filter by exact model ID and draft settings. ' +
    'Estimates show the selected settings, using Studio defaults for omitted options. Rates are per output second (秒) or request (次). ' +
    'For a separate input-video charge, total is null. Add extraPerInputSecond times billable input seconds to subtotal. No generation or charge.',
  inputSchema: { type: 'object', properties: {
    ...videoProperties,
    referenceVideo: { type: 'boolean', description: 'Estimate with a video input in 全能参考 mode. Leave false for image-only references.' },
    offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 32, default: 32 },
  }, required: [], additionalProperties: false },
};

const check = (ok, code = 'INVALID_VIDEO_SETTINGS') => { if (!ok) throw Error(code); };
const valid = {
  model: modelId, quality: option, size: option, videoMode: value => videoProperties.videoMode.enum.includes(value),
  seconds: duration,
};
export function validateVideoFields(edit) {
  for (const key of videoFields) {
    if (Object.hasOwn(edit, key)) check(valid[key](edit[key]), 'INVALID_ARGUMENTS');
  }
}
export function validateVideoArgs(args) {
  validateProjectArgs(videoTool.name, args, [videoTool]);
  validateVideoFields(args);
  check(!args.referenceVideo || !args.videoMode || args.videoMode === '全能参考');
}

const secondsOf = value => typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) ? Number(value) : value;
export function readVideo(metadata = {}) {
  const result = {};
  for (const key of videoFields) {
    const value = key === 'seconds' ? secondsOf(metadata[key]) : metadata[key];
    if (valid[key](value)) result[key] = value;
  }
  return result;
}

// Studio preserves compatible options across model changes. An explicit
// unsupported value never silently falls back to a different priced tier.
function selection(row, old, edit, referenceVideo, quoting) {
  if (referenceVideo && !row.referenceVideo) return null;
  const qualities = [...row.rates.keys()].filter(q => {
    const band = row.rates.get(q);
    return referenceVideo ? band.referenceVideoRate || (quoting && band.extraPerInputSecond) : band.rate;
  });
  const pick = (key, options, current, ...defaults) => {
    if (Object.hasOwn(edit, key)) return options.includes(edit[key]) ? edit[key] : undefined;
    if (edit.model == null && current != null && current !== '') return options.includes(current) ? current : undefined;
    return [current, ...defaults].find(v => options.includes(v)) ?? options[0];
  };
  const videoMode = referenceVideo ? '全能参考' : pick('videoMode', row.modes, old.videoMode);
  const quality = pick('quality', qualities, old.quality, '1080p', '720p');
  const size = pick('size', row.sizes, old.size, old.ratio, '16:9');
  const seconds = pick('seconds', row.durations, secondsOf(old.seconds));
  if (!videoMode || !quality || !size || (row.omitDuration ? edit.seconds != null : !seconds)) return null;
  const band = row.rates.get(quality);
  const extra = referenceVideo && band.extraPerInputSecond;
  const total = band.total(seconds, referenceVideo && !extra);
  if (total == null) return null;
  const settings = { model: row.model, quality, size, videoMode, seconds: row.omitDuration ? '' : String(seconds) };
  const estimate = { ...readVideo(settings), referenceVideo, rate: referenceVideo && !extra ? band.referenceVideoRate : band.rate,
    ...(extra ? { subtotal: total, extraPerInputSecond: extra, total: null } : { total }) };
  return { settings, estimate, qualities };
}

export function listVideo(catalog, args = {}) {
  validateVideoArgs(args);
  const { offset = 0, limit = 32, referenceVideo = false } = args;
  const models = [];
  let total = 0;
  for (const row of videoRows(catalog, args.model)) {
    const choice = selection(row, {}, args, referenceVideo, true);
    if (!choice) continue;
    total++;
    if (total <= offset || models.length >= limit) continue;
    const { model, unit, durations, omitDuration, sizes, modes } = row;
    const rates = [...row.rates].map(([quality, { rate, referenceVideoRate, extraPerInputSecond }]) =>
      ({ quality, rate, referenceVideoRate, extraPerInputSecond }));
    models.push({ model, unit, durations, omitDuration, sizes, modes, referenceVideo: row.referenceVideo,
      qualities: choice.qualities, rates, estimate: choice.estimate });
  }
  check(!args.model || total > 0);
  return { offset, limit, total, models };
}

// A saved draft must name every priced option. The catalog's interactive
// defaults could otherwise turn a missing or redacted setting into a quote.
function savedEstimate(row, metadata, hasVideoInput) {
  const saved = readVideo(metadata);
  if (saved.model !== row.model || !saved.quality || !saved.size || !saved.videoMode ||
      (row.omitDuration ? (metadata.seconds ?? '') !== '' : !saved.seconds)) return;
  // Of the modes accepted by readVideo, only 全能参考 uses video inputs.
  const referenceVideo = hasVideoInput && saved.videoMode === '全能参考';
  const choice = selection(row, {}, saved, referenceVideo, true);
  if (choice) return { ...choice.estimate, unit: row.unit };
}

export function attachEstimates(catalog, project, nodes) {
  const rows = new Map(videoRows(catalog).map(row => [row.model, row]));
  // Studio's usesReferenceVideo inspects the whole board, including sources
  // outside the public page. Don't return their metadata or media handles.
  const originals = new Map(project.nodes.map(node => [node.id, node]));
  const videoInputs = new Set();
  for (const { fromNodeId, toNodeId } of project.connections) {
    const source = originals.get(fromNodeId);
    if (fromNodeId !== toNodeId && source?.type === 'video' && source.metadata?.content &&
        !source.metadata.generationFailure) videoInputs.add(toNodeId);
  }
  for (const node of nodes) {
    if (node.type !== 'video' || !modelId(node.model)) continue;
    const row = rows.get(node.model), original = originals.get(node.id);
    const estimate = row && original?.type === 'video' &&
      savedEstimate(row, original.metadata, videoInputs.has(node.id));
    node.priceStatus = estimate ? 'ok' : 'invalid';
    if (estimate) node.estimate = estimate;
    else delete node.estimate;
  }
}

function selectedRow(catalog, model) {
  check(modelId(model));
  const [row] = videoRows(catalog, model);
  check(row);
  return row;
}

export function resolveVideo(catalog, metadata, edit, { referenceVideo = false } = {}) {
  validateVideoFields(edit);
  const row = selectedRow(catalog, edit.model ?? metadata.model);
  // A mode switch can hide old inputs without deleting the underlying wires.
  const active = referenceVideo && (!edit.videoMode || edit.videoMode === '全能参考');
  const choice = selection(row, metadata, edit, active, false);
  check(choice);
  return choice.settings;
}

// A draft may still be missing inputs. Validate the types and upper limits of
// explicitly supplied connections without requiring a ready-to-run project.
export function validateVideoInputs(catalog, metadata, types) {
  const { upload, referenceVideo, rates, modes } = selectedRow(catalog, metadata.model);
  const mode = metadata.videoMode ?? (types.some(t => t !== 'text') ? '全能参考' : '文生视频');
  check(modes.includes(mode));
  const media = types.filter(type => type !== 'text');
  if (mode === '文生视频') return check(!media.length, 'INVALID_REFERENCE');
  if (mode === '首帧' || mode === '首尾帧') {
    return check(types.length <= (mode === '首帧' ? 1 : 2) && types.every(type => type === 'image'), 'INVALID_REFERENCE');
  }
  if (!upload) return check(media.every(type => type === 'image'), 'INVALID_REFERENCE');
  check(media.length <= upload.max_files && media.every(type => {
    const limit = upload[type + 's'];
    return ['image', 'video', 'audio'].includes(type) && Number.isSafeInteger(limit) &&
      media.filter(t => t === type).length <= limit;
  }), 'INVALID_REFERENCE');
  if (media.includes('video')) check(referenceVideo && rates.get(metadata.quality)?.referenceVideoRate);
}
