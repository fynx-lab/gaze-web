# Gaze Web

在浏览器里调整照片中的视线，比较原图、检查眼白底图并下载 PNG。照片和编辑结果在本机的浏览器 Worker 中处理。 [打开 Gaze Web](https://z4none.github.io/gaze-web/)

## 本地启动

需要 Node.js 20 或更新版本。在本目录运行以下命令。

```sh
npm ci
npm run build
npm run preview
```

打开 `http://127.0.0.1:8766/`。网址带 `?debug` 时，照片预览下方会显示「看眼区」。第一次选择照片时，浏览器会加载 WASM 和模型，并从 Google 的模型托管地址读取 MediaPipe Face Landmarker。

## 构建与部署

推送到 `main` 时，GitHub Actions 会构建 `dist/` 并发布到 GitHub Pages。也可将 `dist/` 部署到其他 HTTPS 静态站点。`.mjs` 需要 JavaScript MIME 类型，`.wasm` 需要 `application/wasm`。在站点子路径上访问时请保留结尾斜杠。

公开构建使用球面几何渲染。已有 `models/face_landmarker.task` 和 `models/warp-grid.onnx` 的本地环境仍可用 `npm run build -- --local-models` 加载原有模型。`warp-grid.onnx` 来自上游检查点，上游将确认训练数据的授权作为分发该检查点的前提。[上游发布说明](https://github.com/Toasty360/Gaze-Detection/tree/e4e89b3497828bda0f92d202fcce33b3a3335221#dataset--training)

公开站点使用的视线估计模型及许可见 [模型说明](models/README.md)。
