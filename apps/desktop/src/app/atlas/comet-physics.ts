/** Deterministic 3D symplectic-Euler gravity for Atlas comets. Pure, no DOM. */

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface GravityMass {
  pos: Vec3
  mass: number
}

export interface CometBody {
  pos: Vec3
  vel: Vec3
  tail: Vec3[]
  age: number
  life: number
  brightness: number
  opacity: number
  dead: boolean
}

const EPS = 1e-6

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function scale(a: Vec3, k: number): Vec3 {
  return { x: a.x * k, y: a.y * k, z: a.z * k }
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function finiteVec(v: Vec3): Vec3 {
  return {
    x: Number.isFinite(v.x) ? v.x : 0,
    y: Number.isFinite(v.y) ? v.y : 0,
    z: Number.isFinite(v.z) ? v.z : 0
  }
}

/** a(r) = sum_i -G * M_i * (r - r_i) / (|r - r_i|^2 + eps^2)^(3/2). */
export function gravityAcceleration(
  pos: Vec3,
  masses: readonly GravityMass[],
  options: { gravitationalConstant?: number; softening?: number } = {}
): Vec3 {
  const G = options.gravitationalConstant ?? 0.85
  const softening = options.softening ?? 0.35
  const eps2 = softening * softening
  let ax = 0
  let ay = 0
  let az = 0
  for (const item of masses) {
    const dx = pos.x - item.pos.x
    const dy = pos.y - item.pos.y
    const dz = pos.z - item.pos.z
    const r2 = dx * dx + dy * dy + dz * dz + eps2
    const inv = 1 / Math.max(EPS, Math.pow(r2, 1.5))
    const factor = -G * Math.max(0, item.mass) * inv
    ax += dx * factor
    ay += dy * factor
    az += dz * factor
  }
  return finiteVec({ x: ax, y: ay, z: az })
}

export function nearestMassDistance(pos: Vec3, masses: readonly GravityMass[]): number {
  let best = Number.POSITIVE_INFINITY
  for (const item of masses) {
    const d = distance(pos, item.pos)
    if (Number.isFinite(d) && d < best) {
      best = d
    }
  }
  return Number.isFinite(best) ? best : 0
}

/** One symplectic Euler step: kick velocity, then drift position. */
export function stepComet(
  body: CometBody,
  masses: readonly GravityMass[],
  dt: number,
  options: { maxTail?: number; sunRadius?: number; gravitationalConstant?: number; softening?: number } = {}
): CometBody {
  const safeDt = Number.isFinite(dt) ? Math.max(0, Math.min(0.08, dt)) : 0
  const accel = gravityAcceleration(body.pos, masses, options)
  const vel = finiteVec(add(body.vel, scale(accel, safeDt)))
  const pos = finiteVec(add(body.pos, scale(vel, safeDt)))
  const nearest = nearestMassDistance(pos, masses)
  const maxTail = Math.max(2, Math.min(40, Math.round(options.maxTail ?? 30)))
  const tail = [...body.tail, pos].slice(-maxTail)
  const nextAge = body.age + safeDt
  const sunRadius = options.sunRadius ?? 0.22
  const dead = body.dead || nearest < sunRadius || nextAge >= body.life
  const brightness = Number.isFinite(body.brightness)
    ? Math.min(2.2, Math.max(1, 1 + 0.55 / (1 + nearest * nearest)))
    : 1
  // Fade in over ~1.7s from the 3D outer cloud, fade out over the last ~2s.
  const fadeIn = 1.7
  const fadeOut = 2
  const appear = Math.min(1, Math.max(0, nextAge / fadeIn))
  const disappear = Math.min(1, Math.max(0, (body.life - nextAge) / fadeOut))
  const opacity = Math.min(appear, disappear) ** 1.5
  return {
    pos,
    vel,
    tail,
    age: nextAge,
    life: body.life,
    brightness,
    opacity,
    dead
  }
}

/** Spawn a comet on a tangent orbit far from the suns, never with NaN. */
export function createComet(
  center: Vec3,
  radius: number,
  speed: number,
  angle: number,
  life = 26,
  tilt = 0.35
): CometBody {
  const safeRadius = Math.max(0.5, Number.isFinite(radius) ? radius : 5)
  const safeSpeed = Math.max(0.05, Number.isFinite(speed) ? speed : 0.6)
  const pos: Vec3 = {
    x: center.x + Math.cos(angle) * safeRadius,
    y: center.y + Math.sin(angle * 2.3) * safeRadius * Math.sin(tilt) * 0.35,
    z: center.z + Math.sin(angle) * safeRadius
  }
  const vel: Vec3 = {
    x: -Math.sin(angle) * safeSpeed,
    y: Math.cos(angle * 1.7) * safeSpeed * Math.sin(tilt) * 0.4,
    z: Math.cos(angle) * safeSpeed
  }
  return { pos, vel, tail: [pos], age: 0, life, brightness: 1, opacity: 0, dead: false }
}
