/**
 * Lazy WebGL2 asteroid-belt layer. Renders the galaxy dust sparkles on a
 * transparent canvas above the main Canvas 2D scene (rings, suns, stars and
 * HUD stay in Canvas 2D). If WebGL2 is unavailable the caller keeps its 2D
 * dust fallback. `dispose()` releases every GL resource on unmount.
 */

import spaceBackdropUrl from './assets/space-backdrop.png'
import {
  COSMOS_FOCAL,
  type GalaxyCamera,
  type GalaxyLayout,
  cosmosCameraRig,
  projectCosmosPoint
} from './cosmos-model'

const VERTEX_SHADER = `#version 300 es
precision highp float;
in vec3 aPos;
in float aSize;
in float aAlpha;
in float aCool;
in float aSys;
uniform vec2 uRes;
uniform float uDpr;
uniform float uBase;
uniform float uZoom;
uniform float uCx;
uniform float uCy;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamForward;
uniform float uFocal;
uniform float uMaxExtent;
uniform float uMacroLod;
uniform vec3 uTarget;
uniform float uFocusActive;
uniform float uFocusIndex;
out float vAlpha;
out float vCool;
void main() {
  vec3 p = aPos - uTarget;
  float xr = dot(p, uCamRight);
  float yr = dot(p, uCamUp);
  float depth = -dot(p, uCamForward);
  float persp = uFocal / max(2.5, uFocal - depth);
  float scale = uBase * uZoom * persp;
  vec2 screen = vec2(uCx + xr * scale, uCy - yr * scale);
  // Manual screen projection keeps z = 0: no depth buffer and no zFar clipping.
  gl_Position = vec4(screen.x / uRes.x * 2.0 - 1.0, 1.0 - screen.y / uRes.y * 2.0, 0.0, 1.0);
  float depthNorm = clamp((depth + uMaxExtent) / (2.0 * uMaxExtent), 0.0, 1.0);
  float dim = (uFocusActive > 0.5 && abs(aSys - uFocusIndex) > 0.5) ? 0.35 : 1.0;
  vAlpha = aAlpha * (0.8 + 0.3 * depthNorm) * dim * (uFocusActive > 0.5 ? 0.6 : 1.0) * (0.72 + 0.52 * uMacroLod);
  vCool = aCool;
  float px = aSize * (1.15 + 0.35 * depthNorm) * (1.0 + uMacroLod * 0.12);
  gl_PointSize = clamp(px, 1.0, 2.2) * uDpr;
}
`

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in float vAlpha;
in float vCool;
out vec4 outColor;
void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist = length(d);
  if (dist > 0.5) discard;
  float soft = smoothstep(0.5, 0.14, dist);
  // Cool blue-white grains dominate; rare warm golden star knots.
  vec3 warm = vec3(0.91, 0.72, 0.43);
  vec3 cool = vec3(0.64, 0.75, 0.92);
  vec3 color = mix(warm, cool, clamp(vCool, 0.0, 1.0));
  float alpha = clamp(vAlpha * soft, 0.0, 0.78);
  outColor = vec4(color, alpha);
}
`

const NEBULA_VERTEX = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const NEBULA_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uTime;
uniform vec2 uParallax;
uniform float uRim;
uniform float uZoom;
uniform sampler2D uBackdrop;
uniform float uBackdropAspect;
uniform float uBackdropMix;
out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * vnoise(p);
    p = p * 2.03 + vec2(17.1, 9.2);
    amp *= 0.5;
  }
  return v;
}
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 rel = uv - uCenter;
  rel.x *= aspect;
  float r = length(rel) / max(0.001, uRadius);
  float disk = smoothstep(1.08, 0.18, r);
  float drift = uTime * 0.0035;
  vec2 p = uv * vec2(aspect, 1.0) * 2.3;
  vec2 par = uParallax + vec2(drift, -drift * 0.62);
  float n1 = fbm(p * 1.45 + par * 2.1 + vec2(3.1, 1.7));
  float n2 = fbm(p * 2.65 - par * 1.6 + vec2(-2.3, 5.9) + n1 * 1.25);
  float cloud = smoothstep(0.36, 0.82, n1 * 0.64 + n2 * 0.52);
  vec3 deep = vec3(16.0, 25.0, 40.0) / 255.0;
  vec3 slate = vec3(30.0, 44.0, 64.0) / 255.0;
  vec3 warm = vec3(48.0, 38.0, 26.0) / 255.0;
  float centerBias = smoothstep(0.9, 0.05, r);
  vec3 nebula = mix(deep, slate, cloud);
  nebula = mix(nebula, warm, centerBias * 0.34 * smoothstep(0.35, 0.85, n2));
  // Keep the nebula vivid at galaxy overview; dim it smoothly inside a focused system.
  float zoomDim = 1.0 / (1.0 + max(0.0, uZoom - 1.0) * 1.15);
  float haze = disk * (0.42 + cloud * 0.58) * zoomDim;
  vec3 base = vec3(4.0, 4.0, 6.0) / 255.0;
  float vig = smoothstep(0.32, 1.12, length(uv - vec2(0.5)) * 1.3);
  // Lowest layer: local Milky Way texture at 10% visibility, cover-cropped.
  vec2 buv = uv;
  if (aspect > uBackdropAspect) {
    float crop = aspect / max(0.001, uBackdropAspect);
    buv.x = (buv.x - 0.5) / crop + 0.5;
  } else {
    float crop = uBackdropAspect / max(0.001, aspect);
    buv.y = (buv.y - 0.5) / crop + 0.5;
  }
  buv = clamp(buv, 0.0, 1.0);
  vec3 backdrop = texture(uBackdrop, vec2(buv.x, 1.0 - buv.y)).rgb;
  // Mask the backdrop with the same dark rim so corners stay 4..10.
  backdrop *= 1.0 - vig * 0.92;
  vec3 lowest = mix(base, backdrop, uBackdropMix);
  vec3 col = mix(lowest, nebula, clamp(haze, 0.0, 0.74));
  col = mix(col, base, vig * mix(0.35, 0.94, uRim));
  outColor = vec4(col, 1.0);
}
`

const GALAXY_VOLUME_VERTEX = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const GALAXY_VOLUME_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uDpr;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamForward;
uniform float uFocal;
uniform float uBase;
uniform float uZoom;
uniform float uCx;
uniform float uCy;
uniform float uGalaxyRadius;
uniform float uZoomFade;
uniform float uMacroLod;
uniform float uTime;
out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * vnoise(p);
    p = p * 2.03 + vec2(13.7, 7.1);
    amp *= 0.5;
  }
  return v;
}
void main() {
  vec2 px = vec2(gl_FragCoord.x / uDpr, uRes.y - gl_FragCoord.y / uDpr);
  vec2 screen = vec2(px.x - uCx, -(px.y - uCy)) / max(0.0001, uBase * uZoom);
  vec3 rd = normalize(
    uCamRight * (screen.x / uFocal) + uCamUp * (screen.y / uFocal) + uCamForward
  );
  vec3 ro = uCamPos;

  // Bounding 3D ellipsoid with soft zero density well before its boundary.
  // At far macro distance the spiral disk reads larger and more cohesive.
  float macroScale = mix(1.0, 1.17, uMacroLod);
  float R = uGalaxyRadius * 1.15 * macroScale;
  float H = 0.20 * R;
  float a = dot(rd.xz, rd.xz) / (R * R) + (rd.y * rd.y) / (H * H);
  float b = 2.0 * (dot(ro.xz, rd.xz) / (R * R) + (ro.y * rd.y) / (H * H));
  float c = dot(ro.xz, ro.xz) / (R * R) + (ro.y * ro.y) / (H * H) - 1.0;
  float disc = b * b - 4.0 * a * c;
  if (disc <= 0.0) {
    discard;
  }
  float sq = sqrt(disc);
  float t0 = (-b - sq) / (2.0 * a);
  float t1 = (-b + sq) / (2.0 * a);
  if (t1 <= 0.0) {
    discard;
  }
  t0 = max(t0, 0.0);

  // Restrict the march to the vertical dust slab |y| <= slabH so edge-on rays
  // never spend samples in empty space and never hit a hard cutoff.
  float slabH = H * 1.35;
  if (abs(rd.y) > 1e-4) {
    float ta = (slabH - ro.y) / rd.y;
    float tb = (-slabH - ro.y) / rd.y;
    float slabNear = min(ta, tb);
    float slabFar = max(ta, tb);
    t0 = max(t0, max(slabNear, 0.0));
    t1 = min(t1, slabFar);
  } else if (abs(ro.y) > slabH) {
    discard;
  }
  if (t1 <= t0) {
    discard;
  }

  // Per-pixel interleaved-gradient jitter breaks up horizontal slice bands when
  // the disk is viewed edge-on; 22 samples cover the elongated slab smoothly.
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float dt = (t1 - t0) / 22.0;
  float trans = 1.0;
  vec3 acc = vec3(0.0);
  float twist = 9.0 + sin(uTime * 0.03) * 0.16;
  float spurTwist = 6.8;
  vec3 warm = vec3(240.0, 207.0, 146.0) / 255.0;   // #f0cf92 bulge
  vec3 amber = vec3(184.0, 146.0, 98.0) / 255.0;   // dusty amber transition
  vec3 cool = vec3(106.0, 142.0, 199.0) / 255.0;   // #6a8ec7
  vec3 coolHi = vec3(163.0, 192.0, 235.0) / 255.0; // #a3c0eb
  vec2 drift = vec2(uTime * 0.002, -uTime * 0.0015);
  for (int i = 0; i < 22; i++) {
    float t = t0 + (float(i) + ign) * dt;
    vec3 p = ro + rd * t;
    float rr = length(p.xz) / R;
    if (rr >= 1.0) {
      continue;
    }
    float radial = smoothstep(1.0, mix(0.24, 0.14, uMacroLod), rr);
    if (radial <= 0.001) {
      continue;
    }
    vec2 q = p.xz / max(1.0, R);
    float f1 = fbm(q * 3.2 + vec2(3.1, 1.7) + drift);
    float f2 = fbm(q * 7.4 + vec2(f1 * 2.4, -f1 * 1.8) + vec2(-2.3, 5.9));
    float warp = (f1 - 0.5) * 3.3;
    float theta = atan(p.z, p.x);
    float spin = twist * log(rr + 0.085);
    float armField = 0.0;
    // Five main log-spiral arms with per-arm density asymmetry; edges feathered
    // into the inter-arm haze over a wide angular transition.
    for (int k = 0; k < 5; k++) {
      float ak = float(k);
      float weight = 0.68 + 0.32 * (0.5 + 0.5 * cos(ak * 2.4 + 0.6));
      float phaseK = 5.0 * theta - spin + warp - ak * 6.28318530718;
      float waveK = 0.5 + 0.5 * cos(phaseK);
      float armK = smoothstep(0.34, 0.99, waveK + (f2 - 0.5) * 0.72) * weight;
      armField = max(armField, armK);
    }
    // Dark dust lane on the inner edge of the dominant spiral, softened at the edges.
    float dustWave = smoothstep(0.64, 0.97, 0.5 + 0.5 * cos(5.0 * theta - spin + warp + 1.25));
    // Fainter secondary spurs/branches between the main arms.
    float spurPhase = 6.0 * theta - spurTwist * log(rr + 0.085) + warp * 1.6 + 1.7;
    float spurWave = smoothstep(0.78, 0.99, 0.5 + 0.5 * cos(spurPhase))
      * smoothstep(0.14, 0.52, rr) * (1.0 - smoothstep(0.72, 0.98, rr)) * 0.26;
    float arm = clamp(armField + spurWave, 0.0, 1.0);
    float filaments = smoothstep(0.24, 0.86, f2 + arm * 0.26 + spurWave * 0.2);
    float dustLane = dustWave * smoothstep(0.18, 0.55, rr);
    float center = smoothstep(0.3, 0.0, rr);
    float bulge = exp(-(rr * rr) / 0.06);
    float taper = mix(0.34, 0.72, 1.0 - smoothstep(0.0, 0.8, rr)) + uMacroLod * 0.1;
    float sigma = H * taper;
    // Soft gaussian vertical falloff with a smooth window to zero at the slab edge.
    float edgeFade = smoothstep(slabH, slabH * 0.58, abs(p.y));
    float diskVert = exp(-0.5 * (p.y * p.y) / (sigma * sigma)) * edgeFade;
    float bulgeVert = exp(-0.5 * (p.y * p.y) / (H * H * 0.95 * 0.95)) * edgeFade;
    // Wide feathered arms dissolve into a faint inter-arm disk haze (no hard void edge).
    float clouds = filaments * arm * (0.62 + 0.34 * (1.0 - rr))
      + 0.064 * (0.65 + 0.35 * f2)
      + 0.034 * (1.0 - rr) * smoothstep(0.12, 0.6, f1);
    float dustCut = 1.0 - 0.93 * dustLane;
    float density = radial * (
      diskVert * clouds * dustCut
      + bulgeVert * bulge * 0.46
    );
    float aStep = 1.0 - exp(-density * 0.011 * (1.0 + uMacroLod * 0.2) * dt);
    vec3 armCol = mix(cool, coolHi, smoothstep(0.3, 0.85, filaments));
    vec3 outer = mix(amber, armCol, smoothstep(0.25, 0.62, rr));
    vec3 col = mix(warm, outer, smoothstep(0.05, 0.4, rr));
    col *= 0.85 + 0.15 * filaments;
    acc += trans * col * aStep;
    trans *= (1.0 - aStep);
    if (trans < 0.02) {
      break;
    }
  }
  float alpha = (1.0 - trans) * uZoomFade;
  if (alpha < 0.001) {
    discard;
  }
  vec3 col = acc / max(0.0001, 1.0 - trans);
  outColor = vec4(col, clamp(alpha * (1.0 + uMacroLod * 0.1), 0.0, 0.55));
}
`

const STRIDE = 7

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) {
    return null
  }
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

export interface BeltRenderer {
  sync(layout: GalaxyLayout): void
  draw(params: {
    camera: GalaxyCamera
    layout: GalaxyLayout
    width: number
    height: number
    dpr: number
    focusCore: string | null
    focusNodeActive: boolean
    density: number
    rim?: number
    reducedMotion?: boolean
    zoomFade?: number
    macroLod?: number
  }): void
  dispose(): void
}

export function createBeltRenderer(canvas: HTMLCanvasElement): BeltRenderer | null {
  let gl: WebGL2RenderingContext | null = null
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      failIfMajorPerformanceCaveat: true
    })
  } catch {
    gl = null
  }
  if (!gl) {
    return null
  }
  const context = gl
  const vertex = compile(context, context.VERTEX_SHADER, VERTEX_SHADER)
  const fragment = compile(context, context.FRAGMENT_SHADER, FRAGMENT_SHADER)
  const program = context.createProgram()
  if (!vertex || !fragment || !program) {
    if (vertex) context.deleteShader(vertex)
    if (fragment) context.deleteShader(fragment)
    if (program) context.deleteProgram(program)
    return null
  }
  const nebulaVertex = compile(context, context.VERTEX_SHADER, NEBULA_VERTEX)
  const nebulaFragment = compile(context, context.FRAGMENT_SHADER, NEBULA_FRAGMENT)
  const nebulaProgram = context.createProgram()
  if (!nebulaVertex || !nebulaFragment || !nebulaProgram) {
    if (nebulaVertex) context.deleteShader(nebulaVertex)
    if (nebulaFragment) context.deleteShader(nebulaFragment)
    if (nebulaProgram) context.deleteProgram(nebulaProgram)
    return null
  }
  context.attachShader(nebulaProgram, nebulaVertex)
  context.attachShader(nebulaProgram, nebulaFragment)
  context.linkProgram(nebulaProgram)
  context.deleteShader(nebulaVertex)
  context.deleteShader(nebulaFragment)
  if (!context.getProgramParameter(nebulaProgram, context.LINK_STATUS)) {
    context.deleteProgram(nebulaProgram)
    return null
  }
  const nebulaVao = context.createVertexArray()
  const nebulaUniform = {
    res: context.getUniformLocation(nebulaProgram, 'uRes'),
    center: context.getUniformLocation(nebulaProgram, 'uCenter'),
    radius: context.getUniformLocation(nebulaProgram, 'uRadius'),
    time: context.getUniformLocation(nebulaProgram, 'uTime'),
    parallax: context.getUniformLocation(nebulaProgram, 'uParallax'),
    rim: context.getUniformLocation(nebulaProgram, 'uRim'),
    zoom: context.getUniformLocation(nebulaProgram, 'uZoom'),
    backdrop: context.getUniformLocation(nebulaProgram, 'uBackdrop'),
    backdropAspect: context.getUniformLocation(nebulaProgram, 'uBackdropAspect'),
    backdropMix: context.getUniformLocation(nebulaProgram, 'uBackdropMix')
  }
  let backdropTexture: WebGLTexture | null = context.createTexture()
  let backdropAspect = 1280 / 853
  if (backdropTexture) {
    context.bindTexture(context.TEXTURE_2D, backdropTexture)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_S, context.CLAMP_TO_EDGE)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_T, context.CLAMP_TO_EDGE)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MIN_FILTER, context.LINEAR)
    context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MAG_FILTER, context.LINEAR)
    context.texImage2D(context.TEXTURE_2D, 0, context.RGBA, 1, 1, 0, context.RGBA, context.UNSIGNED_BYTE, new Uint8Array([4, 4, 6, 255]))
    const image = new Image()
    image.onload = () => {
      if (disposed || !backdropTexture) {
        return
      }
      try {
        context.bindTexture(context.TEXTURE_2D, backdropTexture)
        context.texImage2D(context.TEXTURE_2D, 0, context.RGBA, context.RGBA, context.UNSIGNED_BYTE, image)
        backdropAspect = image.width / Math.max(1, image.height)
      } catch {
        // Keep the dark fallback texel if texture upload is blocked.
      }
    }
    image.src = spaceBackdropUrl
  }
  const volumeVertex = compile(context, context.VERTEX_SHADER, GALAXY_VOLUME_VERTEX)
  const volumeFragment = compile(context, context.FRAGMENT_SHADER, GALAXY_VOLUME_FRAGMENT)
  const volumeProgram = context.createProgram()
  if (!volumeVertex || !volumeFragment || !volumeProgram) {
    if (volumeVertex) context.deleteShader(volumeVertex)
    if (volumeFragment) context.deleteShader(volumeFragment)
    if (volumeProgram) context.deleteProgram(volumeProgram)
    return null
  }
  context.attachShader(volumeProgram, volumeVertex)
  context.attachShader(volumeProgram, volumeFragment)
  context.linkProgram(volumeProgram)
  context.deleteShader(volumeVertex)
  context.deleteShader(volumeFragment)
  if (!context.getProgramParameter(volumeProgram, context.LINK_STATUS)) {
    context.deleteProgram(volumeProgram)
    return null
  }
  const volumeVao = context.createVertexArray()
  const volumeUniform = {
    res: context.getUniformLocation(volumeProgram, 'uRes'),
    dpr: context.getUniformLocation(volumeProgram, 'uDpr'),
    camPos: context.getUniformLocation(volumeProgram, 'uCamPos'),
    camRight: context.getUniformLocation(volumeProgram, 'uCamRight'),
    camUp: context.getUniformLocation(volumeProgram, 'uCamUp'),
    camForward: context.getUniformLocation(volumeProgram, 'uCamForward'),
    focal: context.getUniformLocation(volumeProgram, 'uFocal'),
    base: context.getUniformLocation(volumeProgram, 'uBase'),
    zoom: context.getUniformLocation(volumeProgram, 'uZoom'),
    cx: context.getUniformLocation(volumeProgram, 'uCx'),
    cy: context.getUniformLocation(volumeProgram, 'uCy'),
    radius: context.getUniformLocation(volumeProgram, 'uGalaxyRadius'),
    fade: context.getUniformLocation(volumeProgram, 'uZoomFade'),
    macroLod: context.getUniformLocation(volumeProgram, 'uMacroLod'),
    time: context.getUniformLocation(volumeProgram, 'uTime')
  }
  context.attachShader(program, vertex)
  context.attachShader(program, fragment)
  context.linkProgram(program)
  context.deleteShader(vertex)
  context.deleteShader(fragment)
  if (!context.getProgramParameter(program, context.LINK_STATUS)) {
    context.deleteProgram(program)
    return null
  }

  const vao = context.createVertexArray()
  const buffer = context.createBuffer()
  const loc = {
    pos: context.getAttribLocation(program, 'aPos'),
    size: context.getAttribLocation(program, 'aSize'),
    alpha: context.getAttribLocation(program, 'aAlpha'),
    cool: context.getAttribLocation(program, 'aCool'),
    sys: context.getAttribLocation(program, 'aSys')
  }
  if (!vao || !buffer || Object.values(loc).some(value => value < 0)) {
    if (vao) context.deleteVertexArray(vao)
    if (buffer) context.deleteBuffer(buffer)
    context.deleteProgram(program)
    return null
  }
  context.bindVertexArray(vao)
  context.bindBuffer(context.ARRAY_BUFFER, buffer)
  const strideBytes = STRIDE * 4
  context.enableVertexAttribArray(loc.pos)
  context.vertexAttribPointer(loc.pos, 3, context.FLOAT, false, strideBytes, 0)
  context.enableVertexAttribArray(loc.size)
  context.vertexAttribPointer(loc.size, 1, context.FLOAT, false, strideBytes, 12)
  context.enableVertexAttribArray(loc.alpha)
  context.vertexAttribPointer(loc.alpha, 1, context.FLOAT, false, strideBytes, 16)
  context.enableVertexAttribArray(loc.cool)
  context.vertexAttribPointer(loc.cool, 1, context.FLOAT, false, strideBytes, 20)
  context.enableVertexAttribArray(loc.sys)
  context.vertexAttribPointer(loc.sys, 1, context.FLOAT, false, strideBytes, 24)
  context.bindVertexArray(null)

  const uniform = {
    res: context.getUniformLocation(program, 'uRes'),
    dpr: context.getUniformLocation(program, 'uDpr'),
    base: context.getUniformLocation(program, 'uBase'),
    zoom: context.getUniformLocation(program, 'uZoom'),
    cx: context.getUniformLocation(program, 'uCx'),
    cy: context.getUniformLocation(program, 'uCy'),
    yaw: context.getUniformLocation(program, 'uCamRight'),
    pitch: context.getUniformLocation(program, 'uCamUp'),
    forward: context.getUniformLocation(program, 'uCamForward'),
    focal: context.getUniformLocation(program, 'uFocal'),
    maxExtent: context.getUniformLocation(program, 'uMaxExtent'),
    macroLod: context.getUniformLocation(program, 'uMacroLod'),
    target: context.getUniformLocation(program, 'uTarget'),
    focusActive: context.getUniformLocation(program, 'uFocusActive'),
    focusIndex: context.getUniformLocation(program, 'uFocusIndex')
  }

  let count = 0
  let syncedLayout: GalaxyLayout | null = null
  let disposed = false
  let pixelWidth = 0
  let pixelHeight = 0

  const sync = (layout: GalaxyLayout) => {
    if (disposed || syncedLayout === layout) {
      return
    }
    const systemIndex = new Map(layout.systems.map((system, index) => [system.slug, index]))
    const data = new Float32Array(layout.dust.length * STRIDE)
    for (let index = 0; index < layout.dust.length; index += 1) {
      const dust = layout.dust[index]!
      const offset = index * STRIDE
      data[offset] = dust.x
      data[offset + 1] = dust.y
      data[offset + 2] = dust.z
      data[offset + 3] = dust.size
      data[offset + 4] = dust.alpha
      data[offset + 5] = dust.cool ? 1 : 0
      data[offset + 6] = systemIndex.get(dust.systemSlug) ?? 0
    }
    context.bindBuffer(context.ARRAY_BUFFER, buffer)
    context.bufferData(context.ARRAY_BUFFER, data, context.DYNAMIC_DRAW)
    count = layout.dust.length
    syncedLayout = layout
  }

  const draw: BeltRenderer['draw'] = ({ camera, layout, width, height, dpr, focusCore, focusNodeActive, density, rim = 0.9, reducedMotion = false, zoomFade = 1, macroLod = 0 }) => {
    if (disposed) {
      return
    }
    sync(layout)
    const canvasW = Math.max(1, Math.round(width * dpr))
    const canvasH = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== canvasW || canvas.height !== canvasH) {
      canvas.width = canvasW
      canvas.height = canvasH
    }
    if (pixelWidth !== canvasW || pixelHeight !== canvasH) {
      pixelWidth = canvasW
      pixelHeight = canvasH
      context.viewport(0, 0, canvasW, canvasH)
    }
    context.clearColor(0, 0, 0, 0)
    context.clear(context.COLOR_BUFFER_BIT)

    // Procedural drifting nebula behind the galactic disk (opaque fullscreen pass).
    context.disable(context.BLEND)
    context.useProgram(nebulaProgram)
    context.bindVertexArray(nebulaVao)
    const origin = projectCosmosPoint(0, 0, 0, camera)
    const radiusPx = Math.max(40, layout.maxExtent * camera.base * camera.zoom * origin.scale * 0.93)
    const centerX = origin.x / Math.max(1, width)
    const centerY = 1 - origin.y / Math.max(1, height)
    const radiusNorm = radiusPx / Math.max(1, height)
    const time = reducedMotion ? 0 : performance.now() / 1000
    const rig = cosmosCameraRig(camera)
    const parallaxX = reducedMotion ? 0 : -rig.forward.x * 0.22 - camera.tx * 0.008
    const parallaxY = reducedMotion ? 0 : rig.forward.z * 0.16 - camera.ty * 0.008
    context.uniform2f(nebulaUniform.res, canvasW, canvasH)
    context.uniform2f(nebulaUniform.center, centerX, centerY)
    context.uniform1f(nebulaUniform.radius, radiusNorm)
    context.uniform1f(nebulaUniform.time, time)
    context.uniform2f(nebulaUniform.parallax, parallaxX, parallaxY)
    context.uniform1f(nebulaUniform.rim, Math.max(0, Math.min(1, rim)))
    context.uniform1f(nebulaUniform.zoom, camera.zoom)
    if (backdropTexture) {
      context.activeTexture(context.TEXTURE0)
      context.bindTexture(context.TEXTURE_2D, backdropTexture)
      context.uniform1i(nebulaUniform.backdrop, 0)
      context.uniform1f(nebulaUniform.backdropAspect, backdropAspect)
      context.uniform1f(nebulaUniform.backdropMix, 0.1)
    }
    context.drawArrays(context.TRIANGLES, 0, 3)
    context.bindVertexArray(null)

    // Volumetric fullscreen galaxy pass: real 3D camera rays through a raymarched
    // disk (no ground quad, so no geometry/UV/zFar clipping at any zoom or pan).
    if (zoomFade > 0.01) {
      context.enable(context.BLEND)
      context.blendFunc(context.SRC_ALPHA, context.ONE_MINUS_SRC_ALPHA)
      context.useProgram(volumeProgram)
      context.bindVertexArray(volumeVao)
      context.uniform2f(volumeUniform.res, width, height)
      context.uniform1f(volumeUniform.dpr, dpr)
      context.uniform3f(volumeUniform.camPos, rig.position.x, rig.position.y, rig.position.z)
      context.uniform3f(volumeUniform.camRight, rig.right.x, rig.right.y, rig.right.z)
      context.uniform3f(volumeUniform.camUp, rig.up.x, rig.up.y, rig.up.z)
      context.uniform3f(volumeUniform.camForward, rig.forward.x, rig.forward.y, rig.forward.z)
      context.uniform1f(volumeUniform.focal, rig.focal)
      context.uniform1f(volumeUniform.base, camera.base)
      context.uniform1f(volumeUniform.zoom, camera.zoom)
      context.uniform1f(volumeUniform.cx, camera.cx)
      context.uniform1f(volumeUniform.cy, camera.cy)
      context.uniform1f(volumeUniform.radius, Math.max(1, layout.galaxyRadius || layout.maxExtent))
      context.uniform1f(volumeUniform.fade, zoomFade)
      context.uniform1f(volumeUniform.macroLod, Math.max(0, Math.min(1, macroLod)))
      context.uniform1f(volumeUniform.time, time)
      context.drawArrays(context.TRIANGLES, 0, 3)
      context.bindVertexArray(null)
      context.disable(context.BLEND)
    }

    if (count <= 0) {
      return
    }
    context.enable(context.BLEND)
    context.blendFunc(context.SRC_ALPHA, context.ONE_MINUS_SRC_ALPHA)
    context.useProgram(program)
    context.bindVertexArray(vao)
    context.uniform2f(uniform.res, width, height)
    context.uniform1f(uniform.dpr, dpr)
    context.uniform1f(uniform.base, camera.base)
    context.uniform1f(uniform.zoom, camera.zoom)
    context.uniform1f(uniform.cx, camera.cx)
    context.uniform1f(uniform.cy, camera.cy)
    context.uniform3f(uniform.yaw, rig.right.x, rig.right.y, rig.right.z)
    context.uniform3f(uniform.pitch, rig.up.x, rig.up.y, rig.up.z)
    context.uniform3f(uniform.forward, rig.forward.x, rig.forward.y, rig.forward.z)
    context.uniform1f(uniform.focal, rig.focal)
    context.uniform1f(uniform.maxExtent, layout.maxExtent)
    context.uniform1f(uniform.macroLod, Math.max(0, Math.min(1, macroLod)))
    context.uniform3f(uniform.target, camera.tx, camera.ty, camera.tz)
    const focusIndex = focusCore ? layout.systems.findIndex(system => system.slug === focusCore) : -1
    context.uniform1f(uniform.focusActive, focusIndex >= 0 ? 1 : 0)
    context.uniform1f(uniform.focusIndex, focusIndex >= 0 ? focusIndex : -99)
    const fraction = Math.max(0.08, Math.min(1, density))
    context.drawArrays(context.POINTS, 0, Math.max(1, Math.floor(count * fraction)))
    context.bindVertexArray(null)
    void focusNodeActive
  }

  const dispose = () => {
    if (disposed) {
      return
    }
    disposed = true
    try {
      context.bindVertexArray(null)
      context.deleteBuffer(buffer)
      context.deleteVertexArray(vao)
      context.deleteVertexArray(nebulaVao)
      context.deleteVertexArray(volumeVao)
      context.deleteProgram(program)
      context.deleteProgram(nebulaProgram)
      context.deleteProgram(volumeProgram)
      if (backdropTexture) {
        context.deleteTexture(backdropTexture)
        backdropTexture = null
      }
      context.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // context already gone
    }
  }

  return { sync, draw, dispose }
}
