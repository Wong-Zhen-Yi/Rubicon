# Run by blender-export.test.ts inside Blender. Builds and exports a made-up walking lamp: bent bones, blended weights, a prop on a bone, three clips, image textures, a shape key.
import bpy, sys, json, math, os
from mathutils import Matrix, Vector
# Beside the files it writes truth.json: where Blender itself puts every part and joint at a few moments.
out = sys.argv[sys.argv.index('--') + 1]
os.makedirs(out, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene; sc.render.fps = 24
def image(name, w, h, f, data=False):
    im = bpy.data.images.new(name, w, h)
    if data: im.colorspace_settings.name = 'Non-Color'
    px = []
    for y in range(h):
        for x in range(w): px += [*f(x / w, y / h), 1.0]
    im.pixels = px; im.pack(); return im
chk = lambda u, v: (int(u * 8) + int(v * 16)) % 2
color = image('skin_color', 128, 256, lambda u, v: ((0.9, 0.55, 0.1) if chk(u, v) else (0.05, 0.2, 0.5)) if v < 0.9 else (0.9, 0.05, 0.1))
rough = image('skin_rough', 64, 64, lambda u, v: (0, 0.25 if u < 0.5 else 0.9, 0), True)
normal = image('skin_normal', 64, 64, lambda u, v: (0.5 + 0.25 * math.sin(u * 60), 0.5, 0.93), True)
prop_im = image('prop_color', 64, 64, lambda u, v: (u, v, 0.2))
def material(name, base, r=None, n=None):
    m = bpy.data.materials.new(name); m.use_nodes = True; t = m.node_tree; b = t.nodes['Principled BSDF']
    i = t.nodes.new('ShaderNodeTexImage'); i.image = base; t.links.new(i.outputs[0], b.inputs['Base Color'])
    if r:
        i = t.nodes.new('ShaderNodeTexImage'); i.image = r; s = t.nodes.new('ShaderNodeSeparateColor'); t.links.new(i.outputs[0], s.inputs[0]); t.links.new(s.outputs[1], b.inputs['Roughness'])
    if n:
        i = t.nodes.new('ShaderNodeTexImage'); i.image = n; k = t.nodes.new('ShaderNodeNormalMap'); t.links.new(i.outputs[0], k.inputs['Color']); t.links.new(k.outputs[0], b.inputs['Normal'])
    return m
# Armature, moved, turned and scaled as an object, with bones that lean and roll.
arm = bpy.data.objects.new('Rig', bpy.data.armatures.new('Rig')); sc.collection.objects.link(arm)
arm.location = (0.4, -0.3, 0.2); arm.rotation_euler = (0, 0, 0.6); arm.scale = (1.5, 1.5, 1.5)
bpy.context.view_layer.objects.active = arm; bpy.ops.object.mode_set(mode='EDIT')
names = ['Hips', 'Spine.001', 'Neck', 'Head']; z = [0, 0.4, 0.8, 1.1, 1.4]; x = [0, 0.05, -0.05, 0.0, 0.1]
prev = None
for i, n in enumerate(names):
    b = arm.data.edit_bones.new(n); b.head = (x[i], 0, z[i]); b.tail = (x[i + 1], 0, z[i + 1]); b.roll = 0.3 * i
    if prev: b.parent = prev; b.use_connect = True
    prev = b
bpy.ops.object.mode_set(mode='OBJECT')
# Body: a round tube with rings, uv-mapped, weights blended by height. Its own object is moved as well.
R, S = 28, 24; v, f, uv = [], [], []
for r in range(R + 1):
    h = 1.4 * r / R
    for s in range(S):
        a = 2 * math.pi * s / S; v.append((0.16 * math.cos(a), 0.12 * math.sin(a), h - 0.5))
for r in range(R):
    for s in range(S):
        f.append((r * S + s, r * S + (s + 1) % S, (r + 1) * S + (s + 1) % S, (r + 1) * S + s))
        uv += [(s / S, r / R), ((s + 1) / S, r / R), ((s + 1) / S, (r + 1) / R), (s / S, (r + 1) / R)]
me = bpy.data.meshes.new('Body'); me.from_pydata(v, [], f); l = me.uv_layers.new()
for i, c in enumerate(uv): l.data[i].uv = c
me.shade_smooth(); me.materials.append(material('Skin', color, rough, normal))
body = bpy.data.objects.new('Body', me); sc.collection.objects.link(body); body.parent = arm; body.location = (0, 0, 0.5)
g = {n: body.vertex_groups.new(name=n) for n in names}
for i, p in enumerate(v):
    h = p[2] + 0.5; w = [max(0, 1 - abs(h - c) / 0.4) for c in (0.2, 0.6, 0.95, 1.25)]; w[0] += 1e-3 if h < 0.7 else 0; w[3] += 1e-3 if h >= 0.7 else 0; t = sum(w)
    for n, k in zip(names, w):
        if k: g[n].add([i], k / t, 'REPLACE')
body.modifiers.new('Armature', 'ARMATURE').object = arm
body.shape_key_add(name='Basis'); k = body.shape_key_add(name='Puff')
for i, p in enumerate(v): k.data[i].co = (p[0] * 1.6, p[1] * 1.6, p[2])
# Prop held by a bone, rigid.
bpy.ops.mesh.primitive_cube_add(size=0.3); prop = bpy.context.object; prop.name = 'Prop'; prop.data.materials.append(material('PropMat', prop_im))
prop.parent = arm; prop.parent_type = 'BONE'; prop.parent_bone = 'Head'; prop.location = (0.05, 0.15, 0.0); prop.rotation_euler = (0.4, 0.2, 0)
# Clips
for pb in arm.pose.bones: pb.rotation_mode = 'QUATERNION'
from mathutils import Euler
def clip(name, frames, pose):
    a = bpy.data.actions.new(name); a.use_fake_user = True; arm.animation_data_create(); arm.animation_data.action = a
    for fr in frames:
        for pb in arm.pose.bones:
            pb.matrix_basis = Matrix()
        pose(fr)
        for pb in arm.pose.bones:
            pb.keyframe_insert('rotation_quaternion', frame=fr); pb.keyframe_insert('location', frame=fr); pb.keyframe_insert('scale', frame=fr)
    t = arm.animation_data.nla_tracks.new(); t.name = name; s = t.strips.new(name, int(frames[0]), a); t.mute = True; arm.animation_data.action = None
    return a
P = arm.pose.bones
def sway(fr):
    k = math.sin(fr / 24 * math.pi)
    for i, n in enumerate(names): P[n].rotation_quaternion = Euler((0.5 * k * (i > 0), 0, 0.35 * k * i)).to_quaternion()
def nod(fr):
    k = fr / 36; P['Neck'].rotation_quaternion = Euler((1.2 * k, 0.8 * k, 0)).to_quaternion(); P['Hips'].location = (0, 0.3 * k, 0); P['Head'].scale = (1 + k, 1 + k, 1 + k)
def crouch(fr):
    k = fr / 12; P['Hips'].rotation_quaternion = Euler((-0.7 * k, 0, 0)).to_quaternion(); P['Spine.001'].rotation_quaternion = Euler((1.4 * k, 0, 0)).to_quaternion()
acts = {'Sway': clip('Sway', [0, 6, 12, 18, 24], sway), 'Nod': clip('Nod', [0, 12, 24, 36], nod), 'Crouch': clip('Crouch', [0, 6, 12], crouch)}
# Blender's own numbers: the box of every part and the joints, in glTF axes, at a few moments.
def measure():
    dg = bpy.context.evaluated_depsgraph_get(); r = {'parts': {}, 'bones': {}}
    for o in (body, prop):
        e = o.evaluated_get(dg); m = e.to_mesh(); q = [e.matrix_world @ p.co for p in m.vertices]; q = [(p.x, p.z, -p.y) for p in q]; e.to_mesh_clear()
        r['parts'][o.name] = {'min': [min(p[i] for p in q) for i in range(3)], 'max': [max(p[i] for p in q) for i in range(3)]}
    ae = arm.evaluated_get(dg)
    for n in names: h = ae.matrix_world @ ae.pose.bones[n].head; r['bones'][n] = [h.x, h.z, -h.y]
    return r
truth = []
for pb in P: pb.matrix_basis = Matrix()
bpy.context.view_layer.update(); truth.append({'clip': 'bind', 'time': 0, **measure()})
for name, frames in (('Sway', [0, 6, 9, 12, 24]), ('Nod', [12, 30, 36]), ('Crouch', [3, 12])):
    arm.animation_data.action = acts[name]
    for fr in frames: sc.frame_set(fr); truth.append({'clip': name, 'time': fr / 24, **measure()})
arm.animation_data.action = None
for pb in P: pb.matrix_basis = Matrix()
json.dump(truth, open(f'{out}/truth.json', 'w'))
sc.frame_set(0)
base = dict(export_format='GLB', export_animations=True, export_apply=False, export_yup=True)
bpy.ops.export_scene.gltf(filepath=f'{out}/nla.glb', export_animation_mode='NLA_TRACKS', **base)
bpy.ops.export_scene.gltf(filepath=f'{out}/actions.glb', export_animation_mode='ACTIONS', **base)
bpy.ops.export_scene.gltf(filepath=f'{out}/draco.glb', export_animation_mode='NLA_TRACKS', export_draco_mesh_compression_enable=True, export_image_format='WEBP', **base)
bpy.ops.export_scene.gltf(filepath=f'{out}/separate.gltf', export_animation_mode='NLA_TRACKS', **{**base, 'export_format': 'GLTF_SEPARATE'})
