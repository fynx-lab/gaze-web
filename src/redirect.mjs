import {
  add,
  averageVisible,
  blur,
  clamp,
  composite,
  crop,
  dilate,
  distanceTransform,
  dot,
  gray,
  polygonMask,
  remap,
  resize,
  smooth,
  subtract,
} from './raster.mjs';
import { irisDistances, irisMatte } from './materials.mjs';

const MODEL_WIDTH = 96,
  MODEL_HEIGHT = 72;
const ANCHORS = [
  [33, 160, 158, 133, 153, 144, 468],
  [263, 387, 385, 362, 380, 373, 473],
];
const degrees = (radians) => (radians * 180) / Math.PI;

export function pixelGrid(width, height) {
  const grid = new Float32Array(width * height * 2);
  for (let i = 0; i < width * height; i++) {
    grid[2 * i] = i % width;
    grid[2 * i + 1] = Math.floor(i / width);
  }
  return grid;
}

const grid = pixelGrid(MODEL_WIDTH, MODEL_HEIGHT);

export function prepareEye(image, backing, lidAlpha, points, eye, index, ort) {
  const data = ANCHORS[index].map((i) => points[i]);
  const center = [0, 1].map((c) => data.slice(0, 6).reduce((sum, p) => sum + p[c], 0) / 6);
  const horizontalWidth = Math.abs(data[3][0] - data[0][0]);
  const margin = [0.6 * horizontalWidth, 0.45 * horizontalWidth];
  const [left, top] = subtract(center, margin).map(Math.floor);
  const [right, bottom] = add(center, margin).map(Math.floor);
  if (
    left < 0 ||
    top < 0 ||
    right > image.width ||
    bottom > image.height ||
    left >= right ||
    top >= bottom
  )
    return null;
  const rect = [left, top, right, bottom];
  const region = crop(image, rect);
  const { width, height } = region;
  const scale = [MODEL_WIDTH / width, MODEL_HEIGHT / height];
  const relative = data.map((point) => subtract(point, [left, top]));
  const anchors = relative.map((point) => point.map((value, c) => value * scale[c]));
  if (index === 1) for (const anchor of anchors) anchor[0] = MODEL_WIDTH - 1 - anchor[0];
  const tiles = resize(region.data, width, height, 3, MODEL_WIDTH, MODEL_HEIGHT);
  const input = new Float32Array(tiles.length),
    distances = new Float32Array(MODEL_WIDTH * MODEL_HEIGHT * 14);
  for (let i = 0; i < MODEL_WIDTH * MODEL_HEIGHT; i++) {
    const x = grid[2 * i],
      y = grid[2 * i + 1];
    const source = y * MODEL_WIDTH + (index === 1 ? MODEL_WIDTH - 1 - x : x);
    for (let c = 0; c < 3; c++) input[3 * i + c] = tiles[3 * source + c] / 255;
    for (let a = 0; a < 7; a++) {
      distances[14 * i + 2 * a] = x - Math.trunc(anchors[a][0]);
      distances[14 * i + 2 * a + 1] = y - Math.trunc(anchors[a][1]);
    }
  }
  const modelImage = new ort.Tensor('float32', input, [1, MODEL_HEIGHT, MODEL_WIDTH, 3]);
  const modelAnchors = new ort.Tensor('float32', distances, [1, MODEL_HEIGHT, MODEL_WIDTH, 14]);
  const pixels = pixelGrid(width, height);
  const mask = polygonMask(
    width,
    height,
    eye.outline.map((point) => subtract(point, [left, top]))
  );
  const aperture = distanceTransform(mask, width, height);
  const apertureTop = new Int32Array(width).fill(height),
    apertureBottom = new Int32Array(width).fill(-1);
  for (let i = 0; i < mask.length; i++)
    if (mask[i]) {
      const x = i % width,
        y = Math.floor(i / width);
      apertureTop[x] = Math.min(apertureTop[x], y);
      apertureBottom[x] = y;
    }
  const available = Array.from(apertureBottom.keys()).filter((x) => apertureBottom[x] >= 0);
  const iris = relative[6];
  const originalDistance = irisDistances(pixels, iris, eye.profile);
  return {
    left,
    top,
    region,
    mask,
    aperture,
    apertureTop,
    apertureBottom,
    available,
    pixels,
    scale,
    index,
    iris,
    radius: eye.radius,
    profile: eye.profile,
    eyeWidth: Math.hypot(...subtract(data[0], data[3])),
    globe: [
      (relative[0][0] + relative[3][0]) / 2,
      (relative[0][1] + relative[3][1]) / 2 - 0.035 * Math.hypot(...subtract(data[0], data[3])),
    ],
    background: crop(backing, rect).data,
    lidAlpha: crop(lidAlpha, rect, 1).data,
    originalDistance,
    ...irisMatte(region, aperture, originalDistance, eye.radius),
    modelImage,
    modelAnchors,
  };
}

function irisTarget(pixels, flow, center, shift, offset, eyeWidth) {
  const expected = add(center, shift);
  const cost = new Float32Array(flow.length / 2);
  let minimum = Infinity;
  for (let i = 0; i < cost.length; i++) {
    const x = pixels[2 * i],
      y = pixels[2 * i + 1];
    cost[i] =
      (x + flow[2 * i] - center[0]) ** 2 +
      (y + flow[2 * i + 1] - center[1]) ** 2 +
      0.18 * ((x - expected[0]) ** 2 + (y - expected[1]) ** 2);
    minimum = Math.min(minimum, cost[i]);
  }
  let x = 0,
    y = 0,
    total = 0;
  for (let i = 0; i < cost.length; i++) {
    const w = Math.exp(-(cost[i] - minimum) / 1.8);
    x += w * pixels[2 * i];
    y += w * pixels[2 * i + 1];
    total += w;
  }
  const learned = [(0.7 * x) / total + 0.3 * expected[0], (0.7 * y) / total + 0.3 * expected[1]];
  const direct = smooth((Math.hypot(...offset) / eyeWidth - 0.09) / 0.09);
  return learned.map((value, c) => value + direct * (center[c] + offset[c] - value));
}

const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

function sphereMap(pixels, globe, radius, source, target) {
  const src = subtract(source, globe).map((v) => v / radius),
    dst = subtract(target, globe).map((v) => v / radius);
  const srcLength = dot(src, src),
    dstLength = dot(dst, dst);
  const delta = subtract(source, target);
  if (Math.max(srcLength, dstLength) >= 0.8 ** 2) return pixels.map((v, i) => v + delta[i % 2]);
  const sourceNormal = [...src, Math.sqrt(1 - srcLength)],
    targetNormal = [...dst, Math.sqrt(1 - dstLength)];
  const axis = cross(targetNormal, sourceNormal),
    denom = 1 + dot(targetNormal, sourceNormal);
  const coordinates = new Float32Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 2) {
    const x = (pixels[i] - globe[0]) / radius,
      y = (pixels[i + 1] - globe[1]) / radius;
    const length = Math.hypot(x, y),
      normal = [x, y, Math.sqrt(Math.max(0, 1 - length * length))];
    const first = cross(axis, normal),
      second = cross(axis, first);
    const rotated = normal.map((v, c) => v + first[c] + second[c] / denom);
    const visible = clamp((0.97 - length) / 0.17) * clamp(rotated[2] / 0.2);
    for (let c = 0; c < 2; c++) {
      const moved = pixels[i + c] + delta[c];
      coordinates[i + c] = moved + (globe[c] + radius * rotated[c] - moved) * visible;
    }
  }
  return coordinates;
}

async function learnedWarp(eye, offset, session, ort) {
  const { region: { width, height }, scale, index, pixels, iris, eyeWidth } = eye;
  const sign = index === 1 ? -1 : 1;
  const shift = offset.map((v, c) => clamp(v * scale[c] * (c === 0 ? sign : 1), -16, 16));
  const angles = shift.map((v) =>
    degrees(Math.asin(clamp(v / (0.45 * eyeWidth * scale[0]), -0.9, 0.9)))
  );
  const control = new ort.Tensor(
    'float32',
    Float32Array.of(
      -clamp(angles[1] / 20, -1, 1),
      clamp(angles[0] / 20, -1, 1),
      shift[0] / 16,
      shift[1] / 16
    ),
    [1, 4]
  );
  const result = await session.run({
    'eye:0': eye.modelImage,
    'anchors:0': eye.modelAnchors,
    'angle:0': control,
  });
  const tensor = result[session.outputNames[0]];
  const samples = tensor.data;
  const tileFlow = new Float32Array(samples.length);
  for (let i = 0; i < samples.length / 2; i++) {
    const x = grid[2 * i],
      y = grid[2 * i + 1];
    const sx = index === 1 ? MODEL_WIDTH - 1 - x : x;
    const k = 2 * (y * MODEL_WIDTH + sx);
    tileFlow[2 * i] = sign * ((samples[k] + 1) * 48 - 0.5 - sx);
    tileFlow[2 * i + 1] = (samples[k + 1] + 1) * 36 - 0.5 - y;
  }
  tensor.dispose();
  control.dispose();
  const flow = resize(tileFlow, MODEL_WIDTH, MODEL_HEIGHT, 2, width, height).map(
    (v, i) => v / scale[i % 2]
  );
  return {
    target: irisTarget(pixels, flow, iris, [(sign * shift[0]) / scale[0], shift[1] / scale[1]], offset, eyeWidth),
    coordinates: pixels.map((v, i) => v + flow[i]),
  };
}

export async function eyeLayers(eye, offset, session, ort) {
  if (!eye || Math.hypot(...offset) < 0.45) return null;
  const { region, pixels, aperture, iris, radius, eyeWidth } = eye;
  const { data, width, height } = region;
  const learned = session ? await learnedWarp(eye, offset, session, ort) : null;
  const target = learned?.target ?? add(iris, offset);
  const surface = sphereMap(pixels, eye.globe, 0.43 * eyeWidth, iris, target);
  const learnedMap = learned?.coordinates ?? surface;
  if (radius < 3 || radius >= width / 3) {
    const strength = blur(dilate(eye.mask, width, height, true), width, height, 1, 1.1);
    const coords = pixels.map((v, i) => v + ((learnedMap[i] - v) * strength[i >> 1]) / 255);
    return { eye, quickResult: remap(data, width, height, 3, coords, width, height, 'cubic') };
  }
  const irisDistance = irisDistances(surface, iris, eye.profile);
  const sourceOpening = remap(aperture, width, height, 1, surface);
  const learnedOpening = learned ? remap(aperture, width, height, 1, learnedMap) : sourceOpening;
  const oldOrLid = learnedOpening.map((v, i) => {
    const learnedDistance = Math.hypot(
      learnedMap[2 * i] - iris[0],
      learnedMap[2 * i + 1] - iris[1]
    );
    return Math.max(
      1 -
        smooth(
          (Math.min(eye.originalDistance[i], learnedDistance) - 0.95 * radius) /
            Math.max(1, 0.28 * radius)
        ),
      1 - smooth((v - 0.6) / 1.4)
    );
  });
  const irisCoverage = irisDistance.map(
    (r, i) => smooth((1.6 * radius - r) / (0.5 * radius)) * smooth((sourceOpening[i] - 0.65) / 1.35)
  );
  const irisMatte = remap(eye.matte, width, height, 1, surface, width, height, 'linear', false);
  const premultiplied = Float32Array.from(eye.colors, (v, i) => v * eye.matte[(i / 3) | 0]);
  const irisColors = remap(
    premultiplied,
    width,
    height,
    3,
    surface,
    width,
    height,
    'linear',
    false
  );
  for (let k = 0; k < irisColors.length; k++)
    irisColors[k] /= Math.max(irisMatte[(k / 3) | 0], 1e-6);
  const vertical = target[1] - iris[1];
  let lift = 0;
  if (eye.available.length >= 14) {
    const column = clamp(Math.round(target[0]), eye.available[0], eye.available.at(-1));
    const opening = smooth(
      ((eye.apertureBottom[column] - eye.apertureTop[column]) / eyeWidth - 0.195) / 0.084
    );
    const occlusion = smooth(
      (eye.apertureTop[column] + 0.88 * radius - target[1]) / Math.max(1, 0.48 * radius)
    );
    const correction = smooth((Math.abs(vertical) - 0.45) / Math.max(1, 0.029 * eyeWidth));
    lift = Math.min(3, 0.047 * eyeWidth) * opening * occlusion * correction;
  }
  return {
    eye,
    irisDistance,
    sourceOpening,
    learnedOpening,
    oldOrLid,
    irisCoverage,
    irisColors,
    irisMatte,
    lift,
    vertical,
    sphere: remap(data, width, height, 3, surface, width, height, 'cubic'),
    learned: remap(data, width, height, 3, learnedMap, width, height, 'cubic'),
  };
}

function softenRim(rendered, distance, radius, clearance, width, height) {
  const opacity = distance.map(
    (d, i) =>
      0.82 * (1 - smooth((Math.abs(d - radius) - 0.55) / 2.15)) * smooth((clearance[i] - 1.8) / 1.7)
  );
  const [filtered] = averageVisible(
    rendered,
    clearance.map((v) => (v > 1.05 ? 1 : 0)),
    width,
    height,
    clamp(0.5 + 0.02 * radius, 0.65, 0.88)
  );
  return composite(rendered, filtered, opacity);
}

function repairSclera(rendered, layer, aperture) {
  const { eye, sphere, sourceOpening, irisDistance, oldOrLid } = layer;
  const { radius, region } = eye;
  const { width, height } = region;
  const inside = aperture.map((v) => smooth((v - 0.91) / 1.7));
  const outside = irisDistance.map((v) => smooth((v - radius - 0.75) / Math.max(1, 0.15 * radius)));
  const repair = inside.map((v, i) => v * outside[i] * oldOrLid[i]);
  if (!repair.some((v) => v > 0.01)) return rendered;
  const visible = sourceOpening.map((v) => smooth((v - 1.5) / 1.4));
  const valid = inside.map((v, i) => v * outside[i] * visible[i]);
  const [near, support] = averageVisible(sphere, valid, width, height, clamp(0.37 * radius, 2, 5));
  const replacement = composite(near, sphere, visible);
  const oldLight = gray(rendered, width, height),
    newLight = gray(replacement, width, height);
  return composite(
    rendered,
    replacement,
    repair.map(
      (v, i) =>
        v *
        (visible[i] + (1 - visible[i]) * 0.72 * smooth((support[i] - 0.035) / 0.14)) *
        smooth((Math.abs(newLight[i] - oldLight[i]) - 4) / 21)
    )
  );
}

function renderLayers(layer, lift) {
  if (layer.quickResult) return layer.quickResult;
  const {
    eye,
    irisDistance,
    sourceOpening,
    irisCoverage,
    irisColors,
    irisMatte,
    sphere,
    learnedOpening,
  } = layer;
  const { region, aperture: originalAperture, pixels, radius } = eye;
  const { width, height } = region;
  let aperture = originalAperture,
    skin = region.data,
    learned = layer.learned;
  if (lift >= 0.025) {
    const coordinates = new Float32Array(pixels);
    const first = eye.available[0],
      last = eye.available.at(-1);
    const lifts = Array.from({ length: width }, (_, x) =>
      eye.apertureBottom[x] >= 0
        ? lift * Math.max(0, Math.sin(Math.PI * clamp((x - first) / (last - first)))) ** 1.35
        : 0
    );
    for (let i = 0; i < aperture.length; i++) {
      const x = i % width,
        y = pixels[2 * i + 1],
        top = eye.apertureTop[x],
        bottom = eye.apertureBottom[x],
        l = lifts[x];
      const height = Math.max(bottom - top, 1),
        raised = top - l;
      const above = smooth(1 - (raised - y) / Math.max(7, 0.48 * height));
      const below = clamp((bottom - y) / (height + l));
      coordinates[2 * i + 1] += l * (y < raised ? above : below);
    }
    aperture = remap(aperture, width, height, 1, coordinates);
    skin = remap(skin, width, height, 3, coordinates, width, height, 'cubic');
    learned = composite(
      learned,
      skin,
      learnedOpening.map((v) => 1 - smooth((v - 0.8) / 1.3))
    );
  }
  let rendered = composite(
    skin,
    composite(learned, sphere, irisCoverage),
    aperture.map((v) => smooth(v / 2.2))
  );
  const clearance = aperture.map((v, i) => Math.min(v, sourceOpening[i]));
  rendered = softenRim(rendered, irisDistance, radius, clearance, width, height);
  rendered = repairSclera(
    rendered,
    layer,
    aperture.map((v, i) => Math.min(v, originalAperture[i]))
  );

  const silhouette = irisDistance.map((value, i) => {
    const x = i % width,
      y = (i / width) | 0;
    const dx =
      (irisDistance[i + (x < width - 1 ? 1 : 0)] - irisDistance[i - (x > 0 ? 1 : 0)]) /
      (x > 0 && x < width - 1 ? 2 : 1);
    const dy =
      (irisDistance[i + (y < height - 1 ? width : 0)] - irisDistance[i - (y > 0 ? width : 0)]) /
      (y > 0 && y < height - 1 ? 2 : 1);
    return smooth(0.5 + (radius + 0.4 - value) / clamp(Math.hypot(dx, dy), 0.6, 1.45) / 1.45);
  });
  const coverage = blur(
    silhouette.map(
      (v, i) => v - 0.55 * smooth((sourceOpening[i] - 1.3) / 1.5) * Math.max(v - irisMatte[i], 0)
    ),
    width,
    height,
    1,
    0.68
  );
  const detail = irisMatte.map((v) => smooth((v - 0.22) / 0.6));
  const weights = detail.map((v, i) => v * silhouette[i]);
  const sigma = clamp(radius * 0.29, 2, 5);
  const [near, support] = averageVisible(irisColors, weights, width, height, sigma);
  const [broad, available] = averageVisible(irisColors, weights, width, height, 2.4 * sigma);
  const estimate = composite(
    broad,
    near,
    support.map((v) => smooth((v - 0.008) / 0.12))
  );
  const fill = composite(
    rendered,
    estimate,
    available.map((v) => smooth((v - 0.001) / 0.032))
  );
  const iris = composite(fill, irisColors, detail);
  return composite(
    eye.background,
    iris,
    coverage.map((v, i) => v * eye.lidAlpha[i])
  );
}

export function finishEyes(layers) {
  const lifts = layers.map(() => 0);
  if (layers.length === 2 && layers.every((layer) => !layer.quickResult)) {
    const relative = layers.map((layer) => layer.lift / layer.eye.eyeWidth);
    const maximum = Math.min(...relative) + 0.013;
    const [a, b] = layers.map((layer) => layer.vertical);
    const guard =
      a * b < 0
        ? 1 -
          0.55 *
            smooth(
              Math.min(...layers.map((layer) => Math.abs(layer.vertical) / layer.eye.eyeWidth)) /
                0.023
            )
        : 1;
    relative.forEach((v, i) => {
      lifts[i] = Math.min(v, maximum) * guard * layers[i].eye.eyeWidth;
    });
  }
  return layers.map((layer, i) => ({
    data: renderLayers(layer, lifts[i]),
    width: layer.eye.region.width,
    height: layer.eye.region.height,
    left: layer.eye.left,
    top: layer.eye.top,
  }));
}
