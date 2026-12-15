import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const output = join(root, 'dist');
const staging = join(root, '.dist-build');
const localModels = process.argv.includes('--local-models');

const runtimes = [
  ['onnxruntime-web', 'ort', {
    'dist/ort.wasm.min.mjs': 'ort.wasm.min.mjs',
    'dist/ort-wasm-simd-threaded.mjs': 'ort-wasm-simd-threaded.mjs',
    'dist/ort-wasm-simd-threaded.wasm': 'ort-wasm-simd-threaded.wasm',
  }],
  ['@mediapipe/tasks-vision', 'mediapipe', {
    'vision_bundle.mjs': 'vision_bundle.mjs',
    wasm: 'wasm',
  }],
  ['@techstark/opencv-js', 'opencv', { 'dist/opencv.js': 'opencv.js' }],
];

await rm(staging, { recursive: true, force: true });
await cp(join(root, 'src'), staging, { recursive: true });
for (const sample of ['1.webp', '2.webp', '3.jpg', '4.jpg']) {
  await cp(join(root, sample), join(staging, sample));
}
const publicBuild = process.env.GITHUB_SHA;
if (publicBuild) {
  const index = join(staging, 'index.html');
  const html = await readFile(index, 'utf8');
  const version = encodeURIComponent(publicBuild.slice(0, 12));
  const entries = /\.\/(browser-api\.js|studio\.js|studio\.css)(?=")/g;
  await writeFile(index, html.replace(entries, `./$1?v=${version}`));
}
const models = ['face_landmarker.task', 'gaze-estimation.onnx', 'README.md', 'LICENSE-Apache-2.0.txt'];
if (localModels) models.push('warp-grid.onnx');
await mkdir(join(staging, 'models'));
for (const model of models) {
  await cp(join(root, 'models', model), join(staging, 'models', model));
}
const warpModel = localModels ? './models/warp-grid.onnx' : null;
await writeFile(join(staging, 'model-assets.mjs'), [
  'export const faceModel = "./models/face_landmarker.task";',
  `export const warpModel = ${JSON.stringify(warpModel)};`,
  '',
].join('\n'));

for (const [name, folder, files] of runtimes) {
  const source = join(root, 'node_modules', name);
  const destination = join(staging, 'vendor', folder);
  await mkdir(destination, { recursive: true });
  for (const [from, to] of Object.entries(files)) {
    await cp(join(source, from), join(destination, to), { recursive: true });
  }
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isFile() && (/^(license|notice|thirdparty)/i.test(entry.name) || entry.name === 'package.json')) {
      await cp(join(source, entry.name), join(destination, entry.name));
    }
  }
}

await cp(join(root, 'notices'), join(staging, 'vendor'), { recursive: true });
await rm(output, { recursive: true, force: true });
await rename(staging, output);
console.log(`Built ${output}`);
