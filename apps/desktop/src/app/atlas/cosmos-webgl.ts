/**
 * Lazy WebGL2 asteroid-belt layer. Renders the galaxy dust sparkles on a
 * transparent canvas above the main Canvas 2D scene (rings, suns, stars and
 * HUD stay in Canvas 2D). If WebGL2 is unavailable the caller keeps its 2D
 * dust fallback. `dispose()` releases every GL resource on unmount.
 */

import type { GalaxyCamera, GalaxyLayout } from './cosmos-model'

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
uniform float uYaw;
uniform float uPitch;
uniform float uMaxExtent;
uniform vec3 uTarget;
uniform float uFocusActive;
uniform float uFocusIndex;
out float vAlpha;
out float vCool;
void main() {
  vec3 p = aPos - uTarget;
  float cy = cos(uYaw), sy = sin(uYaw), cp = cos(uPitch), sp = sin(uPitch);
  float xr = p.x * cy - p.z * sy;
  float zr = p.x * sy + p.z * cy;
  float yr = p.y * cp - zr * sp;
  float depth = p.y * sp + zr * cp;
  float persp = 11.5 / max(2.5, 11.5 - depth);
  float scale = uBase * uZoom * persp;
  vec2 screen = vec2(uCx + xr * scale, uCy + yr * scale);
  gl_Position = vec4(screen.x / uRes.x * 2.0 - 1.0, 1.0 - screen.y / uRes.y * 2.0, 0.0, 1.0);
  float depthNorm = clamp((depth + uMaxExtent) / (2.0 * uMaxExtent), 0.0, 1.0);
  float dim = (uFocusActive > 0.5 && abs(aSys - uFocusIndex) > 0.5) ? 0.35 : 1.0;
  vAlpha = aAlpha * (0.82 + 0.22 * depthNorm) * dim * (uFocusActive > 0.5 ? 0.55 : 1.0);
  vCool = aCool;
  float px = aSize * (0.8 + 0.3 * depthNorm);
  gl_PointSize = clamp(px, 0.65, 1.75) * uDpr;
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
  // Muted sand (#a99f86) and cold grey (#8a95a8); no neon, no additive white.
  vec3 warm = vec3(0.663, 0.624, 0.525);
  vec3 cool = vec3(0.541, 0.584, 0.659);
  vec3 color = mix(warm, cool, clamp(vCool, 0.0, 1.0));
  float alpha = clamp(vAlpha * soft, 0.0, 0.92);
  outColor = vec4(color, alpha);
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
    yaw: context.getUniformLocation(program, 'uYaw'),
    pitch: context.getUniformLocation(program, 'uPitch'),
    maxExtent: context.getUniformLocation(program, 'uMaxExtent'),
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

  const draw: BeltRenderer['draw'] = ({ camera, layout, width, height, dpr, focusCore, focusNodeActive, density }) => {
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
    context.uniform1f(uniform.yaw, camera.yaw)
    context.uniform1f(uniform.pitch, camera.pitch)
    context.uniform1f(uniform.maxExtent, layout.maxExtent)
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
      context.deleteProgram(program)
      context.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // context already gone
    }
  }

  return { sync, draw, dispose }
}
