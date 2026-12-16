# Gaze Web

Gaze Web is a browser-based photo editor for adjusting where a person is looking. You can compare your edit with the original, inspect the eye-white layer, and download the result as a PNG. A Web Worker processes your photos and edits locally in your browser.

[Open Gaze Web](https://fynx-lab.github.io/gaze-web/)

## Run locally

Requires Node.js 20 or later. Run these commands from the repository root.

```sh
npm ci
npm run build
npm run preview
```

Open `http://127.0.0.1:8766/`. Choose a photo, select one of the four samples below the preview, or take a photo with your camera. Camera captures stay in your browser. The first time you select a photo, the editor shows a loading message while it initializes the models and runtime. Add `?debug` to the URL to show the option to enlarge the eye-white layer.

## Build and deploy

Pushes to `main` trigger a GitHub Actions workflow that builds `dist/` and publishes it to GitHub Pages. You can also deploy `dist/` to any HTTPS static host. Serve `.mjs` files with a JavaScript MIME type and `.wasm` files as `application/wasm`. Keep the trailing slash when opening the site at a subpath.

The public build uses spherical geometry to render the eyes. If you already have `models/warp-grid.onnx` locally, run `npm run build -- --local-models` to enable that model. The model comes from an upstream checkpoint whose distribution requires confirmation of the training-data license. [Upstream release notes](https://github.com/Toasty360/Gaze-Detection/tree/e4e89b3497828bda0f92d202fcce33b3a3335221#dataset--training)

See the model documentation for the gaze-estimation model used in the public build and its license. [Model documentation](models/README.md)
