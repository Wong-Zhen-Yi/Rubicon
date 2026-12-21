# three.js for the 3D model viewer

`web/model-3d.js` draws 3D models with [three.js](https://threejs.org) (MIT licence). It is kept in the repository,
in `web/vendor/`, so the viewer works offline and no request ever leaves the server for it:

- `web/vendor/three.js`: three.js and the loaders the viewer uses, bundled and minified from `entry.js`. Their licence
  notices are at the end of the file.
- `web/vendor/draco/`: Google's Draco decoder (Apache 2.0), for glTF files with compressed meshes. It runs as
  WebAssembly in a worker, which is why the server's Content-Security-Policy allows `'wasm-unsafe-eval'` and `blob:`
  workers.
- `web/vendor/three.LICENSE.txt`: three.js's licence.

To update or add a loader, edit `entry.js` (and the version in `build.sh`), then run `scripts/three/build.sh`.
