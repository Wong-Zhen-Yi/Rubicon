// Zero-dependency client-side WebGL2 video enhancer (CAS, FSR EASU+RCAS, Animation).

export const ENHANCE_MODES = ['off', 'cas', 'fsr', 'anime'];

export const ENHANCE_LABELS = {
  off: 'Off',
  cas: 'Sharpen (CAS)',
  fsr: 'Upscale (FSR)',
  anime: 'Animation',
};

let cachedWebGL2 = null;

/** Whether this browser can create a WebGL2 rendering context. */
export function supportsWebGL2() {
  if (cachedWebGL2 !== null) return cachedWebGL2;
  if (typeof document === 'undefined') {
    cachedWebGL2 = false;
    return false;
  }
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    cachedWebGL2 = Boolean(gl);
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    cachedWebGL2 = false;
  }
  return cachedWebGL2;
}

const VERT_SRC = `#version 300 es
uniform float uFlipY;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vec2 uv = pos * 0.5 + 0.5;
  vUv = vec2(uv.x, mix(uv.y, 1.0 - uv.y, uFlipY));
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// 1-pass AMD FidelityFX Contrast Adaptive Sharpening (CAS).
const CAS_FRAG_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
in vec2 vUv;
out vec4 fragColor;

const float SHARPNESS = 0.5;

void main() {
  vec3 a = texture(uTex, vUv + uTexelSize * vec2(-1.0, -1.0)).rgb;
  vec3 b = texture(uTex, vUv + uTexelSize * vec2( 0.0, -1.0)).rgb;
  vec3 c = texture(uTex, vUv + uTexelSize * vec2( 1.0, -1.0)).rgb;
  vec3 d = texture(uTex, vUv + uTexelSize * vec2(-1.0,  0.0)).rgb;
  vec3 e = texture(uTex, vUv).rgb;
  vec3 f = texture(uTex, vUv + uTexelSize * vec2( 1.0,  0.0)).rgb;
  vec3 g = texture(uTex, vUv + uTexelSize * vec2(-1.0,  1.0)).rgb;
  vec3 h = texture(uTex, vUv + uTexelSize * vec2( 0.0,  1.0)).rgb;
  vec3 i = texture(uTex, vUv + uTexelSize * vec2( 1.0,  1.0)).rgb;

  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mn2 = min(mn, min(min(a, c), min(g, i)));
  mn = (mn + mn2) * 0.5;

  vec3 mx = max(max(max(d, e), max(f, b)), h);
  vec3 mx2 = max(mx, max(max(a, c), max(g, i)));
  mx = (mx + mx2) * 0.5;

  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0);
  amp = sqrt(amp);

  float peak = -1.0 / mix(8.0, 5.0, SHARPNESS);
  vec3 w = amp * peak;
  vec3 color = ((b + d + f + h) * w + e) / (1.0 + 4.0 * w);
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

// FSR Pass 1: Edge-Adaptive Spatial Upsampling (EASU-inspired directional Lanczos2 reconstruction).
const FSR_EASU_FRAG_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform vec2 uTexelSize;
in vec2 vUv;
out vec4 fragColor;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void easuSet(inout vec2 dir, inout float len, vec2 pp, bool biS, bool biT, bool biU, bool biV,
             float lA, float lB, float lC, float lD, float lE) {
  float w = 0.0;
  if (biS) w = (1.0 - pp.x) * (1.0 - pp.y);
  if (biT) w = pp.x * (1.0 - pp.y);
  if (biU) w = (1.0 - pp.x) * pp.y;
  if (biV) w = pp.x * pp.y;

  float dc = lD - lC;
  float cb = lC - lB;
  float lenX = max(abs(dc), abs(cb));
  lenX = lenX > 1e-5 ? 1.0 / lenX : 0.0;
  float dirX = lD - lB;
  dir.x += dirX * w;
  lenX = clamp(abs(dirX) * lenX, 0.0, 1.0);
  lenX *= lenX;
  len += lenX * w;

  float ec = lE - lC;
  float ca = lC - lA;
  float lenY = max(abs(ec), abs(ca));
  lenY = lenY > 1e-5 ? 1.0 / lenY : 0.0;
  float dirY = lE - lA;
  dir.y += dirY * w;
  lenY = clamp(abs(dirY) * lenY, 0.0, 1.0);
  lenY *= lenY;
  len += lenY * w;
}

void easuTap(inout vec3 aC, inout float aW, vec2 off, vec2 dir, vec2 len, float lob, float clp, vec3 c) {
  vec2 v;
  v.x = (off.x * dir.x) + (off.y * dir.y);
  v.y = (off.x * (-dir.y)) + (off.y * dir.x);
  v *= len;
  float d2 = min(dot(v, v), clp);
  float wB = 0.4 * d2 - 1.0;
  float wA = lob * d2 - 1.0;
  wB *= wB;
  wA *= wA;
  wB = (25.0 / 16.0) * wB - (25.0 / 16.0 - 1.0);
  float w = wB * wA;
  aC += c * w;
  aW += w;
}

vec3 fetch(vec2 base, vec2 off) {
  return texture(uTex, (base + off + 0.5) * uTexelSize).rgb;
}

void main() {
  vec2 pp = vUv * uSrcSize - 0.5;
  vec2 fp = floor(pp);
  pp -= fp;

  // 12-tap EASU neighborhood around the 2x2 bilinear core (f, g, j, k).
  vec3 b = fetch(fp, vec2( 0.0, -1.0));
  vec3 c = fetch(fp, vec2( 1.0, -1.0));
  vec3 e = fetch(fp, vec2(-1.0,  0.0));
  vec3 f = fetch(fp, vec2( 0.0,  0.0));
  vec3 g = fetch(fp, vec2( 1.0,  0.0));
  vec3 h = fetch(fp, vec2( 2.0,  0.0));
  vec3 i = fetch(fp, vec2(-1.0,  1.0));
  vec3 j = fetch(fp, vec2( 0.0,  1.0));
  vec3 k = fetch(fp, vec2( 1.0,  1.0));
  vec3 l = fetch(fp, vec2( 2.0,  1.0));
  vec3 n = fetch(fp, vec2( 0.0,  2.0));
  vec3 o = fetch(fp, vec2( 1.0,  2.0));

  float bL = luma(b), cL = luma(c);
  float eL = luma(e), fL = luma(f), gL = luma(g), hL = luma(h);
  float iL = luma(i), jL = luma(j), kL = luma(k), lL = luma(l);
  float nL = luma(n), oL = luma(o);

  vec2 dir = vec2(0.0);
  float len = 0.0;
  easuSet(dir, len, pp, true,  false, false, false, bL, eL, fL, gL, jL);
  easuSet(dir, len, pp, false, true,  false, false, cL, fL, gL, hL, kL);
  easuSet(dir, len, pp, false, false, true,  false, fL, iL, jL, kL, nL);
  easuSet(dir, len, pp, false, false, false, true,  gL, jL, kL, lL, oL);

  float dirLen = dot(dir, dir);
  if (dirLen < 1e-6) {
    dir = vec2(1.0, 0.0);
  } else {
    dir *= inversesqrt(dirLen);
  }

  len = len * 0.5;
  len *= len;
  float stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
  vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
  float lob = 0.5 + ((1.0 / 4.0 - 0.04) - 0.5) * len;
  float clp = 1.0 / lob;

  vec3 min4 = min(min(f, g), min(j, k));
  vec3 max4 = max(max(f, g), max(j, k));

  vec3 aC = vec3(0.0);
  float aW = 0.0;
  easuTap(aC, aW, vec2( 0.0, -1.0) - pp, dir, len2, lob, clp, b);
  easuTap(aC, aW, vec2( 1.0, -1.0) - pp, dir, len2, lob, clp, c);
  easuTap(aC, aW, vec2(-1.0,  0.0) - pp, dir, len2, lob, clp, e);
  easuTap(aC, aW, vec2( 0.0,  0.0) - pp, dir, len2, lob, clp, f);
  easuTap(aC, aW, vec2( 1.0,  0.0) - pp, dir, len2, lob, clp, g);
  easuTap(aC, aW, vec2( 2.0,  0.0) - pp, dir, len2, lob, clp, h);
  easuTap(aC, aW, vec2(-1.0,  1.0) - pp, dir, len2, lob, clp, i);
  easuTap(aC, aW, vec2( 0.0,  1.0) - pp, dir, len2, lob, clp, j);
  easuTap(aC, aW, vec2( 1.0,  1.0) - pp, dir, len2, lob, clp, k);
  easuTap(aC, aW, vec2( 2.0,  1.0) - pp, dir, len2, lob, clp, l);
  easuTap(aC, aW, vec2( 0.0,  2.0) - pp, dir, len2, lob, clp, n);
  easuTap(aC, aW, vec2( 1.0,  2.0) - pp, dir, len2, lob, clp, o);

  vec3 color = clamp(aC / max(aW, 1e-5), min4, max4);
  fragColor = vec4(color, 1.0);
}
`;

// FSR Pass 2: Robust Contrast Adaptive Sharpening (RCAS).
const FSR_RCAS_FRAG_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
in vec2 vUv;
out vec4 fragColor;

const float RCAS_LIMIT = 0.25 - (1.0 / 16.0);
const float RCAS_SHARPNESS = 0.65;

float luma(vec3 c) {
  return dot(c, vec3(0.25, 0.5, 0.25));
}

void main() {
  vec3 b = texture(uTex, vUv + uTexelSize * vec2( 0.0, -1.0)).rgb;
  vec3 d = texture(uTex, vUv + uTexelSize * vec2(-1.0,  0.0)).rgb;
  vec3 e = texture(uTex, vUv).rgb;
  vec3 f = texture(uTex, vUv + uTexelSize * vec2( 1.0,  0.0)).rgb;
  vec3 h = texture(uTex, vUv + uTexelSize * vec2( 0.0,  1.0)).rgb;

  float bL = luma(b), dL = luma(d), eL = luma(e), fL = luma(f), hL = luma(h);

  // Noise suppression in low-contrast regions.
  float nz = 0.25 * (bL + dL + fL + hL) - eL;
  float rangeL = max(max(max(bL, dL), max(fL, hL)), eL) - min(min(min(bL, dL), min(fL, hL)), eL);
  nz = clamp(abs(nz) / max(rangeL, 1e-5), 0.0, 1.0);
  nz = -0.5 * nz + 1.0;

  vec3 mn4 = min(min(b, d), min(f, h));
  vec3 mx4 = max(max(b, d), max(f, h));

  vec3 hitMin = min(mn4, e) / max(4.0 * mx4, vec3(1e-5));
  vec3 hitMax = (1.0 - max(mx4, e)) / max(4.0 * mn4 - 4.0, vec3(-4.0));
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(-RCAS_LIMIT, min(max(lobeRGB.r, max(lobeRGB.g, lobeRGB.b)), 0.0)) * RCAS_SHARPNESS;
  lobe *= nz;

  vec3 color = (lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0);
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

// 1-pass Animation enhancement: Sobel edge-guided dark-line sharpening + flat cel smoothing.
const ANIME_FRAG_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
in vec2 vUv;
out vec4 fragColor;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec3 tl = texture(uTex, vUv + uTexelSize * vec2(-1.0, -1.0)).rgb;
  vec3 tc = texture(uTex, vUv + uTexelSize * vec2( 0.0, -1.0)).rgb;
  vec3 tr = texture(uTex, vUv + uTexelSize * vec2( 1.0, -1.0)).rgb;
  vec3 ml = texture(uTex, vUv + uTexelSize * vec2(-1.0,  0.0)).rgb;
  vec3 mc = texture(uTex, vUv).rgb;
  vec3 mr = texture(uTex, vUv + uTexelSize * vec2( 1.0,  0.0)).rgb;
  vec3 bl = texture(uTex, vUv + uTexelSize * vec2(-1.0,  1.0)).rgb;
  vec3 bc = texture(uTex, vUv + uTexelSize * vec2( 0.0,  1.0)).rgb;
  vec3 br = texture(uTex, vUv + uTexelSize * vec2( 1.0,  1.0)).rgb;

  float lTL = luma(tl), lTC = luma(tc), lTR = luma(tr);
  float lML = luma(ml), lMC = luma(mc), lMR = luma(mr);
  float lBL = luma(bl), lBC = luma(bc), lBR = luma(br);

  float gx = (lTR + 2.0 * lMR + lBR) - (lTL + 2.0 * lML + lBL);
  float gy = (lBL + 2.0 * lBC + lBR) - (lTL + 2.0 * lTC + lTR);
  float grad = length(vec2(gx, gy)) * 0.25;

  float mnCross = min(min(min(lML, lMR), min(lTC, lBC)), lMC);
  float mnAll = min(mnCross, min(min(lTL, lTR), min(lBL, lBR)));
  float mxAll = max(max(max(lML, lMR), max(lTC, lBC)), max(lMC, max(max(lTL, lTR), max(lBL, lBR))));

  vec3 boxMean = (tl + tc + tr + ml + mc + mr + bl + bc + br) / 9.0;
  float crossMeanL = (lML + lMR + lTC + lBC) * 0.25;

  float flatMask = 1.0 - smoothstep(0.018, 0.07, grad);
  vec3 base = mix(mc, boxMean, 0.2 * flatMask);
  float baseL = luma(base);

  float edgeMask = smoothstep(0.035, 0.14, grad);
  float darkLine = clamp((crossMeanL - lMC) * 3.0, 0.0, 1.0) * edgeMask;
  float targetL = mix(baseL, mnCross, 0.4 * darkLine);
  targetL = clamp(targetL + (targetL - crossMeanL) * (0.35 * edgeMask), mnAll, mxAll);

  vec3 color = base + vec3(targetL - baseL);
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl, fragSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSource);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return {
    prog,
    uFlipY: gl.getUniformLocation(prog, 'uFlipY'),
    uTex: gl.getUniformLocation(prog, 'uTex'),
    uTexelSize: gl.getUniformLocation(prog, 'uTexelSize'),
    uSrcSize: gl.getUniformLocation(prog, 'uSrcSize'),
  };
}

/**
 * Attach a lazy WebGL2 post-processing enhancer over a `<video>` element inside `stageEl`.
 * Renders only while active, visible, and playing (plus single frames on seek/resize/metadata).
 */
export function createVideoEnhancer(video, stageEl) {
  let mode = 'off';
  let bypassed = false;
  let destroyed = false;
  let contextLost = false;

  let canvas = null;
  let gl = null;
  let vao = null;
  let videoTex = null;
  let videoTexW = 0;
  let videoTexH = 0;
  let fbo = null;
  let fboTex = null;
  let fboW = 0;
  let fboH = 0;
  let programs = null;

  let vfcId = null;
  let rafId = null;
  let resizeObserver = null;

  const hasVfc = typeof video?.requestVideoFrameCallback === 'function';

  function isActive() {
    return !destroyed && mode !== 'off' && !bypassed && !contextLost && !document.hidden && supportsWebGL2();
  }

  function restoreRawVideo() {
    if (video) video.style.opacity = '';
    if (canvas) {
      canvas.hidden = true;
      canvas.style.display = 'none';
    }
  }

  function showCanvas() {
    if (!canvas || !video) return;
    canvas.hidden = false;
    canvas.style.display = 'block';
    video.style.opacity = '0';
  }

  function stopLoop() {
    if (vfcId !== null && typeof video?.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(vfcId); } catch {}
    }
    vfcId = null;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function releaseFbo() {
    if (!gl) return;
    if (fboTex) { gl.deleteTexture(fboTex); fboTex = null; }
    if (fbo) { gl.deleteFramebuffer(fbo); fbo = null; }
    fboW = 0;
    fboH = 0;
  }

  function disposeGL() {
    if (!gl) return;
    if (programs) {
      for (const p of Object.values(programs)) {
        if (p?.prog) gl.deleteProgram(p.prog);
      }
      programs = null;
    }
    if (videoTex) { gl.deleteTexture(videoTex); videoTex = null; }
    videoTexW = 0;
    videoTexH = 0;
    releaseFbo();
    if (vao) { gl.deleteVertexArray(vao); vao = null; }
  }

  const SHADER_SOURCES = {
    cas: CAS_FRAG_SRC,
    easu: FSR_EASU_FRAG_SRC,
    rcas: FSR_RCAS_FRAG_SRC,
    anime: ANIME_FRAG_SRC,
  };

  function getProgram(name) {
    if (!gl || !programs) return null;
    if (programs[name] !== undefined) return programs[name];
    const p = createProgram(gl, SHADER_SOURCES[name]);
    programs[name] = p;
    return p;
  }

  function initGL() {
    if (!canvas) return false;
    disposeGL();
    gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'default',
      preserveDrawingBuffer: false,
    });
    if (!gl) return false;

    programs = {};
    vao = gl.createVertexArray();

    videoTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    gl.bindTexture(gl.TEXTURE_2D, null);
    return true;
  }

  function ensureCanvas() {
    if (canvas) return Boolean(gl);
    if (!stageEl || !video || !supportsWebGL2()) return false;
    canvas = document.createElement('canvas');
    canvas.className = 'p-enhance';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.hidden = true;
    canvas.style.position = 'absolute';
    canvas.style.pointerEvents = 'none';
    canvas.style.display = 'none';

    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    if (video.parentNode === stageEl) video.after(canvas);
    else stageEl.append(canvas);

    if (!initGL()) {
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      canvas.remove();
      canvas = null;
      return false;
    }
    return true;
  }

  function ensureFboSize(w, h) {
    if (!gl) return;
    if (!fbo || !fboTex) {
      fbo = gl.createFramebuffer();
      fboTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, fboTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    if (fboW === w && fboH === h) return;
    fboW = w;
    fboH = h;
    gl.bindTexture(gl.TEXTURE_2D, fboTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function syncSize() {
    if (!canvas || !stageEl || !video) return false;
    const stageW = stageEl.clientWidth;
    const stageH = stageEl.clientHeight;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!stageW || !stageH || !vw || !vh) return false;

    const va = vw / vh;
    const sa = stageW / stageH;
    let drawW;
    let drawH;
    let left;
    let top;
    if (va > sa) {
      drawW = stageW;
      drawH = stageW / va;
      left = 0;
      top = (stageH - drawH) * 0.5;
    } else {
      drawH = stageH;
      drawW = stageH * va;
      left = (stageW - drawW) * 0.5;
      top = 0;
    }

    canvas.style.left = `${left}px`;
    canvas.style.top = `${top}px`;
    canvas.style.width = `${drawW}px`;
    canvas.style.height = `${drawH}px`;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const backingW = Math.max(1, Math.round(drawW * dpr));
    const backingH = Math.max(1, Math.round(drawH * dpr));
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    return true;
  }

  function renderFrame() {
    if (!isActive() || !gl || !programs || !videoTex) return false;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
    if (!syncSize()) return false;

    const srcW = video.videoWidth;
    const srcH = video.videoHeight;
    const outW = canvas.width;
    const outH = canvas.height;

    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    try {
      // Reuse allocated texture storage with texSubImage2D when video dimensions are unchanged.
      if (videoTexW === srcW && videoTexH === srcH) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        videoTexW = srcW;
        videoTexH = srcH;
      }
    } catch {
      // Cross-origin or transient decode state: fall back to raw video until next frame.
      videoTexW = 0;
      videoTexH = 0;
      restoreRawVideo();
      return false;
    }

    if (mode === 'fsr') {
      const easu = getProgram('easu');
      const rcas = getProgram('rcas');
      if (!easu || !rcas) {
        restoreRawVideo();
        return false;
      }
      ensureFboSize(outW, outH);

      // Pass 1: EASU upscale from video texture -> FBO (unflipped).
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, outW, outH);
      gl.useProgram(easu.prog);
      gl.uniform1f(easu.uFlipY, 0.0);
      gl.uniform1i(easu.uTex, 0);
      gl.uniform2f(easu.uSrcSize, srcW, srcH);
      gl.uniform2f(easu.uTexelSize, 1.0 / srcW, 1.0 / srcH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 2: RCAS sharpen from FBO -> screen canvas (flipped upright).
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, outW, outH);
      gl.bindTexture(gl.TEXTURE_2D, fboTex);
      gl.useProgram(rcas.prog);
      gl.uniform1f(rcas.uFlipY, 1.0);
      gl.uniform1i(rcas.uTex, 0);
      gl.uniform2f(rcas.uTexelSize, 1.0 / outW, 1.0 / outH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      const p = getProgram(mode === 'anime' ? 'anime' : 'cas');
      if (!p) {
        restoreRawVideo();
        return false;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, outW, outH);
      gl.useProgram(p.prog);
      gl.uniform1f(p.uFlipY, 1.0);
      gl.uniform1i(p.uTex, 0);
      gl.uniform2f(p.uTexelSize, 1.0 / srcW, 1.0 / srcH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindVertexArray(null);
    showCanvas();
    return true;
  }

  function scheduleNext() {
    if (!isActive() || !gl) return;
    if (video.paused || video.ended) return;
    if (hasVfc) {
      if (vfcId !== null) return;
      vfcId = video.requestVideoFrameCallback(() => {
        vfcId = null;
        if (!isActive()) return;
        renderFrame();
        scheduleNext();
      });
    } else {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!isActive()) return;
        renderFrame();
        scheduleNext();
      });
    }
  }

  function onContextLost(e) {
    e.preventDefault();
    contextLost = true;
    stopLoop();
    restoreRawVideo();
  }

  function onContextRestored() {
    if (destroyed) return;
    contextLost = false;
    if (!initGL()) {
      restoreRawVideo();
      return;
    }
    if (isActive()) {
      syncSize();
      renderFrame();
      scheduleNext();
    }
  }

  function onPlay() {
    if (!isActive()) return;
    renderFrame();
    scheduleNext();
  }

  function onPauseOrEnded() {
    stopLoop();
    if (isActive()) renderFrame();
  }

  function onSingleFrameEvent() {
    if (!isActive()) return;
    syncSize();
    renderFrame();
  }

  function onWindowResize() {
    if (!isActive()) return;
    syncSize();
    renderFrame();
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopLoop();
    } else if (isActive()) {
      syncSize();
      renderFrame();
      scheduleNext();
    }
  }

  if (video) {
    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlay);
    video.addEventListener('pause', onPauseOrEnded);
    video.addEventListener('ended', onPauseOrEnded);
    video.addEventListener('seeked', onSingleFrameEvent);
    video.addEventListener('loadeddata', onSingleFrameEvent);
    video.addEventListener('loadedmetadata', onSingleFrameEvent);
    video.addEventListener('resize', onSingleFrameEvent);
  }
  if (typeof ResizeObserver === 'function' && stageEl) {
    resizeObserver = new ResizeObserver(() => {
      if (!isActive()) return;
      syncSize();
      renderFrame();
    });
    resizeObserver.observe(stageEl);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onWindowResize);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function updateState() {
    stopLoop();
    if (mode !== 'fsr') releaseFbo();
    if (!isActive()) {
      restoreRawVideo();
      return;
    }
    if (!ensureCanvas()) {
      restoreRawVideo();
      return;
    }
    syncSize();
    renderFrame();
    scheduleNext();
  }

  return {
    setMode(next) {
      const normalized = ENHANCE_MODES.includes(next) ? next : 'off';
      if (normalized === mode && (mode === 'off' || Boolean(gl))) return mode;
      mode = normalized;
      updateState();
      return mode;
    },

    getMode() {
      return mode;
    },

    setBypassed(flag) {
      const next = Boolean(flag);
      if (next === bypassed) return;
      bypassed = next;
      updateState();
    },

    syncSize() {
      if (!isActive()) return;
      syncSize();
      renderFrame();
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      restoreRawVideo();
      if (video) {
        video.removeEventListener('play', onPlay);
        video.removeEventListener('playing', onPlay);
        video.removeEventListener('pause', onPauseOrEnded);
        video.removeEventListener('ended', onPauseOrEnded);
        video.removeEventListener('seeked', onSingleFrameEvent);
        video.removeEventListener('loadeddata', onSingleFrameEvent);
        video.removeEventListener('loadedmetadata', onSingleFrameEvent);
        video.removeEventListener('resize', onSingleFrameEvent);
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onWindowResize);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (canvas) {
        canvas.removeEventListener('webglcontextlost', onContextLost);
        canvas.removeEventListener('webglcontextrestored', onContextRestored);
      }
      disposeGL();
      if (gl) {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        gl = null;
      }
      if (canvas) {
        canvas.remove();
        canvas = null;
      }
    },
  };
}
