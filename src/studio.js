const get = (id) => document.getElementById(id);
const request = window.gazeRequest;
get('sclera').hidden = !new URLSearchParams(window.location.search).has('debug');
const canvas = get('preview');
const ctx = canvas.getContext('2d');
const stage = get('stage');
const pad = get('pad');
const file = get('file');
const examples = document.querySelectorAll('.example-photo');
const photoProgress = {
  models: '正在加载模型和运行库…',
  photo: '正在定位双眼…',
};
const readouts = ['horizontal', 'vertical'];
const gazePresets = {front: '正前方', camera: '镜头'};
let photo = null;
let patch = null;
let uploadVersion = 0;
let revision = 0;
let queued = null;
let drawing = false;
let view = 'result';
let zoomed = false;
let uploading = false;

function status(message, error = false) {
  const element = get('status');
  if (element.textContent !== message) element.textContent = message;
  element.classList.toggle('error', error);
}

function draw(target, left, top, layer) {
  target.drawImage(photo.image, -left, -top);
  if (layer) target.drawImage(layer.image, layer.left - left, layer.top - top);
}

function paint() {
  if (!photo) return;
  const sclera = view === 'sclera';
  const original = view === 'original';
  const showEyes = zoomed || sclera;
  const [left, top, right, bottom] = showEyes ? photo.eyes : [0, 0, photo.image.width, photo.image.height];
  if (canvas.width !== right - left || canvas.height !== bottom - top) {
    canvas.width = right - left;
    canvas.height = bottom - top;
  }
  draw(ctx, left, top, sclera ? photo.sclera : original ? null : patch);
  const label = sclera ? '眼白底图' : original ? '原图' : '预览';
  get('view-label').textContent = label;
  canvas.setAttribute('aria-label', label);
  stage.classList.toggle('is-zoomed', showEyes);
  get('zoom').disabled = uploading || sclera;
  get('zoom').setAttribute('aria-pressed', String(zoomed));
  get('zoom').textContent = zoomed ? '查看整图' : '放大眼区';
  get('compare').setAttribute('aria-pressed', String(original));
  get('compare').textContent = original ? '返回预览' : '看原图';
  get('sclera').setAttribute('aria-pressed', String(sclera));
  get('sclera').textContent = sclera ? '返回预览' : '放大底图';
}

async function requireSuccess(response) {
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(details.error || '暂时无法处理，请重试。');
  }
  return response;
}

function showControls(enabled) {
  get('direction').disabled = !enabled;
  get('compare').disabled = !enabled;
  get('sclera').disabled = !enabled;
  get('zoom').disabled = !enabled || view === 'sclera';
  get('download').disabled = !enabled;
}

function setSliders(x, y) {
  [x, y].forEach((value, index) => {
    const name = readouts[index];
    get(name).value = value;
    get(`${name}-value`).value = value > 0 ? `+${value}` : `${value}`;
  });
  pad.style.setProperty('--x', `${50 + .32 * x}%`);
  pad.style.setProperty('--y', `${50 + .32 * y}%`);
}

function reset() {
  revision++;
  queued = null;
  patch?.image.close();
  patch = null;
  view = 'result';
  for (const id of Object.keys(gazePresets)) get(id).setAttribute('aria-pressed', 'false');
  setSliders(...(photo?.gazeOrigin ?? [0, 0]));
  paint();
  get('download').disabled = !photo;
  status('已恢复原图。');
}

async function upload(source) {
  if (!source) return;
  const version = ++uploadVersion;
  revision++;
  queued = null;
  uploading = true;
  showControls(false);
  get('choose').disabled = true;
  get('replace').disabled = true;
  get('example-list').disabled = true;
  get('camera-open').disabled = true;
  get('status').classList.add('is-loading');
  const sample = typeof source === 'string';
  status(sample ? '正在读取示例照片…' : photoProgress.photo);
  try {
    let imageFile = source;
    if (sample) {
      const response = await requireSuccess(await fetch(source));
      imageFile = await response.blob();
    }
    if (version !== uploadVersion) return;
    status(photoProgress.photo);
    const response = await requireSuccess(await request('/api/photo', {
      method: 'POST',
      body: imageFile,
      onProgress: (phase) => {
        if (version === uploadVersion && photoProgress[phase]) status(photoProgress[phase]);
      },
    }));
    const details = await response.json();
    const path = `/photo/${encodeURIComponent(details.photo)}`;
    const images = await Promise.allSettled([path, `${path}/sclera`].map(async (url) => {
      const result = await requireSuccess(await request(url));
      return createImageBitmap(await result.blob());
    }));
    const failure = images.find(({status}) => status === 'rejected');
    if (failure || version !== uploadVersion) {
      for (const result of images) {
        if (result.status === 'fulfilled') result.value.close();
      }
      if (failure) throw failure.reason;
      return;
    }
    const [bitmap, background] = images.map(({value}) => value);
    const [left, top] = details.eye_area;
    photo?.image.close();
    photo?.sclera.image.close();
    photo = {
      id: details.photo, image: bitmap, eyes: details.eye_area, gazeOrigin: details.gaze_origin,
      cameraTarget: details.camera_target, sclera: {image: background, left, top},
    };
    zoomed = false;
    get('front').disabled = !photo.gazeOrigin;
    get('camera').disabled = !photo.cameraTarget;
    get('pad-tip').textContent = photo.gazeOrigin
      ? '上下左右沿面部方向，中心代表面部正前方。'
      : '从原图出发，沿面部方向拖动圆点或用方向键微调。';
    get('dimensions').textContent = `${details.width} × ${details.height}`;
    get('empty').hidden = true;
    get('replace').hidden = false;
    canvas.hidden = false;
    for (const example of examples) {
      example.setAttribute('aria-pressed', String(example.querySelector('img').src === source));
    }
    reset();
    status(photo.gazeOrigin ? '已估计原视线。' : '未能可靠估计原视线，仍可手动调整。');
  } catch (error) {
    if (version === uploadVersion) status(error.message || '读取照片失败。', true);
  } finally {
    if (version === uploadVersion) {
      uploading = false;
      showControls(Boolean(photo));
      get('choose').disabled = false;
      get('replace').disabled = false;
      get('example-list').disabled = false;
      get('camera-open').disabled = false;
      get('status').classList.remove('is-loading');
    }
  }
}

async function drawLatest() {
  if (drawing) return;
  drawing = true;
  while (queued) {
    const command = queued;
    queued = null;
    try {
      const response = await requireSuccess(await request('/api/edit', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(command),
      }));
      const bitmap = await createImageBitmap(await response.blob());
      if (command.revision !== revision || photo?.id !== command.photo) {
        bitmap.close();
        continue;
      }
      patch?.image.close();
      patch = {
        image: bitmap,
        left: Number(response.headers.get('X-Patch-Left')),
        top: Number(response.headers.get('X-Patch-Top')),
      };
      canvas.dataset.renderMs = response.headers.get('X-Render-Ms');
      paint();
      const preset = gazePresets[command.mode];
      if (preset && response.headers.get('X-Adjusted') === '0') {
        status(`看${preset}的调整幅度很小，仍可手动调整。`);
      } else {
        status(preset ? `已应用${preset}方向。` : '已调整视线。');
      }
      get('download').disabled = false;
    } catch (error) {
      if (command.revision === revision) {
        status(error.message || '预览失败。', true);
        get('download').disabled = false;
      }
    }
  }
  drawing = false;
}

function requestEdit(mode, x = 0, y = 0) {
  if (!photo || uploading) return;
  view = 'result';
  for (const id of Object.keys(gazePresets)) get(id).setAttribute('aria-pressed', String(mode === id));
  paint();
  get('download').disabled = true;
  queued = {photo: photo.id, mode, x: x / 100, y: y / 100, revision: ++revision};
  void drawLatest();
}

function move(x, y) {
  const clamp = (value) => Math.max(-100, Math.min(100, Math.round(value)));
  x = clamp(x);
  y = clamp(y);
  setSliders(x, y);
  const [originalX, originalY] = photo.gazeOrigin ?? [0, 0];
  if (x === originalX && y === originalY) reset();
  else requestEdit('manual', x, y);
}

function drag(event) {
  const rect = pad.getBoundingClientRect();
  move(((event.clientX - rect.left) / rect.width - .5) / .0032,
       ((event.clientY - rect.top) / rect.height - .5) / .0032);
}

pad.addEventListener('pointerdown', (event) => {
  if (!photo || uploading || event.button !== 0) return;
  pad.setPointerCapture(event.pointerId);
  drag(event);
});
pad.addEventListener('pointermove', (event) => {
  if (pad.hasPointerCapture(event.pointerId) && !uploading) drag(event);
});
pad.addEventListener('keydown', (event) => {
  const delta = {ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, -5], ArrowDown: [0, 5]}[event.key];
  if (event.key === 'Home') {
    event.preventDefault();
    reset();
  } else if (delta) {
    event.preventDefault();
    move(Number(get('horizontal').value) + delta[0], Number(get('vertical').value) + delta[1]);
  }
});
for (const name of readouts) {
  get(name).addEventListener('input', () => move(Number(get('horizontal').value), Number(get('vertical').value)));
}

for (const id of ['choose', 'replace']) get(id).addEventListener('click', () => file.click());
for (const example of examples) {
  example.addEventListener('click', () => void upload(example.querySelector('img').src));
}
file.addEventListener('change', () => {
  void upload(file.files[0]);
  file.value = '';
});
stage.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer.types.includes('Files')) stage.classList.add('is-over');
});
stage.addEventListener('dragleave', (event) => {
  if (!stage.contains(event.relatedTarget)) stage.classList.remove('is-over');
});
stage.addEventListener('drop', (event) => {
  event.preventDefault();
  stage.classList.remove('is-over');
  void upload(event.dataTransfer.files[0]);
});
get('front').addEventListener('click', () => {
  setSliders(0, 0);
  requestEdit('front');
});
get('camera').addEventListener('click', () => {
  setSliders(...photo.cameraTarget);
  requestEdit('camera');
});
get('reset').addEventListener('click', reset);
for (const [button, mode] of [['compare', 'original'], ['sclera', 'sclera']]) {
  get(button).addEventListener('click', () => {
    view = view === mode ? 'result' : mode;
    paint();
  });
}
get('zoom').addEventListener('click', () => {
  zoomed = !zoomed;
  paint();
});
const cameraDialog = get('camera-dialog');
const cameraPreview = get('camera-preview');
const cameraCapture = get('camera-capture');
let cameraAttempt = 0;

function cameraMessage(text, error = false) {
  const message = get('camera-status');
  message.textContent = text;
  message.classList.toggle('error', error);
}

function stopCamera() {
  cameraAttempt++;
  cameraPreview.srcObject?.getTracks().forEach((track) => track.stop());
  cameraPreview.srcObject = null;
  cameraCapture.disabled = true;
}

function closeCamera() {
  stopCamera();
  cameraDialog.close();
}

get('camera-open').addEventListener('click', async () => {
  const attempt = ++cameraAttempt;
  cameraDialog.showModal();
  cameraMessage('正在启动摄像头…');
  if (!navigator.mediaDevices?.getUserMedia) {
    cameraMessage('此页面无法访问摄像头。请使用支持摄像头的浏览器通过 HTTPS 打开。', true);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 960 } },
    });
    if (attempt !== cameraAttempt) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    cameraPreview.srcObject = stream;
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (attempt !== cameraAttempt) return;
      stopCamera();
      cameraMessage('摄像头已断开。请关闭弹窗后重试。', true);
    });
    await cameraPreview.play();
    if (attempt !== cameraAttempt) return;
    cameraCapture.disabled = false;
    cameraMessage('请让脸正对摄像头。');
  } catch (error) {
    if (attempt !== cameraAttempt) return;
    stopCamera();
    const messages = {
      NotAllowedError: '摄像头权限未开启。请在浏览器的站点设置中允许使用摄像头。',
      NotFoundError: '未找到可用的摄像头。',
      NotReadableError: '无法读取摄像头。请检查摄像头是否被其他应用占用。',
    };
    cameraMessage(messages[error.name] ?? '无法启动摄像头。请关闭弹窗后重试。', true);
  }
});

get('camera-close').addEventListener('click', closeCamera);
cameraDialog.addEventListener('cancel', stopCamera);
window.addEventListener('pagehide', () => {
  if (cameraDialog.open) closeCamera();
});

cameraCapture.addEventListener('click', () => {
  if (cameraPreview.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const frame = document.createElement('canvas');
  const { videoWidth, videoHeight } = cameraPreview;
  const scale = Math.min(1, 1280 / Math.max(videoWidth, videoHeight));
  frame.width = Math.round(videoWidth * scale);
  frame.height = Math.round(videoHeight * scale);
  frame.getContext('2d').drawImage(cameraPreview, 0, 0, frame.width, frame.height);
  cameraCapture.disabled = true;
  const attempt = cameraAttempt;
  frame.toBlob((blob) => {
    if (attempt !== cameraAttempt) return;
    if (!blob) {
      cameraCapture.disabled = false;
      cameraMessage('拍照失败，请再试一次。', true);
      return;
    }
    closeCamera();
    void upload(blob);
  }, 'image/png');
});

get('download').addEventListener('click', () => {
  const exported = document.createElement('canvas');
  exported.width = photo.image.width;
  exported.height = photo.image.height;
  draw(exported.getContext('2d'), 0, 0, patch);
  exported.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gaze-photo.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
});
