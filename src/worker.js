let pendingStudio;

function initializeStudio() {
  if (!pendingStudio)
    pendingStudio = loadStudio().catch((error) => {
      pendingStudio = undefined;
      throw error;
    });
  return pendingStudio;
}

async function loadStudio() {
  const [{ FaceLandmarker, FilesetResolver }, ort, { useOpenCV }, { BrowserPhotoStudio }, { warpModel }] =
    await Promise.all([
      import('./vendor/mediapipe/vision_bundle.mjs'),
      import('./vendor/ort/ort.wasm.min.mjs'),
      import('./raster.mjs'),
      import('./studio.mjs'),
      import('./model-assets.mjs' + self.location.search),
    ]);
  importScripts('./vendor/opencv/opencv.js');
  const cvReady = new Promise((resolve) =>
    self.cv.then((runtime) => {
      useOpenCV(runtime);
      resolve();
    })
  );
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = new URL('./vendor/ort/', self.location.href).href;
  const detectorReady = FilesetResolver.forVisionTasks('./vendor/mediapipe/wasm').then((vision) =>
    FaceLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: './models/face_landmarker.task', delegate: 'CPU' },
      runningMode: 'IMAGE',
      numFaces: 2,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    })
  );
  const options = { executionProviders: ['wasm'] };
  const [detector, gaze, warp] = await Promise.all([
    detectorReady,
    ort.InferenceSession.create('./models/gaze-estimation.onnx', options),
    warpModel ? ort.InferenceSession.create(warpModel, options) : null,
    cvReady,
  ]);
  return new BrowserPhotoStudio(detector, gaze, warp, ort);
}

async function handle({ id, path, method, body }) {
  const loadingModels = !pendingStudio;
  if (loadingModels) self.postMessage({ id, progress: 'models' });
  const studio = await initializeStudio();
  if (method === 'POST' && path === '/api/photo') {
    if (loadingModels) self.postMessage({ id, progress: 'photo' });
    return {
      status: 201,
      body: JSON.stringify(await studio.add(body)),
      headers: { 'Content-Type': 'application/json' },
    };
  }
  if (method === 'POST' && path === '/api/edit') {
    return { status: 200, ...(await studio.edit(JSON.parse(body))) };
  }
  const match = path.match(/^\/photo\/([^/]+)(\/sclera)?$/);
  if (method === 'GET' && match) {
    const photo = studio.photo(decodeURIComponent(match[1]));
    return { status: 200, body: match[2] ? photo.backing : photo.original };
  }
  return { status: 404, body: JSON.stringify({ error: '没有这个页面。' }) };
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      self.postMessage({ id: data.id, ...(await handle(data)) });
    } catch (error) {
      if (!error.status) console.error(error);
      self.postMessage({
        id: data.id,
        status: error.status ?? 500,
        body: JSON.stringify({
          error: error.status ? error.message : '浏览器眼区处理失败，请刷新页面或换一张照片重试。',
        }),
      });
    }
  });
};
