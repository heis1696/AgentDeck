"""Builds the shared avatar library: Blender meshes -> GLB + manifest.

blender --background --factory-startup --python scripts/office-avatar/build.py
"""
import json
import struct
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True

import parts_body as body  # noqa: E402
import parts_head as top  # noqa: E402
import rig  # noqa: E402
from geo import Geo, finish  # noqa: E402
from palette import ACCESSORIES, LOOKS, PALETTES, SLOTS, linear  # noqa: E402

ASSETS = ROOT / 'src/renderer/src/components/station/office/avatar-assets'
WORK = ROOT / 'out/office-avatar'
GLB = ASSETS / 'office-avatar.glb'


def modules():
    """name -> (category, socket, geometry builder, finish options)"""
    hair = dict(paint=top.hair_paint, reach=.1, strength=.8)
    skin = dict(paint=top.skin_paint, reach=.08, strength=.7)
    chin = Geo().oval((0, .765, .026), (.35, .33, .31), 'skin').bvh()
    suit = dict(reach=.2, strength=.95, extra=(chin,), near=.022)
    soft = dict(reach=.07, strength=.8)
    limb = dict(reach=.05, strength=.5)
    out = {
        'head_round': ('head', 'head', top.head, skin),
        'head_soft': ('head', 'head', lambda: top.head(.13), skin),
        'mouth_smile': ('mouth', 'mouth', lambda: top.mouth('smile'), limb),
        'mouth_grin': ('mouth', 'mouth', lambda: top.mouth('grin'), limb),
        'mouth_pout': ('mouth', 'mouth', lambda: top.mouth('pout'), limb),
        'mouth_surprise': ('mouth', 'mouth', lambda: top.mouth('surprise'), limb),
        'mouth_ponder': ('mouth', 'mouth', lambda: top.mouth('ponder'), limb),
        'hair_sidepart': ('hair', 'head', top.hair_sidepart, hair),
        'hair_bob': ('hair', 'head', top.hair_bob, hair),
        'hair_bun': ('hair', 'head', top.hair_bun, hair),
        'hair_quiff': ('hair', 'head', top.hair_quiff, hair),
        'hair_ponytail': ('hair', 'head', top.hair_ponytail, hair),
        'neck_base': ('body', 'neck', body.neck, limb),
        'torso_cardigan': ('torso', 'spine', body.torso_cardigan, suit),
        'torso_workjacket': ('torso', 'spine', body.torso_workjacket, suit),
        'torso_hoodie': ('torso', 'spine', body.torso_hoodie, suit),
        'upperarm_sleeve': ('upperarm', 'shoulder', body.upperarm_sleeve, limb),
        'forearm_ribcuff': ('forearm', 'elbow', body.forearm_ribcuff, limb),
        'forearm_buttoncuff': ('forearm', 'elbow', body.forearm_buttoncuff, limb),
        'forearm_rolled': ('forearm', 'elbow', body.forearm_rolled, limb),
        'pelvis_base': ('body', 'pelvis', body.pelvis, limb),
        'thigh_base': ('body', 'hip', body.thigh, limb),
        'shin_base': ('body', 'knee', body.shin, limb),
        'shoe_sneaker': ('body', 'ankle', body.shoe, soft),
        'glasses_square': ('accessory', 'head', lambda: top.glasses(3.6, .116, .09), limb),
        'glasses_round': ('accessory', 'head', lambda: top.glasses(2, .104, .1), limb),
        'headphones': ('accessory', 'head', top.headphones, soft),
        'earrings': ('accessory', 'head', top.earrings, limb),
        'lanyard': ('accessory', 'spine', body.lanyard, limb),
        'badge_leader': ('accessory', 'badge', body.badge_leader, limb),
    }
    for tag, side in rig.SIDES:
        for name, category, builder, options in (
            ('eye_open', 'eye', top.eye_open, dict(reach=.01, strength=0)), ('eye_closed', 'eye', top.eye_closed, limb),
            ('eye_happy', 'eye', top.eye_happy, limb), ('brow', 'brow', top.brow, limb)):
            out[f'{name}_{tag}'] = (category, f'{name.split("_")[0]}_{tag}', lambda b=builder, s=side: b(s), options)
        for name, builder in (('hand', body.hand), ('fingers', body.fingers), ('thumb', body.thumb)):
            # Mirror the right side so both hands stay identical after decimation.
            make = (lambda b=builder: b(1).mirrored()) if side < 0 else (lambda b=builder: b(1))
            out[f'{name}_{tag}'] = ('hand', ('wrist_' if name == 'hand' else name + '_') + tag, make, dict(reach=.03, strength=.55))
    return out


def make_materials():
    out = {}
    for slot, (color, rough, _) in SLOTS.items():
        mat = bpy.data.materials.new('slot_' + slot)
        mat.use_nodes = True
        nodes, links = mat.node_tree.nodes, mat.node_tree.links
        shader = nodes['Principled BSDF']
        shader.inputs['Roughness'].default_value = rough
        attr = nodes.new('ShaderNodeVertexColor')
        attr.layer_name = 'Col'
        mix = nodes.new('ShaderNodeMix')
        mix.data_type, mix.blend_type = 'RGBA', 'MULTIPLY'
        mix.inputs['Factor'].default_value = 1
        mix.inputs['A'].default_value = (*linear(color), 1)
        links.new(attr.outputs['Color'], mix.inputs['B'])
        links.new(mix.outputs['Result'], shader.inputs['Base Color'])
        mat.diffuse_color = (*linear(color), 1)
        out[slot] = mat
    return out


def read_glb(data):
    size = struct.unpack_from('<I', data, 12)[0]
    return json.loads(data[20:20 + size]), data[20 + size + 8:]


SIZE = {5121: 1, 5123: 2, 5125: 4, 5126: 4}
CODE = {5121: 'B', 5123: 'H', 5125: 'I', 5126: 'f'}
WIDTH = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4}


def compact(path):
    """Weld exporter splits, store tint as RGBA8 and pin slot colours. Plain glTF 2.0, no extensions needed."""
    doc, blob = read_glb(path.read_bytes())

    def load(index):
        a = doc['accessors'][index]
        view = doc['bufferViews'][a['bufferView']]
        width, code = WIDTH[a['type']], CODE[a['componentType']]
        start = view.get('byteOffset', 0) + a.get('byteOffset', 0)
        flat = struct.unpack_from(f'<{a["count"] * width}{code}', blob, start)
        top_value = {5121: 255, 5123: 65535}.get(a['componentType'], 1) if a['type'] != 'SCALAR' else 1
        return [tuple(v / top_value for v in flat[i:i + width]) for i in range(0, len(flat), width)] if width > 1 else list(flat)

    out, views, accessors = bytearray(), [], []

    def store(raw, count, component, kind, target, **extra):
        while len(out) % 4:
            out.append(0)
        views.append(dict(buffer=0, byteOffset=len(out), byteLength=len(raw), target=target))
        out.extend(raw)
        accessors.append(dict(bufferView=len(views) - 1, componentType=component, count=count, type=kind, **extra))
        return len(accessors) - 1

    for mesh in doc['meshes']:
        for prim in mesh['primitives']:
            attrs = prim['attributes']
            points, normals, colors = (load(attrs[k]) for k in ('POSITION', 'NORMAL', 'COLOR_0'))
            remap, seen, pv, nv, cv = [], {}, [], [], []
            for p, n, c in zip(points, normals, colors):
                rgba = tuple(round(max(0, min(1, v)) * 255) for v in c[:3]) + (255,)
                key = (tuple(round(v, 6) for v in p), tuple(round(v * 24) for v in n), rgba)
                if key not in seen:
                    seen[key] = len(pv)
                    pv.append(p), nv.append(n), cv.append(rgba)
                remap.append(seen[key])
            index = [remap[i] for i in load(prim['indices'])]
            tris = [index[i:i + 3] for i in range(0, len(index), 3)]
            index = [i for t in tris if len(set(t)) == 3 for i in t]
            lo, hi = ([f(p[k] for p in pv) for k in range(3)] for f in (min, max))
            pack = lambda rows, code: b''.join(struct.pack(f'<{len(r)}{code}', *r) for r in rows)
            prim['attributes'] = dict(
                POSITION=store(pack(pv, 'f'), len(pv), 5126, 'VEC3', 34962, min=lo, max=hi),
                NORMAL=store(pack(nv, 'f'), len(nv), 5126, 'VEC3', 34962),
                COLOR_0=store(pack(cv, 'B'), len(cv), 5121, 'VEC4', 34962, normalized=True))
            prim['indices'] = store(struct.pack(f'<{len(index)}H', *index), len(index), 5123, 'SCALAR', 34963)
    for mat in doc['materials']:
        color, rough, metal = SLOTS[mat['name'].removeprefix('slot_')]
        mat['pbrMetallicRoughness'] = dict(baseColorFactor=[*(round(v, 5) for v in linear(color)), 1],
                                           metallicFactor=metal, roughnessFactor=rough)
        mat.pop('doubleSided', None)
        mat.pop('extensions', None)
    for key in ('extensionsUsed', 'extensionsRequired'):
        doc.pop(key, None)
    doc['bufferViews'], doc['accessors'], doc['buffers'] = views, accessors, [dict(byteLength=len(out))]
    text = json.dumps(doc, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    out.extend(b'\0' * (-len(out) % 4))
    path.write_bytes(struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(out)) + struct.pack('<I4s', len(text), b'JSON')
                     + text + struct.pack('<I4s', len(out), b'BIN\0') + out)
    return doc


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    ASSETS.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    materials = make_materials()
    table = {}
    collections = {}
    for name, (category, socket, builder, options) in modules().items():
        mesh = finish(name, builder(), materials, **options)
        obj = bpy.data.objects.new(name, mesh)
        if category not in collections:
            collections[category] = bpy.data.collections.new(category)
            bpy.context.scene.collection.children.link(collections[category])
        collections[category].objects.link(obj)
        obj['socket'] = socket
        table[name] = dict(category=category, socket=socket)
    for obj in bpy.data.objects:
        obj.select_set(True)
    bpy.ops.export_scene.gltf(filepath=str(GLB), export_format='GLB', use_selection=True, export_yup=True, export_apply=False,
                              export_texcoords=False, export_normals=True, export_vertex_color='ACTIVE', export_animations=False,
                              export_extras=False, export_cameras=False, export_lights=False, export_skins=False, export_morph=False)
    doc = compact(GLB)
    for node in doc['nodes']:
        entry = table[node['name']]
        prims = doc['meshes'][node['mesh']]['primitives']
        entry['slots'] = [doc['materials'][p['material']]['name'].removeprefix('slot_') for p in prims]
        entry['triangles'] = sum(doc['accessors'][p['indices']]['count'] for p in prims) // 3
        entry['vertices'] = sum(doc['accessors'][p['attributes']['POSITION']]['count'] for p in prims)
    r = lambda values: [round(v, 5) + 0.0 for v in values]
    manifest = dict(
        version=1, asset=GLB.name, units='metres', up='+Y', front='+Z', sideL='-X',
        sockets={k: dict(parent=p, position=r(pos) if pos else None) for k, (p, pos) in rig.SOCKETS.items()},
        badgeEuler=r(rig.BADGE_ROT),
        limb=dict(upperArm=body.UPPER, foreArm=body.FORE, palm=body.PALM, thigh=body.THIGH, shin=body.SHIN, ankle=body.ANKLE,
                  armAxis='+Y', legAxis='-Y', standingLegScale=rig.STAND_SCALE),
        modules=table,
        slots={k: dict(color=c, roughness=ro, metalness=m) for k, (c, ro, m) in SLOTS.items()},
        palettes=PALETTES, accessories=ACCESSORIES, looks=LOOKS,
        expressions={k: dict(eye=f['eye'], eyeScaleY=f['eye_scale'], browY=f['brow_y'], browRot=f['brow_rot'], mouth=f['mouth'])
                     for k, f in rig.FACES.items()},
        poses={name: rig.dump_pose(name) for name in rig.POSES})
    (ASSETS / 'office-avatar.json').write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    bpy.ops.wm.save_as_mainfile(filepath=str(WORK / 'office-avatar.blend'), compress=True)
    for name, entry in table.items():
        print(f'  {name:20s} {entry["triangles"]:5d} tris {entry["vertices"]:5d} verts  {",".join(entry["slots"])}')
    print(f'LIBRARY {len(table)} modules, {sum(e["triangles"] for e in table.values())} tris, {GLB.stat().st_size / 1024:.0f} KB')


main()
