import {
  add,
  clamp,
  crop,
  distanceTransform,
  dot,
  paste,
  percentile,
  polygonDistance,
  polygonMask,
  resize,
  subtract,
} from './raster.mjs';
import {
  fitIrisProfile,
  irisDistances,
  irisMatte,
  photoEyelidMaps,
  scleraBacking,
} from './materials.mjs';
import { eyeLayers, finishEyes, pixelGrid, prepareEye } from './redirect.mjs';

const EYES = [
  {
    contour: [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
    iris: 468,
    upper: 159,
    lower: 145,
  },
  {
    contour: [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
    iris: 473,
    upper: 386,
    lower: 374,
  },
];
const DEG = 180 / Math.PI;
const GAZE_RANGE = 40 / DEG;
const MAX_EDGE = 1280;

export class PhotoError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function toBgr(rgba) {
  const data = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    data[j] = rgba[i + 2];
    data[j + 1] = rgba[i + 1];
    data[j + 2] = rgba[i];
  }
  return data;
}

function png(image) {
  const { data, width, height } = image;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
    rgba[j] = data[i + 2];
    rgba[j + 1] = data[i + 1];
    rgba[j + 2] = data[i];
    rgba[j + 3] = 255;
  }
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}

async function decode(file) {
  if (!file?.size || file.size > 16 * 1024 * 1024) throw new PhotoError('请求为空或超过大小限制。');
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const pngHeader = [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => header[i] === value);
  const jpeg = header[0] === 255 && header[1] === 216 && header[2] === 255;
  const text = String.fromCharCode(...header);
  const webp = text.startsWith('RIFF') && text.endsWith('WEBP');
  if (!pngHeader && !jpeg && !webp) throw new PhotoError('请选择 JPEG、PNG 或 WebP 图片。');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new PhotoError('无法读取这张图片。请试试 JPEG、PNG 或 WebP。');
  }
  try {
    if (bitmap.width * bitmap.height > 24_000_000)
      throw new PhotoError('图片超过 2400 万像素，请缩小后重试。');
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale)),
      height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height),
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    return {
      canvas,
      image: { data: toBgr(ctx.getImageData(0, 0, width, height).data), width, height },
    };
  } finally {
    bitmap.close();
  }
}

function locateEyes(points) {
  return EYES.map(({ contour, iris, upper, lower }) => {
    const outline = contour.map((index) => points[index]);
    const axis = subtract(outline[8], outline[0]),
      width = Math.hypot(...axis);
    const opening =
      Math.abs(dot(subtract(points[lower], points[upper]), [-axis[1], axis[0]])) / width;
    if (width < 14 || opening / width < 0.14 || polygonDistance(outline, points[iris]) <= 0)
      throw new PhotoError('双眼未能清楚定位。请使用眼睛睁开、面部更清晰的照片。');
    return {
      outline,
      width,
      iris,
      radius: percentile(
        points
          .slice(iris + 1, iris + 5)
          .map((point) => Math.hypot(...subtract(point, points[iris]))),
        0.5
      ),
    };
  });
}

function eyeAxis(eyes) {
  const [first, second] = eyes.map((eye) =>
    add(eye.outline[0], eye.outline[8]).map((value) => value / 2)
  );
  const across = subtract(second, first),
    length = Math.hypot(...across);
  return length < 1 ? [1, 0] : across.map((value) => value / length);
}

function normalizedRotation(matrix) {
  // The web task exposes a column-major matrix. Work in rows for pose and gaze.
  const raw = [0, 1, 2].map((row) => [0, 1, 2].map((column) => matrix.data[4 * column + row]));
  const z = raw[2].map((v) => v / Math.hypot(...raw[2]));
  const yAxis = raw[1].map((v, i) => v - dot(raw[1], z) * z[i]);
  const y = yAxis.map((v) => v / Math.hypot(...yAxis));
  const x = [y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0]];
  return [x, y, z];
}

async function estimateControls(image, points, eyes, detection, session, ort) {
  const [matrix] = detection.facialTransformationMatrixes;
  const [blendshapes] = detection.faceBlendshapes;
  if (!matrix || !blendshapes) return null;
  const blink = blendshapes.categories.filter(
    (item) => item.categoryName === 'eyeBlinkLeft' || item.categoryName === 'eyeBlinkRight'
  );
  if (!blink.length || Math.max(...blink.map((item) => item.score)) >= 0.45) return null;
  if (
    EYES.some(
      ({ upper, lower }, i) =>
        Math.hypot(...subtract(points[upper], points[lower])) <= 0.16 * eyes[i].width
    )
  )
    return null;
  const rotation = normalizedRotation(matrix);
  const [xRow, yRow, zRow] = rotation;
  const pitch = Math.atan2(zRow[1], zRow[2]) * DEG;
  const yaw = Math.atan2(-zRow[0], Math.hypot(zRow[1], zRow[2])) * DEG;
  const roll = Math.atan2(yRow[0], xRow[0]) * DEG;
  if (!Number.isFinite(yaw + pitch + roll) || Math.abs(yaw) >= 29 || Math.abs(pitch) >= 26)
    return null;
  const eyesTensors = [];
  try {
    for (const eye of eyes) {
      const midpoint = add(eye.outline[0], eye.outline[8]).map((value) => value / 2);
      const radius = 0.9 * eye.width;
      const left = Math.max(0, Math.floor(midpoint[0] - radius)),
        top = Math.max(0, Math.floor(midpoint[1] - radius));
      const right = Math.min(image.width, Math.ceil(midpoint[0] + radius)),
        bottom = Math.min(image.height, Math.ceil(midpoint[1] + radius));
      if (left >= right || top >= bottom) return null;
      const eyeImage = crop(image, [left, top, right, bottom]);
      const rgb = resize(eyeImage.data, eyeImage.width, eyeImage.height, 3, 60, 60, 'cubic');
      const channels = new Float32Array(rgb.length);
      for (let i = 0; i < 3600; i++)
        for (let c = 0; c < 3; c++) channels[c * 3600 + i] = rgb[3 * i + c];
      eyesTensors.push(new ort.Tensor('float32', channels, [1, 3, 60, 60]));
    }
    const pose = new ort.Tensor('float32', Float32Array.of(yaw, pitch, roll), [1, 3]);
    eyesTensors.push(pose);
    const result = await session.run({
      left_eye_image: eyesTensors[0],
      right_eye_image: eyesTensors[1],
      head_pose_angles: pose,
    });
    const tensor = result[session.outputNames[0]];
    const [x, y, z] = tensor.data;
    tensor.dispose();
    const actualYaw = Math.atan2(x, -z),
      actualPitch = Math.atan2(-y, Math.hypot(x, z));
    if (!Number.isFinite(actualYaw + actualPitch) || Math.hypot(actualYaw, actualPitch) * DEG >= 44)
      return null;
    const gaze = [
      Math.sin(actualYaw) * Math.cos(actualPitch),
      -Math.sin(actualPitch),
      Math.cos(actualYaw) * Math.cos(actualPitch),
    ];
    const faceGaze = [0, 1, 2].map((i) =>
      dot(
        gaze,
        rotation.map((row) => row[i])
      )
    );
    const angles = ([dx, dy, dz]) => [Math.atan2(dx, dz), Math.atan2(-dy, Math.hypot(dx, dz))];
    const original = angles(faceGaze),
      camera = angles(zRow);
    const range = Math.max(GAZE_RANGE, ...[...original, ...camera].map(Math.abs));
    return {
      origin: original.map((v) => Math.round((100 * v) / range)),
      camera: camera.map((v) => Math.round((100 * v) / range)),
      range,
    };
  } finally {
    for (const tensor of eyesTensors) tensor.dispose();
  }
}

function displacement(photo, target) {
  let offset;
  if (photo.controls) {
    const { origin, range } = photo.controls;
    offset = target.map(
      (v, i) => (Math.sin(v * range) - Math.sin((origin[i] / 100) * range)) * [0.42, 0.32][i]
    );
  } else offset = [target[0] * 0.15, target[1] * 0.095];
  const region = Math.hypot(offset[0], offset[1] / 0.78);
  if (region > 0.17) {
    const limited = 0.17 - 0.065 * Math.expm1((0.17 - region) / 0.065);
    offset = offset.map((value) => (value * limited) / region);
  }
  const [x, y] = photo.axis;
  const imageOffset = [x * offset[0] - y * offset[1], y * offset[0] + x * offset[1]];
  const requested = photo.eyes.map((eye) => imageOffset.map((v) => v * eye.width));
  let fraction = 1;
  for (let i = 0; i < photo.eyes.length; i++) {
    const eye = photo.eyes[i],
      center = photo.points[eye.iris],
      delta = requested[i];
    const available = polygonDistance(eye.outline, center);
    const margin = Math.max(0, Math.min(available, 0.04 * eye.width));
    const distance = (amount) =>
      polygonDistance(
        eye.outline,
        add(
          center,
          delta.map((v) => v * amount)
        )
      );
    if (distance(fraction) >= margin) continue;
    let low = 0,
      high = fraction;
    for (let step = 0; step < 8; step++) {
      const middle = (low + high) / 2;
      if (distance(middle) >= margin) low = middle;
      else high = middle;
    }
    fraction = low;
  }
  return requested.map((point) => point.map((v) => v * fraction));
}

export class BrowserPhotoStudio {
  constructor(detector, gaze, warp, ort) {
    this.detector = detector;
    this.gaze = gaze;
    this.warp = warp;
    this.ort = ort;
    this.photos = new Map();
  }

  async add(file) {
    const { canvas, image } = await decode(file);
    const result = this.detector.detect(canvas);
    if (result.faceLandmarks.length !== 1)
      throw new PhotoError('请选择只包含一张可识别人脸的照片。');
    const { width, height } = image;
    const global = result.faceLandmarks[0].map(({ x, y }) => [
      Math.fround(x * width),
      Math.fround(y * height),
    ]);
    const detected = locateEyes(global);
    const contour = detected.flatMap((eye) => eye.outline),
      margin = Math.max(...detected.map((eye) => eye.width));
    const left = Math.max(0, Math.floor(Math.min(...contour.map((point) => point[0])) - margin));
    const top = Math.max(0, Math.floor(Math.min(...contour.map((point) => point[1])) - margin));
    const right = Math.min(
      width,
      Math.ceil(Math.max(...contour.map((point) => point[0])) + margin)
    );
    const bottom = Math.min(
      height,
      Math.ceil(Math.max(...contour.map((point) => point[1])) + margin)
    );
    const position = [left, top, right, bottom];
    const pixels = crop(image, position);
    const points = global.map((point) => subtract(point, [left, top]));
    const eyes = detected.map((eye) => ({
      ...eye,
      outline: eye.outline.map((point) => subtract(point, [left, top])),
    }));
    const grid = pixelGrid(pixels.width, pixels.height);
    const sclera = { ...pixels, data: new Uint8Array(pixels.data) };
    const lidAlpha = { ...pixels, data: new Float32Array(pixels.width * pixels.height) };
    for (const eye of eyes) {
      const center = points[eye.iris],
        mask = polygonMask(pixels.width, pixels.height, eye.outline);
      const binary = distanceTransform(mask, pixels.width, pixels.height);
      eye.profile = fitIrisProfile(pixels, binary, center, eye.radius);
      const distance = irisDistances(grid, center, eye.profile);
      const { aperture, alpha } = photoEyelidMaps(pixels.width, pixels.height, eye.outline);
      const { matte } = irisMatte(pixels, aperture, distance, eye.radius);
      const backing = scleraBacking(pixels, aperture, distance, eye.radius, matte, alpha);
      for (let i = 0; i < alpha.length; i++)
        if (alpha[i] > 0) {
          lidAlpha.data[i] = Math.max(lidAlpha.data[i], alpha[i]);
          for (let c = 0; c < 3; c++) sclera.data[3 * i + c] = backing[3 * i + c];
        }
    }
    const controls = await estimateControls(image, global, detected, result, this.gaze, this.ort);
    const cached = eyes.map((eye, i) =>
      prepareEye(pixels, sclera, lidAlpha, points, eye, i, this.ort)
    );
    const id = crypto.randomUUID();
    const [original, backing] = await Promise.all([
      canvas.convertToBlob({ type: 'image/png' }),
      png(sclera),
    ]);
    this.photos.set(id, {
      pixels,
      points,
      eyes,
      axis: eyeAxis(eyes),
      position,
      cached,
      controls,
      original,
      backing,
    });
    if (this.photos.size > 4) {
      const first = this.photos.keys().next().value;
      for (const eye of this.photos.get(first).cached) {
        eye?.modelImage.dispose();
        eye?.modelAnchors.dispose();
      }
      this.photos.delete(first);
    }
    return {
      photo: id,
      width,
      height,
      eye_area: position,
      gaze_origin: controls?.origin ?? null,
      camera_target: controls?.camera ?? null,
    };
  }

  photo(id) {
    const photo = this.photos.get(id);
    if (!photo) throw new PhotoError('照片预览已失效，请重新上传。', 404);
    return photo;
  }

  async edit({ photo: id, mode, x = 0, y = 0 }) {
    if (
      !['manual', 'front', 'camera'].includes(mode) ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.max(Math.abs(x), Math.abs(y)) > 1
    )
      throw new PhotoError('无法读取调整参数或调整超出允许范围。');
    const started = performance.now();
    const photo = this.photo(id);
    this.photos.delete(id);
    this.photos.set(id, photo);
    let target = [x, y];
    if (mode === 'front') target = [0, 0];
    if (mode === 'camera') target = (photo.controls?.camera ?? [0, 0]).map((v) => v / 100);
    const offsets = displacement(photo, target),
      layers = [];
    for (let i = 0; i < photo.cached.length; i++) {
      const layer = await eyeLayers(photo.cached[i], offsets[i], this.warp, this.ort);
      if (layer) layers.push(layer);
    }
    const output = { ...photo.pixels, data: new Uint8Array(photo.pixels.data) };
    for (const patch of finishEyes(layers)) paste(output, patch, patch.left, patch.top);
    const [left, top] = photo.position;
    const body = await png(output);
    return {
      body,
      headers: {
        'X-Patch-Left': String(left),
        'X-Patch-Top': String(top),
        'X-Adjusted': layers.length ? '1' : '0',
        'X-Render-Ms': (performance.now() - started).toFixed(1),
      },
    };
  }
}
