let cv;

export function useOpenCV(runtime) {
  cv = runtime;
}

export const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
export function smooth(value) {
  const x = clamp(value);
  return x * x * (3 - 2 * x);
}
export const subtract = (a, b) => a.map((value, i) => value - b[i]);
export const add = (a, b) => a.map((value, i) => value + b[i]);
export const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

export function percentile(values, fraction) {
  values.sort((a, b) => a - b);
  const index = (values.length - 1) * fraction;
  const left = Math.floor(index);
  return values[left] + (values[Math.ceil(index)] - values[left]) * (index - left);
}

export function fit(samples, values, weights, penalty, prior = null) {
  const count = penalty.length;
  const channels = values[0].length;
  const lhs = Array.from({ length: count }, () => new Float64Array(count));
  const rhs = Array.from({ length: count }, () => new Float64Array(channels));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < count; i++) {
    lhs[i][i] = weightSum * penalty[i];
    if (prior) for (let c = 0; c < channels; c++) rhs[i][c] = lhs[i][i] * prior[i][c];
  }
  for (let p = 0; p < samples.length; p++) {
    for (let i = 0; i < count; i++) {
      const wi = weights[p] * samples[p][i];
      for (let j = 0; j < count; j++) lhs[i][j] += wi * samples[p][j];
      for (let c = 0; c < channels; c++) rhs[i][c] += wi * values[p][c];
    }
  }
  // The regularized normal equations are symmetric positive definite.
  for (let i = 0; i < count; i++) {
    const diagonal = lhs[i][i];
    for (let j = i; j < count; j++) lhs[i][j] /= diagonal;
    for (let c = 0; c < channels; c++) rhs[i][c] /= diagonal;
    for (let k = 0; k < count; k++) {
      if (k === i) continue;
      const scale = lhs[k][i];
      for (let j = i; j < count; j++) lhs[k][j] -= scale * lhs[i][j];
      for (let c = 0; c < channels; c++) rhs[k][c] -= scale * rhs[i][c];
    }
  }
  return Array.from({ length: channels }, (_, c) => rhs.map((row) => row[c]));
}

function matrix(data, width, height, channels) {
  const type = data instanceof Uint8Array ? cv[`CV_8UC${channels}`] : cv[`CV_32FC${channels}`];
  const mat = new cv.Mat(height, width, type);
  (data instanceof Uint8Array ? mat.data : mat.data32F).set(data);
  return mat;
}

function transform(data, width, height, channels, operation) {
  const src = matrix(data, width, height, channels);
  const dst = new cv.Mat();
  try {
    operation(src, dst);
    return dst.depth() === cv.CV_8U ? new Uint8Array(dst.data) : new Float32Array(dst.data32F);
  } finally {
    src.delete();
    dst.delete();
  }
}

function interpolation(name) {
  return cv[`INTER_${name.toUpperCase()}`];
}

export function resize(data, width, height, channels, newWidth, newHeight, method = 'linear') {
  return transform(data, width, height, channels, (src, dst) => {
    cv.resize(src, dst, new cv.Size(newWidth, newHeight), 0, 0, interpolation(method));
  });
}

export function gray(data, width, height) {
  return transform(data, width, height, 3, (src, dst) => cv.cvtColor(src, dst, cv.COLOR_BGR2GRAY));
}

export function blur(data, width, height, channels, sigma, kernel = 0) {
  return transform(data, width, height, channels, (src, dst) => {
    cv.GaussianBlur(src, dst, new cv.Size(kernel, kernel), sigma, 0, cv.BORDER_DEFAULT);
  });
}

export function remap(
  data,
  width,
  height,
  channels,
  coordinates,
  newWidth = width,
  newHeight = height,
  method = 'linear',
  replicate = true
) {
  const map = matrix(coordinates, newWidth, newHeight, 2);
  const empty = new cv.Mat();
  try {
    return transform(data, width, height, channels, (src, dst) => {
      cv.remap(
        src,
        dst,
        map,
        empty,
        interpolation(method),
        replicate ? cv.BORDER_REPLICATE : cv.BORDER_CONSTANT,
        new cv.Scalar(0)
      );
    });
  } finally {
    map.delete();
    empty.delete();
  }
}

function contourMat(outline) {
  return cv.matFromArray(outline.length, 1, cv.CV_32SC2, outline.flat().map(Math.round));
}

export function polygonMask(width, height, outline) {
  const contour = contourMat(outline);
  const polygons = new cv.MatVector();
  const mask = cv.Mat.zeros(height, width, cv.CV_8UC1);
  try {
    polygons.push_back(contour);
    cv.fillPoly(mask, polygons, new cv.Scalar(255));
    return new Uint8Array(mask.data);
  } finally {
    mask.delete();
    polygons.delete();
    contour.delete();
  }
}

export function polygonDistance(outline, point) {
  const contour = cv.matFromArray(outline.length, 1, cv.CV_32FC2, outline.flat());
  try {
    return cv.pointPolygonTest(contour, new cv.Point(...point), true);
  } finally {
    contour.delete();
  }
}

export function distanceTransform(mask, width, height, kernel = 3) {
  return transform(mask, width, height, 1, (src, dst) =>
    cv.distanceTransform(src, dst, cv.DIST_L2, kernel)
  );
}

export function dilate(data, width, height, ellipse = false) {
  const kernel = cv.getStructuringElement(
    ellipse ? cv.MORPH_ELLIPSE : cv.MORPH_RECT,
    new cv.Size(ellipse ? 5 : 3, ellipse ? 5 : 3)
  );
  try {
    return transform(data, width, height, 1, (src, dst) => cv.dilate(src, dst, kernel));
  } finally {
    kernel.delete();
  }
}

export function crop(image, [left, top, right, bottom], channels = 3) {
  const width = right - left;
  const height = bottom - top;
  const data = new image.data.constructor(width * height * channels);
  for (let y = 0; y < height; y++) {
    const offset = ((top + y) * image.width + left) * channels;
    data.set(image.data.subarray(offset, offset + width * channels), y * width * channels);
  }
  return { data, width, height };
}

export function paste(image, patch, left, top, channels = 3) {
  for (let y = 0; y < patch.height; y++) {
    const start = y * patch.width * channels;
    image.data.set(
      patch.data.subarray(start, start + patch.width * channels),
      ((top + y) * image.width + left) * channels
    );
  }
}

export function composite(background, foreground, opacity) {
  return Uint8Array.from(background, (value, k) =>
    Math.round(
      value * (1 - opacity[Math.floor(k / 3)]) + foreground[k] * opacity[Math.floor(k / 3)]
    )
  );
}

export function averageVisible(data, weights, width, height, sigma) {
  const support = blur(weights, width, height, 1, sigma);
  const weighted = Float32Array.from(data, (value, k) => value * weights[Math.floor(k / 3)]);
  const colors = blur(weighted, width, height, 3, sigma);
  for (let k = 0; k < colors.length; k++) colors[k] /= Math.max(support[Math.floor(k / 3)], 1e-6);
  return [colors, support];
}
