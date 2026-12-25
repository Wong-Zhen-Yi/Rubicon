// Rubicon 3D Studio — unified Blender-inspired scene graph + Bob-Pipe compiler.
// Pure, zero-dependency data model, starter templates, scene mutation ops, and Bob-Pipe code generator.

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Axis = 'x' | 'y' | 'z';
export type AlignAnchor = 'min' | 'center' | 'max';

export const MATERIAL_PRESETS = [
  'steel', 'brushed_steel', 'chrome', 'aluminum', 'gold', 'brass', 'copper',
  'glass', 'water', 'plastic', 'rubber', 'ceramic', 'wood', 'walnut',
  'marble', 'concrete', 'fabric', 'neon',
] as const;
export type MaterialPreset = (typeof MATERIAL_PRESETS)[number];

export const SHADER_KINDS = [
  'checker', 'noise', 'marble', 'wood', 'gradient', 'brick', 'voronoi',
  'wave', 'stripes', 'alpine', 'windows', 'ripple',
] as const;
export type ShaderKind = (typeof SHADER_KINDS)[number];

export const BEVEL_EDGES = [
  'vertical', 'top_rim', 'bottom_rim', 'outer_rim', 'rim', 'convex', 'all',
] as const;
export type BevelEdges = (typeof BEVEL_EDGES)[number];

export interface Studio3DMaterial {
  name?: string;
  preset?: MaterialPreset | string;
  /** Hex string (#rrggbb) or linear [r, g, b] in 0..1. */
  color?: string | Vec3;
  metallic?: number;
  roughness?: number;
  transmission?: number;
  ior?: number;
  clearcoat?: number;
  sheen?: number;
  emissive?: string | Vec3;
  emission?: number;
  subsurface?: number;
  aniso?: number;
  wear?: number;
  dirt?: number;
  round?: number;
  shader?: ShaderKind | string;
  color2?: string | Vec3;
  scale?: number;
  bump?: number;
  lit?: number;
}

export type PrimitiveSpec =
  | { kind: 'box'; size: Vec3 }
  | { kind: 'cylinder'; radius: number; height: number; segments?: number; axis?: Axis }
  | { kind: 'cone'; radiusBottom: number; radiusTop: number; height: number; segments?: number }
  | { kind: 'sphere'; radius: number; segments?: number; rings?: number }
  | { kind: 'icosphere'; radius: number; subdivisions?: number }
  | { kind: 'torus'; majorRadius: number; minorRadius: number }
  | { kind: 'pipe'; outerRadius: number; innerRadius: number; height: number }
  | { kind: 'plane'; width: number; depth: number }
  | { kind: 'polygon'; sides: number; radius: number; height: number }
  | { kind: 'revolve'; profile: Vec2[]; segments?: number }
  | { kind: 'extrude'; points: Vec2[]; z0: number; z1: number; holes?: Vec2[][] }
  | { kind: 'tube'; points: Vec3[]; radius: number }
  | {
      kind: 'terrain';
      width: number;
      depth: number;
      height: number;
      res?: number;
      seed?: number;
      octaves?: number;
      ridged?: boolean;
      scale?: number;
    }
  | { kind: 'pipe_expr'; expr: string }
  | { kind: 'empty' };

export type Studio3DModifier =
  | { id: string; type: 'bevel'; enabled?: boolean; edges: BevelEdges; width: number; segments?: number }
  | {
      id: string;
      type: 'boolean';
      enabled?: boolean;
      op: 'union' | 'cut' | 'intersect';
      /** Either another object's id/name or an inline primitive cutter/part. */
      target?: string;
      primitive?: PrimitiveSpec;
      position?: Vec3;
      rotation?: Vec3;
      at?: Vec3[];
    }
  | { id: string; type: 'mirror'; enabled?: boolean; axis: Axis }
  | { id: string; type: 'array'; enabled?: boolean; count: number; step: Vec3 }
  | { id: string; type: 'radial'; enabled?: boolean; count: number; radius?: number; axis?: Axis }
  | { id: string; type: 'shell'; enabled?: boolean; thickness: number; openTop?: boolean }
  | { id: string; type: 'solidify'; enabled?: boolean; thickness: number }
  | { id: string; type: 'subsurf'; enabled?: boolean; levels: number }
  | { id: string; type: 'smooth'; enabled?: boolean; angle?: number }
  | { id: string; type: 'flat'; enabled?: boolean };

export interface Studio3DObjectMotion {
  /** Simple spin degrees per second around [x, y, z]. */
  spin?: Vec3;
  /** Sinusoidal bob amplitude [x, y, z] and frequency Hz. */
  bob?: { amplitude: Vec3; frequency: number };
  /** Raw Bob-Pipe rotation/move expression appended per-frame (uses `t`, `frame`, `frames`, `fps`). */
  pipeExpr?: string;
}

export interface Studio3DObject {
  id: string;
  name: string;
  /** 'solid' objects export as named parts; 'cutter' objects compile as `_name` intermediates for booleans. */
  role?: 'solid' | 'cutter';
  visible?: boolean;
  locked?: boolean;
  parent?: string;
  primitive: PrimitiveSpec;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  /** Optional snap-on-top of another object by id or name (`on(base)` in Bob). */
  on?: string;
  /** Optional alignment (`align(axis, anchor, value)`). */
  align?: { axis: Axis; anchor: AlignAnchor; value: number };
  modifiers: Studio3DModifier[];
  material: Studio3DMaterial;
  motion?: Studio3DObjectMotion;
}

export interface Studio3DLight {
  id: string;
  name: string;
  kind: 'point' | 'spot' | 'area' | 'sun';
  enabled?: boolean;
  position: Vec3;
  lookAt?: Vec3;
  color: string | Vec3;
  power: number;
  size?: number;
  radius?: number;
  angle?: number;
  blend?: number;
}

export interface Studio3DCamera {
  position: Vec3;
  lookAt: Vec3;
  fov: number;
  aperture?: number;
  focus?: number;
}

export interface Studio3DWorld {
  mode: 'studio' | 'physical' | 'gradient' | 'color';
  color?: string | Vec3;
  top?: string | Vec3;
  horizon?: string | Vec3;
  bottom?: string | Vec3;
  strength?: number;
  haze?: number;
  sunDir?: Vec3;
  sunStrength?: number;
  fog?: number;
  fogColor?: string | Vec3;
  fogHeight?: number;
  ground: boolean;
  groundColor?: string | Vec3;
  groundRoughness?: number;
  groundShader?: ShaderKind | string;
}

export interface Studio3DRenderSettings {
  width: number;
  height: number;
  spp: number;
  bounces: number;
  denoise: boolean;
  exposure: number;
  tonemap: 'aces' | 'filmic' | 'agx' | 'none';
  bloom: number;
  round: number;
  lens: number;
}

export interface Studio3DAnimation {
  frames: number;
  fps: number;
  orbitCamera?: boolean;
}

export interface Studio3DScene {
  version: 1;
  id: string;
  name: string;
  revision: number;
  units: 'm' | 'cm' | 'mm';
  mode: 'scene' | 'pipe';
  objects: Studio3DObject[];
  lights: Studio3DLight[];
  camera: Studio3DCamera;
  world: Studio3DWorld;
  render: Studio3DRenderSettings;
  animation: Studio3DAnimation;
  /** Optional custom Bob-Pipe code used directly when mode === 'pipe', or appended in 'scene' mode. */
  customPipe?: string;
  updatedAt: string;
}

export type Studio3DModifierInput = Studio3DModifier extends infer M
  ? M extends Studio3DModifier
    ? Omit<M, 'id'> & { id?: string }
    : never
  : never;

export type Studio3DOp =
  | { type: 'add_object'; object: Partial<Studio3DObject> & { primitive: PrimitiveSpec } }
  | { type: 'update_object'; id: string; patch: Partial<Omit<Studio3DObject, 'id'>> }
  | { type: 'rename_object'; id: string; name: string }
  | { type: 'transform_object'; id: string; position?: Vec3; rotation?: Vec3; scale?: Vec3; relative?: boolean }
  | { type: 'duplicate_object'; id: string; name?: string; offset?: Vec3 }
  | { type: 'delete_object'; id: string }
  | { type: 'add_modifier'; objectId: string; modifier: Studio3DModifierInput }
  | { type: 'update_modifier'; objectId: string; modifierId: string; patch: Record<string, unknown> }
  | { type: 'remove_modifier'; objectId: string; modifierId: string }
  | { type: 'reorder_modifier'; objectId: string; modifierId: string; index: number }
  | { type: 'set_material'; objectId: string; material: Partial<Studio3DMaterial>; replace?: boolean }
  | {
      type: 'boolean_op';
      targetId: string;
      op: 'union' | 'cut' | 'intersect';
      toolId?: string;
      primitive?: PrimitiveSpec;
      position?: Vec3;
      rotation?: Vec3;
      at?: Vec3[];
      hideTool?: boolean;
    }
  | { type: 'add_light'; light: Partial<Studio3DLight> & { kind: Studio3DLight['kind'] } }
  | { type: 'update_light'; id: string; patch: Partial<Omit<Studio3DLight, 'id'>> }
  | { type: 'delete_light'; id: string }
  | { type: 'set_camera'; camera: Partial<Studio3DCamera> }
  | { type: 'set_world'; world: Partial<Studio3DWorld> }
  | { type: 'set_render'; render: Partial<Studio3DRenderSettings> }
  | { type: 'set_animation'; animation: Partial<Studio3DAnimation> }
  | { type: 'set_pipe'; pipe: string; mode?: 'scene' | 'pipe' }
  | { type: 'set_meta'; name?: string; units?: 'm' | 'cm' | 'mm'; mode?: 'scene' | 'pipe' }
  | { type: 'load_preset'; preset: Studio3DPresetName }
  | { type: 'clear_scene' };

export const STUDIO3D_PRESETS = [
  'empty',
  'studio_pedestal',
  'mechanical_bracket',
  'chess_pawn',
  'desk_lamp',
  'architectural_arch',
] as const;
export type Studio3DPresetName = (typeof STUDIO3D_PRESETS)[number];

let idSeq = 1;
export function nextId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${(idSeq++).toString(36)}`;
}

export function clampNum(n: unknown, min: number, max: number, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

export function cleanVec3(v: unknown, fallback: Vec3 = [0, 0, 0]): Vec3 {
  if (!Array.isArray(v) || v.length !== 3) return [...fallback] as Vec3;
  return [
    Number.isFinite(Number(v[0])) ? Number(v[0]) : fallback[0],
    Number.isFinite(Number(v[1])) ? Number(v[1]) : fallback[1],
    Number.isFinite(Number(v[2])) ? Number(v[2]) : fallback[2],
  ];
}

/** Convert `#rrggbb` or `[r, g, b]` to normalized 0..1 RGB tuple. */
export function colorToRgb(c: string | Vec3 | undefined, fallback: Vec3 = [0.75, 0.77, 0.82]): Vec3 {
  if (Array.isArray(c) && c.length === 3 && c.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    const scale = c.some((n) => n > 1) ? 1 / 255 : 1;
    return [clampNum(c[0] * scale, 0, 1, fallback[0]), clampNum(c[1] * scale, 0, 1, fallback[1]), clampNum(c[2] * scale, 0, 1, fallback[2])];
  }
  if (typeof c === 'string') {
    const hex = c.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      return [
        parseInt(hex[0] + hex[0], 16) / 255,
        parseInt(hex[1] + hex[1], 16) / 255,
        parseInt(hex[2] + hex[2], 16) / 255,
      ];
    }
  }
  return [...fallback] as Vec3;
}

export function rgbToHex(rgb: Vec3): string {
  const ch = (v: number) => Math.round(clampNum(v, 0, 1, 0) * 255).toString(16).padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

/** Produce a valid Bob-Pipe identifier from a human-readable object name. */
export function sanitizeIdentifier(name: string, used: Set<string>, isPrivate = false): string {
  let base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!base || /^[0-9]/.test(base)) base = `part_${base || 'obj'}`;
  const reserved = new Set([
    'box', 'cyl', 'cone', 'sphere', 'icosphere', 'torus', 'pipe', 'plane', 'polygon',
    'revolve', 'extrude2d', 'tube', 'arc_tube', 'terrain', 'mat', 'light', 'camera',
    'world', 'render', 'ground', 'sun', 'def', 'for', 'in', 'if', 'else', 'true', 'false',
    't', 'frame', 'frames', 'fps', 'pi', 'x', 'y', 'z',
  ]);
  if (reserved.has(base)) base = `${base}_obj`;
  const prefix = isPrivate ? '_' : '';
  let candidate = `${prefix}${base}`;
  let idx = 2;
  while (used.has(candidate)) {
    candidate = `${prefix}${base}_${idx++}`;
  }
  used.add(candidate);
  return candidate;
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.abs(n) < 1e-9 ? 0 : Number(n.toFixed(6));
  return String(rounded);
}

function fmtVec3(v: Vec3): string {
  return `(${fmt(v[0])}, ${fmt(v[1])}, ${fmt(v[2])})`;
}

function fmtVec2(v: Vec2): string {
  return `(${fmt(v[0])}, ${fmt(v[1])})`;
}

function fmtRgb(c: string | Vec3): string {
  const [r, g, b] = colorToRgb(c);
  return `(${fmt(r)}, ${fmt(g)}, ${fmt(b)})`;
}

export function createEmptyScene(name = 'Untitled Scene', id = nextId('scene')): Studio3DScene {
  return {
    version: 1,
    id,
    name,
    revision: 1,
    units: 'm',
    mode: 'scene',
    objects: [],
    lights: [
      { id: 'key_light', name: 'Key Light', kind: 'area', enabled: true, position: [3.2, -3.6, 4.2], lookAt: [0, 0, 0.5], color: '#fff6ea', power: 450, size: 2.2 },
      { id: 'fill_light', name: 'Fill Light', kind: 'area', enabled: true, position: [-3.5, -1.8, 2.4], lookAt: [0, 0, 0.5], color: '#d8e8ff', power: 180, size: 3.0 },
    ],
    camera: { position: [2.8, -3.2, 2.1], lookAt: [0, 0, 0.45], fov: 36 },
    world: {
      mode: 'studio',
      top: '#242b38',
      horizon: '#1b2029',
      bottom: '#12151c',
      strength: 0.75,
      ground: true,
      groundColor: '#252932',
      groundRoughness: 0.55,
    },
    render: {
      width: 1024,
      height: 768,
      spp: 24,
      bounces: 6,
      denoise: true,
      exposure: 0,
      tonemap: 'agx',
      bloom: 0.08,
      round: 0.002,
      lens: 0,
    },
    animation: { frames: 1, fps: 24, orbitCamera: false },
    updatedAt: new Date().toISOString(),
  };
}

export function createPresetScene(preset: Studio3DPresetName, name?: string, id = nextId('scene')): Studio3DScene {
  const base = createEmptyScene(name || presetTitle(preset), id);
  if (preset === 'empty') return base;

  if (preset === 'studio_pedestal') {
    base.objects = [
      {
        id: 'pedestal',
        name: 'Pedestal',
        role: 'solid',
        visible: true,
        primitive: { kind: 'cylinder', radius: 0.65, height: 0.14, segments: 64 },
        position: [0, 0, 0.07],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [{ id: 'm_bev_1', type: 'bevel', enabled: true, edges: 'top_rim', width: 0.02, segments: 4 }],
        material: { preset: 'marble', color: '#dcd9d2', roughness: 0.25 },
      },
      {
        id: 'sculpture',
        name: 'Brass Knot',
        role: 'solid',
        visible: true,
        primitive: { kind: 'torus', majorRadius: 0.32, minorRadius: 0.11 },
        position: [0, 0, 0.56],
        rotation: [58, 0, 25],
        scale: [1, 1, 1],
        modifiers: [],
        material: { preset: 'brass', metallic: 1, roughness: 0.22 },
      },
      {
        id: 'core_orb',
        name: 'Glass Core',
        role: 'solid',
        visible: true,
        primitive: { kind: 'sphere', radius: 0.17, segments: 48, rings: 24 },
        position: [0, 0, 0.56],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [],
        material: { preset: 'glass', color: '#8ad4ff', transmission: 0.92, ior: 1.5, roughness: 0.04 },
      },
    ];
    base.camera = { position: [1.8, -2.1, 1.35], lookAt: [0, 0, 0.48], fov: 35 };
    return base;
  }

  if (preset === 'mechanical_bracket') {
    base.objects = [
      {
        id: 'plate',
        name: 'Mounting Plate',
        role: 'solid',
        visible: true,
        primitive: { kind: 'box', size: [0.24, 0.16, 0.022] },
        position: [0, 0, 0.011],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [
          { id: 'm1', type: 'bevel', enabled: true, edges: 'vertical', width: 0.018, segments: 6 },
          {
            id: 'm2',
            type: 'boolean',
            enabled: true,
            op: 'cut',
            primitive: { kind: 'cylinder', radius: 0.024, height: 0.05, segments: 48 },
            position: [0, 0, 0.011],
          },
          {
            id: 'm3',
            type: 'boolean',
            enabled: true,
            op: 'cut',
            primitive: { kind: 'cylinder', radius: 0.01, height: 0.05, segments: 32 },
            at: [[-0.088, -0.048, 0.011], [0.088, -0.048, 0.011], [-0.088, 0.048, 0.011], [0.088, 0.048, 0.011]],
          },
        ],
        material: { preset: 'brushed_steel', metallic: 1, roughness: 0.28, aniso: 0.65 },
      },
      {
        id: 'boss',
        name: 'Center Collar',
        role: 'solid',
        visible: true,
        primitive: { kind: 'pipe', outerRadius: 0.04, innerRadius: 0.024, height: 0.042 },
        position: [0, 0, 0.043],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [{ id: 'm4', type: 'bevel', enabled: true, edges: 'top_rim', width: 0.004, segments: 3 }],
        material: { preset: 'steel', metallic: 1, roughness: 0.22 },
      },
      {
        id: 'pin',
        name: 'Brass Pin',
        role: 'solid',
        visible: true,
        primitive: { kind: 'cylinder', radius: 0.021, height: 0.085, segments: 48 },
        position: [0, 0, 0.055],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [{ id: 'm5', type: 'bevel', enabled: true, edges: 'top_rim', width: 0.004, segments: 3 }],
        material: { preset: 'brass', metallic: 1, roughness: 0.2 },
      },
    ];
    base.camera = { position: [0.34, -0.38, 0.26], lookAt: [0, 0, 0.04], fov: 34 };
    return base;
  }

  if (preset === 'chess_pawn') {
    base.objects = [
      {
        id: 'pawn',
        name: 'Chess Pawn',
        role: 'solid',
        visible: true,
        primitive: {
          kind: 'revolve',
          segments: 64,
          profile: [
            [0.0, 0.0], [0.32, 0.0], [0.32, 0.05], [0.27, 0.09], [0.28, 0.13],
            [0.21, 0.17], [0.14, 0.36], [0.11, 0.56], [0.18, 0.60], [0.12, 0.65],
            [0.19, 0.78], [0.17, 0.90], [0.09, 0.97], [0.0, 1.0],
          ],
        },
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [],
        material: { preset: 'walnut', color: '#4c3222', roughness: 0.26, clearcoat: 0.45 },
      },
    ];
    base.camera = { position: [1.5, -1.8, 1.1], lookAt: [0, 0, 0.48], fov: 34 };
    return base;
  }

  if (preset === 'desk_lamp') {
    base.objects = [
      {
        id: 'base',
        name: 'Lamp Base',
        role: 'solid',
        visible: true,
        primitive: { kind: 'cylinder', radius: 0.14, height: 0.035, segments: 48 },
        position: [0, 0, 0.0175],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [{ id: 'm1', type: 'bevel', enabled: true, edges: 'top_rim', width: 0.01, segments: 4 }],
        material: { preset: 'brass', metallic: 1, roughness: 0.25 },
      },
      {
        id: 'stem',
        name: 'Neck Tube',
        role: 'solid',
        visible: true,
        primitive: {
          kind: 'tube',
          radius: 0.014,
          points: [[0, 0, 0.03], [0, 0.02, 0.32], [0, -0.06, 0.52], [0, -0.18, 0.48]],
        },
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [],
        material: { preset: 'brushed_steel', metallic: 1, roughness: 0.3 },
      },
      {
        id: 'shade',
        name: 'Lamp Shade',
        role: 'solid',
        visible: true,
        primitive: { kind: 'cone', radiusBottom: 0.13, radiusTop: 0.035, height: 0.16, segments: 48 },
        position: [0, -0.20, 0.40],
        rotation: [-18, 0, 0],
        scale: [1, 1, 1],
        modifiers: [{ id: 'm2', type: 'shell', enabled: true, thickness: 0.008, openTop: false }],
        material: { preset: 'ceramic', color: '#27463e', roughness: 0.32, clearcoat: 0.35 },
      },
      {
        id: 'bulb',
        name: 'Warm Bulb',
        role: 'solid',
        visible: true,
        primitive: { kind: 'sphere', radius: 0.038, segments: 24, rings: 16 },
        position: [0, -0.19, 0.38],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        modifiers: [],
        material: { color: '#fff1d0', emissive: '#ffdf9e', emission: 14, roughness: 0.2 },
      },
    ];
    base.camera = { position: [0.85, -0.95, 0.58], lookAt: [0, -0.06, 0.28], fov: 36 };
    return base;
  }

  // architectural_arch
  base.objects = [
    {
      id: 'plinth',
      name: 'Stone Plinth',
      role: 'solid',
      visible: true,
      primitive: { kind: 'box', size: [2.4, 1.4, 0.18] },
      position: [0, 0, 0.09],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      modifiers: [{ id: 'm1', type: 'bevel', enabled: true, edges: 'top_rim', width: 0.02, segments: 3 }],
      material: { preset: 'concrete', color: '#8f9399', roughness: 0.8 },
    },
    {
      id: 'arch_wall',
      name: 'Arch Wall',
      role: 'solid',
      visible: true,
      primitive: { kind: 'box', size: [1.8, 0.42, 1.9] },
      position: [0, 0, 1.13],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      modifiers: [
        {
          id: 'm2',
          type: 'boolean',
          enabled: true,
          op: 'cut',
          primitive: { kind: 'box', size: [0.92, 0.8, 1.1] },
          position: [0, 0, 0.72],
        },
        {
          id: 'm3',
          type: 'boolean',
          enabled: true,
          op: 'cut',
          primitive: { kind: 'cylinder', radius: 0.46, height: 0.8, segments: 48, axis: 'y' },
          position: [0, 0, 1.27],
        },
        { id: 'm4', type: 'bevel', enabled: true, edges: 'vertical', width: 0.03, segments: 3 },
      ],
      material: { preset: 'marble', color: '#e6dfd4', roughness: 0.35 },
    },
  ];
  base.world = { mode: 'physical', haze: 2.2, sunDir: [0.55, -0.6, 0.6], sunStrength: 3.5, ground: true, groundColor: '#56595e', groundRoughness: 0.85 };
  base.camera = { position: [3.2, -3.8, 1.85], lookAt: [0, 0, 1.0], fov: 36 };
  return base;
}

function presetTitle(p: Studio3DPresetName): string {
  return p.split('_').map((s) => s[0].toUpperCase() + s.slice(1)).join(' ');
}

function findObjectIndex(scene: Studio3DScene, idOrName: string): number {
  const exact = scene.objects.findIndex((o) => o.id === idOrName);
  if (exact >= 0) return exact;
  return scene.objects.findIndex((o) => o.name.toLowerCase() === idOrName.toLowerCase());
}

/** Pure immutable application of a Studio3DOp. Throws descriptive errors for invalid references. */
export function applyStudio3DOp(prev: Studio3DScene, op: Studio3DOp): Studio3DScene {
  const scene: Studio3DScene = structuredClone(prev);

  switch (op.type) {
    case 'add_object': {
      const id = op.object.id?.trim() || nextId('obj');
      if (scene.objects.some((o) => o.id === id)) throw new Error(`Object id "${id}" already exists.`);
      const defaultName = op.object.name?.trim() || `${op.object.primitive.kind[0].toUpperCase()}${op.object.primitive.kind.slice(1)} ${scene.objects.length + 1}`;
      const obj: Studio3DObject = {
        id,
        name: defaultName,
        role: op.object.role === 'cutter' ? 'cutter' : 'solid',
        visible: op.object.visible !== false,
        locked: Boolean(op.object.locked),
        ...(op.object.parent ? { parent: op.object.parent } : {}),
        primitive: op.object.primitive,
        position: cleanVec3(op.object.position, [0, 0, 0]),
        rotation: cleanVec3(op.object.rotation, [0, 0, 0]),
        scale: cleanVec3(op.object.scale, [1, 1, 1]),
        ...(op.object.on ? { on: op.object.on } : {}),
        ...(op.object.align ? { align: op.object.align } : {}),
        modifiers: Array.isArray(op.object.modifiers)
          ? op.object.modifiers.map((m) => ({ ...m, id: m.id || nextId('mod') }))
          : [],
        material: op.object.material ? { ...op.object.material } : { color: '#b8bcc6', metallic: 0.08, roughness: 0.45 },
        ...(op.object.motion ? { motion: op.object.motion } : {}),
      };
      scene.objects.push(obj);
      break;
    }

    case 'update_object': {
      const idx = findObjectIndex(scene, op.id);
      if (idx < 0) throw new Error(`Object "${op.id}" not found.`);
      const target = scene.objects[idx];
      if (target.locked && op.patch.locked !== false) throw new Error(`Object "${target.name}" is locked.`);
      const patch = op.patch;
      if (patch.name !== undefined) target.name = String(patch.name).trim() || target.name;
      if (patch.role !== undefined) target.role = patch.role === 'cutter' ? 'cutter' : 'solid';
      if (patch.visible !== undefined) target.visible = Boolean(patch.visible);
      if (patch.locked !== undefined) target.locked = Boolean(patch.locked);
      if (patch.parent !== undefined) target.parent = patch.parent || undefined;
      if (patch.primitive !== undefined) target.primitive = patch.primitive;
      if (patch.position !== undefined) target.position = cleanVec3(patch.position, target.position);
      if (patch.rotation !== undefined) target.rotation = cleanVec3(patch.rotation, target.rotation);
      if (patch.scale !== undefined) target.scale = cleanVec3(patch.scale, target.scale);
      if (patch.on !== undefined) target.on = patch.on || undefined;
      if (patch.align !== undefined) target.align = patch.align || undefined;
      if (patch.modifiers !== undefined) target.modifiers = patch.modifiers.map((m) => ({ ...m, id: m.id || nextId('mod') }));
      if (patch.material !== undefined) target.material = { ...target.material, ...patch.material };
      if (patch.motion !== undefined) target.motion = patch.motion || undefined;
      break;
    }

    case 'rename_object': {
      const idx = findObjectIndex(scene, op.id);
      if (idx < 0) throw new Error(`Object "${op.id}" not found.`);
      const next = op.name.trim();
      if (!next) throw new Error('Object name cannot be empty.');
      scene.objects[idx].name = next;
      break;
    }

    case 'transform_object': {
      const idx = findObjectIndex(scene, op.id);
      if (idx < 0) throw new Error(`Object "${op.id}" not found.`);
      const target = scene.objects[idx];
      if (target.locked) throw new Error(`Object "${target.name}" is locked.`);
      if (op.position) {
        const p = cleanVec3(op.position);
        target.position = op.relative
          ? [target.position[0] + p[0], target.position[1] + p[1], target.position[2] + p[2]]
          : p;
      }
      if (op.rotation) {
        const r = cleanVec3(op.rotation);
        target.rotation = op.relative
          ? [target.rotation[0] + r[0], target.rotation[1] + r[1], target.rotation[2] + r[2]]
          : r;
      }
      if (op.scale) {
        const s = cleanVec3(op.scale, [1, 1, 1]);
        target.scale = op.relative
          ? [target.scale[0] * s[0], target.scale[1] * s[1], target.scale[2] * s[2]]
          : s;
      }
      break;
    }

    case 'duplicate_object': {
      const idx = findObjectIndex(scene, op.id);
      if (idx < 0) throw new Error(`Object "${op.id}" not found.`);
      const copy = structuredClone(scene.objects[idx]);
      copy.id = nextId('obj');
      copy.name = op.name?.trim() || `${copy.name} Copy`;
      copy.locked = false;
      copy.modifiers = copy.modifiers.map((m) => ({ ...m, id: nextId('mod') }));
      const off = cleanVec3(op.offset, [0.25, 0, 0]);
      copy.position = [copy.position[0] + off[0], copy.position[1] + off[1], copy.position[2] + off[2]];
      scene.objects.push(copy);
      break;
    }

    case 'delete_object': {
      const idx = findObjectIndex(scene, op.id);
      if (idx < 0) throw new Error(`Object "${op.id}" not found.`);
      if (scene.objects[idx].locked) throw new Error(`Object "${scene.objects[idx].name}" is locked.`);
      scene.objects.splice(idx, 1);
      break;
    }

    case 'add_modifier': {
      const idx = findObjectIndex(scene, op.objectId);
      if (idx < 0) throw new Error(`Object "${op.objectId}" not found.`);
      const mod = { ...op.modifier, id: op.modifier.id || nextId('mod'), enabled: op.modifier.enabled !== false } as Studio3DModifier;
      scene.objects[idx].modifiers.push(mod);
      break;
    }

    case 'update_modifier': {
      const idx = findObjectIndex(scene, op.objectId);
      if (idx < 0) throw new Error(`Object "${op.objectId}" not found.`);
      const mIdx = scene.objects[idx].modifiers.findIndex((m) => m.id === op.modifierId);
      if (mIdx < 0) throw new Error(`Modifier "${op.modifierId}" not found.`);
      scene.objects[idx].modifiers[mIdx] = { ...scene.objects[idx].modifiers[mIdx], ...op.patch, id: op.modifierId } as Studio3DModifier;
      break;
    }

    case 'remove_modifier': {
      const idx = findObjectIndex(scene, op.objectId);
      if (idx < 0) throw new Error(`Object "${op.objectId}" not found.`);
      const mIdx = scene.objects[idx].modifiers.findIndex((m) => m.id === op.modifierId);
      if (mIdx < 0) throw new Error(`Modifier "${op.modifierId}" not found.`);
      scene.objects[idx].modifiers.splice(mIdx, 1);
      break;
    }

    case 'reorder_modifier': {
      const idx = findObjectIndex(scene, op.objectId);
      if (idx < 0) throw new Error(`Object "${op.objectId}" not found.`);
      const mods = scene.objects[idx].modifiers;
      const from = mods.findIndex((m) => m.id === op.modifierId);
      if (from < 0) throw new Error(`Modifier "${op.modifierId}" not found.`);
      const [item] = mods.splice(from, 1);
      const to = Math.max(0, Math.min(mods.length, Math.trunc(op.index)));
      mods.splice(to, 0, item);
      break;
    }

    case 'set_material': {
      const idx = findObjectIndex(scene, op.objectId);
      if (idx < 0) throw new Error(`Object "${op.objectId}" not found.`);
      scene.objects[idx].material = op.replace
        ? { ...op.material }
        : { ...scene.objects[idx].material, ...op.material };
      break;
    }

    case 'boolean_op': {
      const tIdx = findObjectIndex(scene, op.targetId);
      if (tIdx < 0) throw new Error(`Target object "${op.targetId}" not found.`);
      let targetRef: string | undefined;
      if (op.toolId) {
        const toolIdx = findObjectIndex(scene, op.toolId);
        if (toolIdx < 0) throw new Error(`Tool object "${op.toolId}" not found.`);
        if (toolIdx === tIdx) throw new Error('Cannot apply boolean with an object against itself.');
        targetRef = scene.objects[toolIdx].id;
        if (op.hideTool !== false) scene.objects[toolIdx].role = 'cutter';
      } else if (!op.primitive) {
        throw new Error('Boolean operation requires either toolId or an inline primitive.');
      }
      scene.objects[tIdx].modifiers.push({
        id: nextId('bool'),
        type: 'boolean',
        enabled: true,
        op: op.op,
        ...(targetRef ? { target: targetRef } : {}),
        ...(op.primitive ? { primitive: op.primitive } : {}),
        ...(op.position ? { position: cleanVec3(op.position) } : {}),
        ...(op.rotation ? { rotation: cleanVec3(op.rotation) } : {}),
        ...(op.at ? { at: op.at.map((p) => cleanVec3(p)) } : {}),
      });
      break;
    }

    case 'add_light': {
      const id = op.light.id?.trim() || nextId('light');
      scene.lights.push({
        id,
        name: op.light.name?.trim() || `${op.light.kind[0].toUpperCase()}${op.light.kind.slice(1)} Light`,
        kind: op.light.kind,
        enabled: op.light.enabled !== false,
        position: cleanVec3(op.light.position, [3, -3, 4]),
        lookAt: op.light.lookAt ? cleanVec3(op.light.lookAt) : [0, 0, 0],
        color: op.light.color ?? '#ffffff',
        power: clampNum(op.light.power, 0, 100000, 300),
        size: op.light.size,
        radius: op.light.radius,
        angle: op.light.angle,
        blend: op.light.blend,
      });
      break;
    }

    case 'update_light': {
      const idx = scene.lights.findIndex((l) => l.id === op.id || l.name.toLowerCase() === op.id.toLowerCase());
      if (idx < 0) throw new Error(`Light "${op.id}" not found.`);
      scene.lights[idx] = { ...scene.lights[idx], ...op.patch, id: scene.lights[idx].id };
      break;
    }

    case 'delete_light': {
      const idx = scene.lights.findIndex((l) => l.id === op.id || l.name.toLowerCase() === op.id.toLowerCase());
      if (idx < 0) throw new Error(`Light "${op.id}" not found.`);
      scene.lights.splice(idx, 1);
      break;
    }

    case 'set_camera': {
      scene.camera = {
        ...scene.camera,
        ...op.camera,
        position: op.camera.position ? cleanVec3(op.camera.position, scene.camera.position) : scene.camera.position,
        lookAt: op.camera.lookAt ? cleanVec3(op.camera.lookAt, scene.camera.lookAt) : scene.camera.lookAt,
        fov: clampNum(op.camera.fov ?? scene.camera.fov, 5, 140, 36),
      };
      break;
    }

    case 'set_world': {
      scene.world = { ...scene.world, ...op.world };
      break;
    }

    case 'set_render': {
      scene.render = {
        ...scene.render,
        ...op.render,
        width: Math.round(clampNum(op.render.width ?? scene.render.width, 128, 4096, 1024)),
        height: Math.round(clampNum(op.render.height ?? scene.render.height, 128, 4096, 768)),
        spp: Math.round(clampNum(op.render.spp ?? scene.render.spp, 1, 1024, 24)),
        bounces: Math.round(clampNum(op.render.bounces ?? scene.render.bounces, 1, 32, 6)),
      };
      break;
    }

    case 'set_animation': {
      scene.animation = {
        ...scene.animation,
        ...op.animation,
        frames: Math.round(clampNum(op.animation.frames ?? scene.animation.frames, 1, 600, 1)),
        fps: Math.round(clampNum(op.animation.fps ?? scene.animation.fps, 1, 120, 24)),
      };
      break;
    }

    case 'set_pipe': {
      scene.customPipe = op.pipe;
      if (op.mode) scene.mode = op.mode;
      break;
    }

    case 'set_meta': {
      if (op.name !== undefined && op.name.trim()) scene.name = op.name.trim();
      if (op.units !== undefined) scene.units = op.units;
      if (op.mode !== undefined) scene.mode = op.mode;
      break;
    }

    case 'load_preset': {
      const fresh = createPresetScene(op.preset, scene.name, scene.id);
      fresh.revision = prev.revision + 1;
      fresh.updatedAt = new Date().toISOString();
      return fresh;
    }

    case 'clear_scene': {
      scene.objects = [];
      scene.customPipe = '';
      break;
    }

    default:
      throw new Error(`Unknown Studio3D operation: ${(op as { type?: string }).type}`);
  }

  scene.revision = prev.revision + 1;
  scene.updatedAt = new Date().toISOString();
  return scene;
}

// ---------- Bob-Pipe compiler ----------

function compilePrimitive(p: PrimitiveSpec): string {
  switch (p.kind) {
    case 'box':
      return `box(${fmt(p.size[0])}, ${fmt(p.size[1])}, ${fmt(p.size[2])})`;
    case 'cylinder': {
      const args = [fmt(p.radius), fmt(p.height)];
      if (p.segments) args.push(`segs=${Math.max(3, Math.round(p.segments))}`);
      if (p.axis && p.axis !== 'z') args.push(`axis="${p.axis}"`);
      return `cyl(${args.join(', ')})`;
    }
    case 'cone': {
      const args = [fmt(p.radiusBottom), fmt(p.radiusTop), fmt(p.height)];
      if (p.segments) args.push(`segs=${Math.max(3, Math.round(p.segments))}`);
      return `cone(${args.join(', ')})`;
    }
    case 'sphere': {
      const args = [fmt(p.radius)];
      if (p.segments) args.push(`segs=${Math.max(6, Math.round(p.segments))}`);
      if (p.rings) args.push(`rings=${Math.max(4, Math.round(p.rings))}`);
      return `sphere(${args.join(', ')})`;
    }
    case 'icosphere':
      return `icosphere(${fmt(p.radius)}, ${Math.max(0, Math.min(5, Math.round(p.subdivisions ?? 2)))})`;
    case 'torus':
      return `torus(${fmt(p.majorRadius)}, ${fmt(p.minorRadius)})`;
    case 'pipe':
      return `pipe(${fmt(p.outerRadius)}, ${fmt(p.innerRadius)}, ${fmt(p.height)})`;
    case 'plane':
      return `plane(${fmt(p.width)}, ${fmt(p.depth)})`;
    case 'polygon':
      return `polygon(${Math.max(3, Math.round(p.sides))}, ${fmt(p.radius)}, ${fmt(p.height)})`;
    case 'revolve': {
      const pts = p.profile.map(fmtVec2).join(', ');
      return `revolve([${pts}], segs=${Math.max(6, Math.round(p.segments ?? 48))})`;
    }
    case 'extrude': {
      const pts = p.points.map(fmtVec2).join(', ');
      const holes = p.holes?.length ? `, holes=[${p.holes.map((h) => `[${h.map(fmtVec2).join(', ')}]`).join(', ')}]` : '';
      return `extrude2d([${pts}], ${fmt(p.z0)}, ${fmt(p.z1)}${holes})`;
    }
    case 'tube': {
      const pts = p.points.map(fmtVec3).join(', ');
      return `tube([${pts}], ${fmt(p.radius)})`;
    }
    case 'terrain': {
      const args = [fmt(p.width), fmt(p.depth), fmt(p.height)];
      if (p.res) args.push(`res=${Math.max(8, Math.min(512, Math.round(p.res)))}`);
      if (p.seed !== undefined) args.push(`seed=${Math.round(p.seed)}`);
      if (p.octaves !== undefined) args.push(`octaves=${Math.round(p.octaves)}`);
      if (p.ridged) args.push('ridged=true');
      if (p.scale !== undefined) args.push(`scale=${fmt(p.scale)}`);
      return `terrain(${args.join(', ')})`;
    }
    case 'pipe_expr':
      return p.expr.trim() || 'box(0.5, 0.5, 0.5)';
    case 'empty':
      return 'box(0.001, 0.001, 0.001)';
  }
}

function compileMaterial(mat: Studio3DMaterial): string | null {
  const args: string[] = [];
  const baseName = mat.preset || mat.name || 'material';
  args.push(JSON.stringify(baseName));
  if (mat.color !== undefined) args.push(`color=${fmtRgb(mat.color)}`);
  if (mat.metallic !== undefined) args.push(`metallic=${fmt(mat.metallic)}`);
  if (mat.roughness !== undefined) args.push(`roughness=${fmt(mat.roughness)}`);
  if (mat.transmission !== undefined) args.push(`transmission=${fmt(mat.transmission)}`);
  if (mat.ior !== undefined) args.push(`ior=${fmt(mat.ior)}`);
  if (mat.clearcoat !== undefined) args.push(`clearcoat=${fmt(mat.clearcoat)}`);
  if (mat.sheen !== undefined) args.push(`sheen=${fmt(mat.sheen)}`);
  if (mat.emissive !== undefined) args.push(`emissive=${fmtRgb(mat.emissive)}`);
  if (mat.emission !== undefined) args.push(`emission=${fmt(mat.emission)}`);
  if (mat.subsurface !== undefined) args.push(`subsurface=${fmt(mat.subsurface)}`);
  if (mat.aniso !== undefined) args.push(`aniso=${fmt(mat.aniso)}`);
  if (mat.wear !== undefined) args.push(`wear=${fmt(mat.wear)}`);
  if (mat.dirt !== undefined) args.push(`dirt=${fmt(mat.dirt)}`);
  if (mat.round !== undefined) args.push(`round=${fmt(mat.round)}`);
  if (mat.shader) args.push(`shader=${JSON.stringify(mat.shader)}`);
  if (mat.color2 !== undefined) args.push(`color2=${fmtRgb(mat.color2)}`);
  if (mat.scale !== undefined) args.push(`scale=${fmt(mat.scale)}`);
  if (mat.bump !== undefined) args.push(`bump=${fmt(mat.bump)}`);
  if (mat.lit !== undefined) args.push(`lit=${fmt(mat.lit)}`);
  if (args.length === 1 && !mat.preset && !mat.name) return null;
  return `mat(${args.join(', ')})`;
}

/**
 * Compile a Rubicon 3D Studio scene into idiomatic Bob-Pipe source code.
 * Returns both the `.pipe` source and a map of objectId -> compiled Bob identifier.
 */
export function compileSceneToPipe(scene: Studio3DScene): { pipe: string; symbols: Map<string, string> } {
  if (scene.mode === 'pipe' && scene.customPipe?.trim()) {
    return { pipe: scene.customPipe.trim() + '\n', symbols: new Map() };
  }

  const lines: string[] = [
    `# Rubicon 3D Studio — ${scene.name} (rev ${scene.revision})`,
  ];
  if (scene.units !== 'm') {
    lines.push(`units(${JSON.stringify(scene.units)})`);
  }

  const used = new Set<string>();
  const symbols = new Map<string, string>();

  // Assign stable identifiers first so booleans and `on()` references resolve cleanly.
  // Cutters / hidden objects compile with a `_` prefix so Bob excludes them from exported named parts.
  for (const obj of scene.objects) {
    const isPrivate = obj.role === 'cutter' || obj.visible === false || obj.primitive.kind === 'empty';
    symbols.set(obj.id, sanitizeIdentifier(obj.name, used, isPrivate));
  }

  // Emit cutters before solids so solid modifiers can reference them.
  const ordered = [
    ...scene.objects.filter((o) => o.role === 'cutter' || o.visible === false),
    ...scene.objects.filter((o) => o.role !== 'cutter' && o.visible !== false),
  ];

  for (const obj of ordered) {
    if (obj.primitive.kind === 'empty') continue;
    const sym = symbols.get(obj.id)!;
    const steps: string[] = [compilePrimitive(obj.primitive)];

    // Apply object scale / rotation / position in Blender order (scale -> rot -> move)
    if (obj.scale[0] !== 1 || obj.scale[1] !== 1 || obj.scale[2] !== 1) {
      if (obj.scale[0] === obj.scale[1] && obj.scale[1] === obj.scale[2]) {
        steps.push(`scale(${fmt(obj.scale[0])})`);
      } else {
        steps.push(`scale(${fmt(obj.scale[0])}, ${fmt(obj.scale[1])}, ${fmt(obj.scale[2])})`);
      }
    }
    if (obj.rotation[0] !== 0 || obj.rotation[1] !== 0 || obj.rotation[2] !== 0) {
      steps.push(`rot(${fmt(obj.rotation[0])}, ${fmt(obj.rotation[1])}, ${fmt(obj.rotation[2])})`);
    }
    if (obj.position[0] !== 0 || obj.position[1] !== 0 || obj.position[2] !== 0) {
      steps.push(`move(${fmt(obj.position[0])}, ${fmt(obj.position[1])}, ${fmt(obj.position[2])})`);
    }
    if (obj.on) {
      const baseSym = symbols.get(obj.on) ?? [...symbols.entries()].find(([k]) => {
        const match = scene.objects.find((o) => o.id === k);
        return match?.name.toLowerCase() === obj.on!.toLowerCase();
      })?.[1];
      if (baseSym) steps.push(`on(${baseSym})`);
    }
    if (obj.align) {
      steps.push(`align(${JSON.stringify(obj.align.axis)}, ${JSON.stringify(obj.align.anchor)}, ${fmt(obj.align.value)})`);
    }

    // Modifier stack
    for (const mod of obj.modifiers) {
      if (mod.enabled === false) continue;
      switch (mod.type) {
        case 'bevel':
          steps.push(`bevel(${mod.edges}, ${fmt(mod.width)}, segs=${Math.max(1, Math.round(mod.segments ?? 3))})`);
          break;
        case 'boolean': {
          const fn = mod.op === 'union' ? 'add' : mod.op === 'cut' ? 'cut' : 'intersect';
          let rhs = '';
          if (mod.target) {
            const targetSym = symbols.get(mod.target) ?? [...symbols.entries()].find(([k]) => {
              const match = scene.objects.find((o) => o.id === k);
              return match?.name.toLowerCase() === mod.target!.toLowerCase();
            })?.[1];
            if (!targetSym) break;
            rhs = targetSym;
          } else if (mod.primitive) {
            const sub: string[] = [compilePrimitive(mod.primitive)];
            if (mod.rotation && (mod.rotation[0] || mod.rotation[1] || mod.rotation[2])) {
              sub.push(`rot(${fmt(mod.rotation[0])}, ${fmt(mod.rotation[1])}, ${fmt(mod.rotation[2])})`);
            }
            if (mod.position && !mod.at?.length && (mod.position[0] || mod.position[1] || mod.position[2])) {
              sub.push(`move(${fmt(mod.position[0])}, ${fmt(mod.position[1])}, ${fmt(mod.position[2])})`);
            }
            rhs = sub.join(' | ');
          } else {
            break;
          }
          if (mod.at?.length && fn !== 'intersect') {
            steps.push(`${fn}(${rhs}, at=[${mod.at.map(fmtVec3).join(', ')}])`);
          } else {
            steps.push(`${fn}(${rhs})`);
          }
          break;
        }
        case 'mirror':
          steps.push(`mirror(${mod.axis})`);
          break;
        case 'array':
          steps.push(`array(${Math.max(1, Math.round(mod.count))}, ${fmtVec3(mod.step)})`);
          break;
        case 'radial': {
          const rArgs = [String(Math.max(2, Math.round(mod.count)))];
          if (mod.radius !== undefined) rArgs.push(`r=${fmt(mod.radius)}`);
          if (mod.axis && mod.axis !== 'z') rArgs.push(`axis=${mod.axis}`);
          steps.push(`radial(${rArgs.join(', ')})`);
          break;
        }
        case 'shell':
          steps.push(`shell(${fmt(mod.thickness)}, open_top=${mod.openTop !== false ? 'true' : 'false'})`);
          break;
        case 'solidify':
          steps.push(`solidify(${fmt(mod.thickness)})`);
          break;
        case 'subsurf':
          steps.push(`subsurf(${Math.max(1, Math.min(4, Math.round(mod.levels)))})`);
          break;
        case 'smooth':
          steps.push(`smooth(angle=${fmt(mod.angle ?? 35)})`);
          break;
        case 'flat':
          steps.push('flat()');
          break;
      }
    }

    // Motion / animation
    if (obj.motion) {
      if (obj.motion.spin && (obj.motion.spin[0] || obj.motion.spin[1] || obj.motion.spin[2])) {
        const [sx, sy, sz] = obj.motion.spin;
        steps.push(`rot(${fmt(sx)} * t, ${fmt(sy)} * t, ${fmt(sz)} * t)`);
      }
      if (obj.motion.bob) {
        const [ax, ay, az] = obj.motion.bob.amplitude;
        const f = obj.motion.bob.frequency;
        const wave = `sin(radians(360 * ${fmt(f)} * t))`;
        steps.push(`move(${fmt(ax)} * ${wave}, ${fmt(ay)} * ${wave}, ${fmt(az)} * ${wave})`);
      }
      if (obj.motion.pipeExpr?.trim()) {
        steps.push(obj.motion.pipeExpr.trim());
      }
    }

    // Material (only on visible solids)
    if (obj.role !== 'cutter' && obj.visible !== false) {
      const matCall = compileMaterial(obj.material);
      if (matCall) steps.push(matCall);
    }

    lines.push(`${sym} = ${steps.join('\n  | ')}`);
  }

  // Optional custom pipe appendix
  if (scene.customPipe?.trim()) {
    lines.push('', '# Custom Pipe', scene.customPipe.trim());
  }

  // Lights
  for (const light of scene.lights) {
    if (light.enabled === false) continue;
    const args: string[] = [
      JSON.stringify(light.kind),
      `at=${fmtVec3(light.position)}`,
      ...(light.lookAt ? [`look=${fmtVec3(light.lookAt)}`] : []),
      `color=${fmtRgb(light.color)}`,
      `power=${fmt(light.power)}`,
    ];
    if (light.size !== undefined) args.push(`size=${fmt(light.size)}`);
    if (light.radius !== undefined) args.push(`radius=${fmt(light.radius)}`);
    if (light.angle !== undefined) args.push(`angle=${fmt(light.angle)}`);
    if (light.blend !== undefined) args.push(`blend=${fmt(light.blend)}`);
    lines.push(`light(${args.join(', ')})`);
  }

  // World
  const w = scene.world;
  if (w.mode === 'physical') {
    const args = [`physical=${fmt(w.haze ?? 2.0)}`];
    if (w.sunDir) args.push(`sun=${fmtVec3(w.sunDir)}`);
    if (w.sunStrength !== undefined) args.push(`sun_strength=${fmt(w.sunStrength)}`);
    if (w.fog) args.push(`fog=${fmt(w.fog)}`);
    if (w.fogHeight) args.push(`fog_height=${fmt(w.fogHeight)}`);
    lines.push(`world(${args.join(', ')})`);
  } else if (w.mode === 'gradient' || w.mode === 'studio') {
    const args: string[] = [];
    if (w.top) args.push(`top=${fmtRgb(w.top)}`);
    if (w.horizon) args.push(`horizon=${fmtRgb(w.horizon)}`);
    if (w.bottom) args.push(`bottom=${fmtRgb(w.bottom)}`);
    if (w.strength !== undefined) args.push(`strength=${fmt(w.strength)}`);
    if (args.length) lines.push(`world(${args.join(', ')})`);
  } else if (w.mode === 'color' && w.color) {
    lines.push(`world(color=${fmtRgb(w.color)}, strength=${fmt(w.strength ?? 1)})`);
  }

  if (w.ground) {
    const gArgs: string[] = [];
    if (w.groundColor) gArgs.push(`color=${fmtRgb(w.groundColor)}`);
    if (w.groundRoughness !== undefined) gArgs.push(`roughness=${fmt(w.groundRoughness)}`);
    if (w.groundShader) gArgs.push(`shader=${JSON.stringify(w.groundShader)}`);
    if (gArgs.length) lines.push(`ground(${gArgs.join(', ')})`);
  }

  // Camera (with optional orbit animation)
  const cam = scene.camera;
  const camExtra: string[] = [`fov=${fmt(cam.fov)}`];
  if (cam.aperture !== undefined) camExtra.push(`aperture=${fmt(cam.aperture)}`);
  if (cam.focus !== undefined) camExtra.push(`focus=${fmt(cam.focus)}`);
  if (scene.animation.frames > 1 && scene.animation.orbitCamera) {
    const dx = cam.position[0] - cam.lookAt[0];
    const dy = cam.position[1] - cam.lookAt[1];
    const r = Math.hypot(dx, dy) || 2.5;
    const baseAngle = Math.atan2(dy, dx);
    lines.push(`_cam_a = ${fmt(baseAngle)} + radians(360 * frame / frames)`);
    lines.push(`camera((${fmt(cam.lookAt[0])} + ${fmt(r)} * cos(_cam_a), ${fmt(cam.lookAt[1])} + ${fmt(r)} * sin(_cam_a), ${fmt(cam.position[2])}), ${fmtVec3(cam.lookAt)}, ${camExtra.join(', ')})`);
  } else {
    lines.push(`camera(${fmtVec3(cam.position)}, ${fmtVec3(cam.lookAt)}, ${camExtra.join(', ')})`);
  }

  // Render settings
  const r = scene.render;
  const rArgs = [
    `size=(${r.width}, ${r.height})`,
    `spp=${r.spp}`,
    `bounces=${r.bounces}`,
    `denoise=${r.denoise ? 'true' : 'false'}`,
    `exposure=${fmt(r.exposure)}`,
    `ground=${w.ground ? 'true' : 'false'}`,
    `tonemap=${JSON.stringify(r.tonemap)}`,
  ];
  if (r.bloom > 0) rArgs.push(`bloom=${fmt(r.bloom)}`);
  if (r.round > 0) rArgs.push(`round=${fmt(r.round)}`);
  if (r.lens > 0) rArgs.push(`lens=${fmt(r.lens)}`);
  if (scene.animation.frames > 1) {
    rArgs.push(`frames=${scene.animation.frames}`, `fps=${scene.animation.fps}`);
  }
  lines.push(`render(${rArgs.join(', ')})`);

  return { pipe: lines.join('\n') + '\n', symbols };
}

/** One-screen reference cheat sheet for AI agents and CLI users (inspired by `bob spec`). */
export function studio3dSpec(): string {
  return [
    'Rubicon 3D Studio — Blender-style Scene Graph + Bob-Pipe Hybrid Engine',
    'Axes: Z-up, metres by default, rotations in degrees. Every scene compiles to Bob-Pipe & GLB/STL/OBJ/BLEND.',
    '',
    'Primitives (primitive.kind):',
    '  box { size:[sx,sy,sz] } | cylinder { radius, height, segments?, axis? } | cone { radiusBottom, radiusTop, height }',
    '  sphere { radius, segments?, rings? } | icosphere { radius, subdivisions? } | torus { majorRadius, minorRadius }',
    '  pipe { outerRadius, innerRadius, height } | plane { width, depth } | polygon { sides, radius, height }',
    '  revolve { profile:[[r,z],...], segments? } | extrude { points:[[x,y],...], z0, z1, holes? }',
    '  tube { points:[[x,y,z],...], radius } | terrain { width, depth, height, res?, seed?, octaves?, ridged?, scale? }',
    '  pipe_expr { expr:"raw bob-pipe expression" }',
    '',
    'Modifier Stack (non-destructive, ordered):',
    '  bevel { edges: vertical|top_rim|bottom_rim|outer_rim|rim|convex|all, width, segments }',
    '  boolean { op: union|cut|intersect, target?:objId, primitive?:PrimitiveSpec, position?, rotation?, at?:[[x,y,z],...] }',
    '  mirror { axis: x|y|z } | array { count, step:[dx,dy,dz] } | radial { count, radius?, axis? }',
    '  shell { thickness, openTop? } | solidify { thickness } | subsurf { levels } | smooth { angle? } | flat {}',
    '',
    `Material Presets: ${MATERIAL_PRESETS.join(', ')}`,
    `Procedural Shaders: ${SHADER_KINDS.join(', ')}`,
    'Material Props: color (#hex|[r,g,b]), metallic, roughness, transmission, ior, clearcoat, sheen, emissive, emission, subsurface, aniso, wear, dirt, round, shader, color2, scale, bump, lit',
    '',
    'Scene Ops (studio3d_edit):',
    '  add_object | update_object | rename_object | transform_object | duplicate_object | delete_object',
    '  add_modifier | update_modifier | remove_modifier | reorder_modifier | set_material | boolean_op',
    '  add_light | update_light | delete_light | set_camera | set_world | set_render | set_animation | set_pipe | set_meta | load_preset | clear_scene',
    `Starter Presets: ${STUDIO3D_PRESETS.join(', ')}`,
    '',
    'Fast Path (Bob-Pipe via studio3d_pipe):',
    '  units("mm") | _tmp = ... | def f(a=1)=expr | name = expr | op(...) | include("header.pipe") | vars:{k:v} | prepend:[...]',
    '  Prims: box(sx,sy,sz) cyl(r,h,segs=,axis=) cone(r0,r1,h) sphere(r,segs=,rings=) icosphere(r,subdiv) torus(R,r) pipe(ro,ri,h)',
    '         revolve([(r,z),...]) extrude2d([(x,y),...],z0,z1,holes=) polygon(n,r,h) tube(pts,r) arc_tube(...) plane(sx,sy) terrain(...)',
    '  Ops: a+b a-b a*b | move(x,y,z) rot(rx,ry,rz,origin=) scale(s|sx,sy,sz) align(axis,min|center|max,v) on(base)',
    '       mirror(axis) array(n,step) radial(n,r=,axis=) bevel(sel,w,segs=) shell(t) solidify(t) subsurf(n) smooth(angle=35) flat()',
    '  Query/Shade: bbox(p) volume(p) clearance(a,b) section(p,z) print(...) | mat("n", color=(r,g,b), round=m, wear=, dirt=)',
    '  Tip: use mat(..., round=m) or render(round=m) for instant zero-geometry-cost rounded edges during previews.',
    '',
    'Looking at and measuring models (any .glb/.obj/.stl/.blend, rigged or not; details in docs/agent-3d-tools.md):',
    '  inspect_3d_model -> mesh, bone and animation names | render_3d_model -> pictures in a pose (ortho, focus, "bone:Name", hide, highlight, map_view="ao"|"base_color"|..., backfaces)',
    '  compare_3d_models -> 2-8 models side by side at one scale, ground line, height_lines, outline_overlay',
    '  attachments:[{path,name,bone,position,rotation,scale}] on any of them -> put a part on a bone so it follows the pose',
    '  measure_3d_model -> distance (bones/points), size (mesh box), girth (level cut or square to a limb), clearance (gap/overlap of a part vs the body)',
    '  fit_3d_plate -> bend a flat closed plate so it follows a body at a set distance (same thickness, watertight), saved as a new .glb',
  ].join('\n');
}
