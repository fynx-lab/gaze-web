import {
  averageVisible,
  blur,
  clamp,
  composite,
  dilate,
  distanceTransform,
  dot,
  fit,
  gray,
  paste,
  percentile,
  polygonMask,
  remap,
  resize,
  smooth,
  subtract,
} from './raster.mjs';

function polar(angle) {
  return [1, Math.cos(angle), Math.sin(angle), Math.cos(2 * angle), Math.sin(2 * angle)];
}

export function irisDistances(coordinates, center, profile) {
  const distances = new Float32Array(coordinates.length / 2);
  for (let i = 0; i < distances.length; i++) {
    const x = coordinates[2 * i] - center[0];
    const y = coordinates[2 * i + 1] - center[1];
    const angle = Math.atan2(y, x);
    distances[i] = Math.hypot(x, y) / clamp(dot(polar(angle), profile), 0.93, 1.2);
  }
  return distances;
}

export function fitIrisProfile(image, aperture, center, radius) {
  const prior = [1, 0, 0, 0, 0];
  if (radius < 3) return prior;
  const { data, width, height } = image;
  const inside = new Float32Array(48 * 20 * 2),
    outside = new Float32Array(inside.length);
  const ratios = Array.from({ length: 20 }, (_, i) => 0.78 + (0.56 * i) / 19);
  const angles = Array.from({ length: 48 }, (_, i) => (i * Math.PI) / 24);
  for (let a = 0; a < angles.length; a++) {
    const direction = [Math.cos(angles[a]), Math.sin(angles[a])];
    for (let r = 0; r < ratios.length; r++) {
      const i = (a * 20 + r) * 2;
      for (let axis = 0; axis < 2; axis++) {
        inside[i + axis] = center[axis] + direction[axis] * (radius * ratios[r] - 1.4);
        outside[i + axis] = center[axis] + direction[axis] * (radius * ratios[r] + 1.4);
      }
    }
  }
  const luma = blur(Float32Array.from(gray(data, width, height)), width, height, 1, 0.65, 3);
  const [li, lo] = [inside, outside].map((coords) =>
    remap(luma, width, height, 1, coords, 20, 48, 'linear', false)
  );
  const [ai, ao] = [inside, outside].map((coords) =>
    remap(aperture, width, height, 1, coords, 20, 48, 'linear', false)
  );
  const weights = [],
    selected = [];
  for (let a = 0; a < 48; a++) {
    let maximum = -100,
      best = 0;
    for (let r = 0; r < 20; r++) {
      const k = a * 20 + r;
      if (Math.min(ai[k], ao[k]) < 1.35) continue;
      const score = lo[k] - li[k] - 17 * Math.abs(ratios[r] - 1);
      if (score > maximum) {
        maximum = score;
        best = r;
      }
    }
    weights.push(clamp((maximum - 7) / 24));
    selected.push([ratios[best]]);
  }
  if (weights.reduce((a, b) => a + b, 0) < 2.5) return prior;
  return fit(
    angles.map(polar),
    selected,
    weights,
    [0.08, 0.25, 0.25, 0.38, 0.38],
    prior.map((value) => [value])
  )[0];
}

export function irisMatte(image, aperture, distance, radius) {
  const { data, width, height } = image;
  const visible = aperture.map((value) => smooth((value - 1.1) / 1.35));
  const scleraRef = visible.map((v, i) => v * smooth((distance[i] - radius - 1.35) / 1.7));
  const irisRef = visible.map((v, i) => v * smooth((radius - 2.5 - distance[i]) / 2));
  const sigma = clamp(radius * 0.32, 2.6, 6.4);
  const [sclera, whiteSupport] = averageVisible(data, scleraRef, width, height, sigma);
  const [pigment, irisSupport] = averageVisible(data, irisRef, width, height, sigma);
  const scleraLuma = gray(sclera, width, height),
    pigmentLuma = gray(pigment, width, height);
  const observed = gray(data, width, height),
    matte = new Float32Array(visible.length);
  const colors = new Uint8Array(data.length),
    inner = [],
    outer = [];
  for (let i = 0; i < matte.length; i++) {
    const delta = scleraLuma[i] - pigmentLuma[i];
    const alpha = clamp((scleraLuma[i] - observed[i]) / Math.max(delta, 1));
    const evidence =
      smooth((delta - 17) / 32) *
      smooth((whiteSupport[i] - 0.02) / 0.12) *
      smooth((irisSupport[i] - 0.055) / 0.16) *
      smooth((distance[i] - radius + 4.2) / 2.75);
    matte[i] =
      smooth((radius + 0.85 - distance[i]) / 1.2) * visible[i] * (1 - (1 - alpha) * evidence);
    for (let c = 0; c < 3; c++) {
      const k = 3 * i + c;
      const pure = clamp((data[k] - (1 - alpha) * sclera[k]) / Math.max(alpha, 0.35), 0, 255);
      colors[k] = Math.round(data[k] + (pure - data[k]) * 0.92 * evidence);
    }
    if (distance[i] < 0.64 * radius && visible[i] > 0.15) inner.push(observed[i]);
    if (distance[i] > radius + 1.25 && visible[i] > 0.55) outer.push(observed[i]);
  }
  if (inner.length >= 4 && outer.length >= 5) {
    const light = percentile(outer, 0.57),
      contrast = light - percentile(inner, 0.66);
    if (contrast >= 24)
      for (let i = 0; i < matte.length; i++) {
        const rim = smooth((distance[i] - 0.64 * radius) / (0.26 * radius));
        const pigmentAlpha = smooth(((light - observed[i]) / contrast - 0.26) / 0.56);
        matte[i] *= 1 - rim * (1 - pigmentAlpha);
      }
  }
  return { colors, matte };
}

export function photoEyelidMaps(width, height, outline) {
  const left = Math.max(0, Math.floor(Math.min(...outline.map((point) => point[0]))) - 3);
  const top = Math.max(0, Math.floor(Math.min(...outline.map((point) => point[1]))) - 3);
  const right = Math.min(width, Math.ceil(Math.max(...outline.map((point) => point[0]))) + 4);
  const bottom = Math.min(height, Math.ceil(Math.max(...outline.map((point) => point[1]))) + 4);
  const w = right - left,
    h = bottom - top,
    scale = 4;
  const points = outline.map((point) => subtract(point, [left, top]));
  const tangents = points.map((_, i) =>
    subtract(points[(i + 1) % 16], points[(i + 15) % 16]).map((value) => 0.42 * value)
  );
  const curve = [];
  for (let i = 0; i < 16; i++) {
    const next = (i + 1) % 16;
    for (let s = 0; s < 6; s++) {
      const t = s / 6,
        t2 = t * t,
        t3 = t2 * t;
      curve.push(
        points[i].map(
          (a, k) =>
            scale *
              ((2 * t3 - 3 * t2 + 1) * a +
                (-2 * t3 + 3 * t2) * points[next][k] +
                (t3 - 2 * t2 + t) * tangents[i][k] +
                (t3 - t2) * tangents[next][k]) +
            1.5
        )
      );
    }
  }
  const mask = polygonMask(w * scale, h * scale, curve);
  const distance = distanceTransform(mask, w * scale, h * scale, 5).map((d) => d / scale);
  const opening = resize(distance, w * scale, h * scale, 1, w, h, 'area');
  const coverage = resize(
    distance.map((d) => smooth(d / 1.05)),
    w * scale,
    h * scale,
    1,
    w,
    h,
    'area'
  );
  const axis = subtract(points[8], points[0]);
  const denom = Math.max(1, dot(axis, axis));
  for (let i = 0; i < coverage.length; i++) {
    const along = dot(subtract([i % w, Math.floor(i / w)], points[0]), axis) / denom;
    coverage[i] *= smooth((Math.min(along, 1 - along) - 0.006) / 0.092);
  }
  const aperture = new Float32Array(width * height),
    alpha = new Float32Array(width * height);
  paste({ data: aperture, width }, { data: opening, width: w, height: h }, left, top, 1);
  paste({ data: alpha, width }, { data: coverage, width: w, height: h }, left, top, 1);
  return { aperture, alpha };
}

function sampleColors(data, indices) {
  return indices.map((i) => [data[3 * i], data[3 * i + 1], data[3 * i + 2]]);
}

function colorPercentiles(colors, lower, upper) {
  const channels = [0, 1, 2].map((c) => colors.map((color) => color[c]));
  return [channels.map((a) => percentile(a, lower)), channels.map((a) => percentile(a, upper))];
}

function scleraShading(image, aperture, alpha, radius, weights) {
  const { data, width, height } = image;
  const top = new Int32Array(width).fill(height),
    bottom = new Int32Array(width).fill(-1),
    knownColumns = new Int32Array(width);
  const known = [];
  for (let i = 0; i < aperture.length; i++) {
    const x = i % width,
      y = Math.floor(i / width);
    if (aperture[i] > 0.28) {
      top[x] = Math.min(top[x], y);
      bottom[x] = y;
    }
    if (weights[i] > 0.03) known.push(i);
    if (weights[i] > 0.095) knownColumns[x]++;
  }
  const visible = Array.from(bottom.keys()).filter((i) => bottom[i] >= 0);
  const observed = Array.from(knownColumns.keys()).filter((i) => knownColumns[i] >= 2);
  const mid = (visible[0] + visible.at(-1)) / 2,
    half = Math.max(1, (visible.at(-1) - visible[0]) / 2);
  const upper = Float32Array.from(top, (value, x) =>
    value === height ? 0 : value + 0.5 - alpha[value * width + x]
  );
  const lower = Float32Array.from(bottom, (value, x) =>
    value < 0 ? height - 1 : value - 0.5 + alpha[value * width + x]
  );
  const shadowWidth = Math.max(1.4, 0.24 * radius);
  const features = (index, bound) => {
    const column = index % width,
      y = Math.floor(index / width);
    let x = (column - mid) / half;
    if (bound && observed.length) {
      const at = clamp(x, (observed[0] - mid) / half, (observed.at(-1) - mid) / half);
      x = at + 0.085 * Math.tanh((x - at) / 0.085);
    }
    const v = clamp(
      (y - upper[column]) / Math.max(lower[column] - upper[column], 1) - 0.5,
      -0.5,
      0.5
    );
    return [
      1,
      x,
      v,
      Math.exp(-Math.max(0, y - upper[column]) / shadowWidth),
      Math.exp(-Math.max(0, lower[column] - y) / (0.9 * shadowWidth)),
      x * v,
    ];
  };
  const colors = sampleColors(data, known);
  const fitColors = fit(
    known.map((i) => features(i, false)),
    colors,
    known.map((i) => weights[i]),
    [0, 0.03, 0.03, 0.006, 0.009, 0.07]
  );
  const [low, high] = colorPercentiles(colors, 0.06, 0.97);
  const shade = new Float32Array(data.length);
  for (let i = 0; i < aperture.length; i++) {
    const feature = features(i, true);
    for (let c = 0; c < 3; c++)
      shade[3 * i + c] = clamp(
        dot(feature, fitColors[c]),
        Math.max(low[c] - 22, 0),
        Math.min(high[c] + 8, 255)
      );
  }
  return shade;
}

function mixedLight(image, aperture, radius, weights, estimate) {
  const { data, width, height } = image;
  const chosen = [];
  for (let i = 0; i < weights.length; i++) if (weights[i] > 0.26) chosen.push(i);
  if (chosen.length < 25) return;
  const chroma = Float32Array.from(data, (value, k) => {
    const i = k - (k % 3);
    return value / Math.max(1, data[i] + data[i + 1] + data[i + 2]);
  });
  const colors = sampleColors(chroma, chosen),
    [low, high] = colorPercentiles(colors, 0.08, 0.92);
  let strength = smooth((Math.max(...high.map((value, c) => value - low[c])) - 0.25) / 0.21);
  if (!strength) return;
  const outside = distanceTransform(
    Uint8Array.from(aperture, (d) => (d === 0 ? 1 : 0)),
    width,
    height
  );
  const band = outside.map(
    (d, i) =>
      smooth((d - 0.55) / 1.7) *
      (1 - smooth((d - radius) / (0.42 * radius))) *
      smooth((Math.max(data[3 * i], data[3 * i + 1], data[3 * i + 2]) - 27) / 55)
  );
  const [guide, support] = averageVisible(
    chroma,
    band,
    width,
    height,
    clamp(0.39 * radius, 2.8, 13)
  );
  const feature = (i) => [1, guide[3 * i], guide[3 * i + 1]];
  const used = chosen.map((i) => weights[i]);
  const fitColors = fit(chosen.map(feature), colors, used, [0, 0.001, 0.002]);
  let error = 0,
    priorError = 0;
  const total = used.reduce((a, b) => a + b, 0);
  const prior = [0, 1, 2].map(
    (c) => colors.reduce((sum, value, i) => sum + value[c] * used[i], 0) / total
  );
  for (let i = 0; i < chosen.length; i++)
    for (let c = 0; c < 3; c++) {
      priorError += Math.abs(colors[i][c] - prior[c]);
      error += Math.abs(colors[i][c] - dot(fitColors[c], feature(chosen[i])));
    }
  strength *= smooth((1 - error / Math.max(priorError, 1e-6) - 0.08) / 0.27);
  const luma = [0.114, 0.587, 0.299];
  for (let i = 0; i < weights.length; i++) {
    const blend = 0.67 * strength * smooth((support[i] - 0.025) / 0.13);
    if (!blend || !aperture[i]) continue;
    const f = feature(i);
    const fitted = fitColors.map((coeff, c) =>
      clamp(dot(coeff, f), Math.max(0.005, low[c] - 0.065), Math.min(0.9, high[c] + 0.065))
    );
    const intensity =
      (0.114 * estimate[3 * i] + 0.587 * estimate[3 * i + 1] + 0.299 * estimate[3 * i + 2]) /
      Math.max(dot(fitted, luma), 0.1);
    for (let c = 0; c < 3; c++)
      estimate[3 * i + c] += blend * (clamp(fitted[c] * intensity, 0, 255) - estimate[3 * i + c]);
  }
}

export function scleraBacking(image, aperture, distance, radius, matte, alpha) {
  const { data, width, height } = image;
  const margin = Math.max(0.85, 0.095 * radius),
    feather = Math.max(2.6, 0.23 * radius);
  const expanded = dilate(matte, width, height);
  const hole = distance.map(
    (d, i) => Math.max(1 - smooth((d - radius - margin) / feather), expanded[i]) * alpha[i]
  );
  const weight = distance.map(
    (d, i) =>
      smooth((d - radius - margin - 0.5) / Math.max(1.3, 0.1 * radius)) *
      smooth((aperture[i] - 0.8) / 1.5)
  );
  const chosen = [];
  for (let i = 0; i < weight.length; i++) if (weight[i] > 0.21) chosen.push(i);
  if (chosen.length < 3) return new Uint8Array(data);
  const luma = gray(data, width, height),
    reference = percentile(
      chosen.map((i) => luma[i]),
      0.65
    );
  const shadingWeight = weight.map(
    (w, i) => w * (0.18 + 0.82 * smooth((luma[i] - reference + 48) / 38))
  );
  if (chosen.length < 12) {
    const denominator = chosen.reduce((sum, i) => sum + shadingWeight[i], 0);
    const color = [0, 1, 2].map(
      (c) => chosen.reduce((sum, i) => sum + shadingWeight[i] * data[3 * i + c], 0) / denominator
    );
    return composite(
      data,
      Float32Array.from(data, (_, i) => color[i % 3]),
      hole
    );
  }
  const shade = scleraShading(image, aperture, alpha, radius, shadingWeight);
  const residual = Float32Array.from(data, (value, i) => clamp(value - shade[i], -47, 47));
  const [local, support] = averageVisible(
    residual,
    shadingWeight,
    width,
    height,
    clamp(0.32 * radius, 2.4, 7.5)
  );
  const estimate = shade.map((value, k) =>
    clamp(value + local[k] * smooth((support[Math.floor(k / 3)] - 0.004) / 0.1), 0, 255)
  );
  mixedLight(image, aperture, radius, weight, estimate);
  return composite(data, estimate, hole);
}
