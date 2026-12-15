(() => {
  const entry = new URL(document.currentScript.src);
  const workerUrl = new URL('./worker.js', entry);
  workerUrl.search = entry.search;
  const worker = new Worker(workerUrl);
  const requests = new Map();
  let sequence = 0;
  let workerError;
  worker.addEventListener('message', ({ data }) => {
    const request = requests.get(data.id);
    if (!request) return;
    if (data.progress) {
      request.onProgress?.(data.progress);
      return;
    }
    requests.delete(data.id);
    request.resolve(new Response(data.body, { status: data.status, headers: data.headers }));
  });
  worker.addEventListener('error', () => {
    workerError = new Error('浏览器处理模块启动失败，请刷新页面重试。');
    for (const request of requests.values()) request.reject(workerError);
    requests.clear();
  });
  window.gazeRequest = (path, options = {}) =>
    new Promise((resolve, reject) => {
      if (workerError) {
        reject(workerError);
        return;
      }
      const id = ++sequence;
      worker.postMessage({ id, path, method: options.method ?? 'GET', body: options.body });
      requests.set(id, { resolve, reject, onProgress: options.onProgress });
    });
})();
