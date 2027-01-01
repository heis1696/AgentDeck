"""Reads the exported GLB back into an empty scene, assembles looks from shared meshes, checks and renders them.

blender --background --factory-startup --python scripts/office-avatar/render.py -- [shot ...] [--check]
No arguments: checks, every shot, and the contact sheet preview.webp.
"""
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True

import rig  # noqa: E402
from geo import TO_BLENDER  # noqa: E402
from palette import linear  # noqa: E402

ASSETS = ROOT / 'src/renderer/src/components/station/office/avatar-assets'
WORK = ROOT / 'out/office-avatar'
DOC = json.loads((ASSETS / 'office-avatar.json').read_text(encoding='utf-8'))
LOOKS = DOC['looks']
BACK = TO_BLENDER.inverted()


def slot_colors(look):
    colors = {k: v['color'] for k, v in DOC['slots'].items()}
    chosen = look['palette']
    for key in ('skin', 'hair', 'pants'):
        colors[key] = DOC['palettes'][key][chosen[key]]
    colors.update(DOC['palettes']['cloth'][chosen['cloth']])
    return colors


def material(slot, color, cache={}):
    key = slot, color
    if key not in cache:
        mat = bpy.data.materials.new(f'{slot} {color}')
        mat.use_nodes = True
        nodes, links = mat.node_tree.nodes, mat.node_tree.links
        shader = nodes['Principled BSDF']
        shader.inputs['Roughness'].default_value = DOC['slots'][slot]['roughness']
        shader.inputs['Metallic'].default_value = DOC['slots'][slot]['metalness']
        attr = nodes.new('ShaderNodeVertexColor')
        attr.layer_name = 'Color'
        mix = nodes.new('ShaderNodeMix')
        mix.data_type, mix.blend_type = 'RGBA', 'MULTIPLY'
        mix.inputs['Factor'].default_value = 1
        mix.inputs['A'].default_value = (*linear(color), 1)
        links.new(attr.outputs['Color'], mix.inputs['B'])
        links.new(mix.outputs['Result'], shader.inputs['Base Color'])
        cache[key] = mat
    return cache[key]


def load():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(ASSETS / 'office-avatar.glb'))
    library = {}
    for obj in list(bpy.data.objects):
        assert obj.matrix_world == Matrix.Identity(4), f'{obj.name} has a baked node transform'
        library[obj.name] = obj.data
        obj.data.use_fake_user = True
        obj.data.color_attributes[0].name = 'Color'
        bpy.data.objects.remove(obj)
    assert set(library) == set(DOC['modules'])
    return library


def assemble(library, look, pose, at=(0, 0, 0), turn=0.0, face=None):
    colors = slot_colors(look)
    base = Matrix.Translation(at) @ Matrix.Rotation(turn, 4, 'Y')
    objects = {}
    for module, socket, matrix in rig.placements(look, pose, face):
        obj = bpy.data.objects.new(f'{module}@{socket}', library[module])
        bpy.context.scene.collection.objects.link(obj)
        obj.matrix_world = TO_BLENDER @ base @ matrix @ BACK
        for slot in obj.material_slots:
            name = slot.material.name.split('.')[0].removeprefix('slot_')
            slot.link = 'OBJECT'
            slot.material = material(name, colors[name])
        objects[obj.name] = obj
    return objects


# ---- Checks -------------------------------------------------------------------------------

def points(mesh, matrix=Matrix.Identity(4)):
    return [matrix @ (BACK @ v.co) for v in mesh.vertices]


def tree(mesh, matrix=Matrix.Identity(4)):
    return BVHTree.FromPolygons(points(mesh, matrix), [tuple(p.vertices) for p in mesh.polygons])


def check(library):
    """Numeric clearance across every hair x head x glasses combination, plus nod limits over each outfit."""
    from parts_head import head_depth
    names = lambda category: [n for n, m in DOC['modules'].items() if m['category'] == category]
    failures = []
    front = Vector((0, 0, -1))
    shift = {t: Vector(DOC['sockets'][t]['position']) for t in ('eye_L', 'eye_R', 'brow_L', 'brow_R', 'mouth')}
    for hair in names('hair'):
        shell = tree(library[hair])
        for part, socket in (('eye_open_L', 'eye_L'), ('eye_open_R', 'eye_R'), ('brow_L', 'brow_L'), ('brow_R', 'brow_R'),
                             ('mouth_grin', 'mouth')):
            # An orthographic front ray reaching the face part must not meet hair first.
            hidden = 0
            samples = [p + shift[socket] for p in points(library[part])]
            for p in samples:
                hit = shell.ray_cast(Vector((p.x, p.y, 2)), front)[0]
                hidden += bool(hit and hit.z > p.z)
            if hidden:
                failures.append(f'{hair} hides {hidden}/{len(samples)} of {part}')
        for glasses in ('glasses_square', 'glasses_round'):
            rim = [p for p in points(library[glasses]) if p.z > .29]
            covered = sum(1 for p in rim if (h := shell.ray_cast(Vector((p.x, p.y, 2)), front)[0]) and h.z > p.z)
            print(f'  {hair:14s} {glasses:15s} rim hidden by hair {covered}/{len(rim)}')
            if covered:
                failures.append(f'{hair} covers {glasses} rim ({covered})')
        # Outer side of the headband: a vertex is buried when hair lies further out along the same radius.
        band = [p for p in points(library['headphones']) if p.y > .1 and p.length > .46]
        buried = sum(1 for p in band if shell.ray_cast(p, Vector((p.x, p.y, 0)).normalized(), .3)[0])
        print(f'  {hair:14s} headband buried in hair {buried}/{len(band)}')
        if hair != 'hair_bun' and buried:
            failures.append(f'{hair} swallows the headband ({buried})')
    for glasses in ('glasses_square', 'glasses_round'):
        for head in names('head'):
            skin = tree(library[head])
            inside = 0
            for p in points(library[glasses]):
                # Count frame points buried in skin, ignoring the hook that ends behind the ear.
                if p.z > .06 and head_depth(p) < 0:
                    inside += 1
                hit = skin.ray_cast(Vector((p.x, p.y, 2)), front)[0]
                inside += bool(p.z > .29 and hit and hit.z > p.z)
            if inside:
                failures.append(f'{glasses} sinks into {head}: {inside}')
    for outfit in names('torso'):
        suit = tree(library[outfit])
        for nod, turn in ((0, 0), (.32, 0), (.2, .3), (-.11, -.3)):
            neck = Matrix.Translation(DOC['sockets']['neck']['position']) @ rig._quat(nod, turn).to_matrix().to_4x4()
            place = neck @ Matrix.Translation(DOC['sockets']['head']['position'])
            face = [place @ (p + shift['mouth']) for p in points(library['mouth_grin'])]
            # Outfit must never come in front of the mouth, even looking down.
            over = sum(1 for p in face if (h := suit.ray_cast(Vector((p.x, p.y, 2)), front)[0]) and h.z > p.z)
            if over:
                failures.append(f'{outfit} covers mouth at nod {nod} turn {turn}: {over}')
    # Raised hands must clear hair, ears and headphones.
    look = dict(hair='hair_bob', torso='torso_hoodie', forearm='forearm_ribcuff', accessories=['headphones'])
    for pose in rig.POSES:
        placed = {(m, s): matrix for m, s, matrix in rig.placements(look, pose)}
        for hair in names('hair') + ['headphones', 'head_round', 'head_soft']:
            skull = placed['head_round', 'head']
            hits = [m for (m, s), matrix in placed.items() if s.startswith(('wrist', 'fingers', 'thumb', 'elbow'))
                    and tree(library[m], matrix).overlap(tree(library[hair], skull))]
            if hits:
                failures.append(f'{pose}: {hits} touch {hair}')
    for name, mesh in library.items():
        bad = sum(1 for p in mesh.polygons if p.area < 1e-10)
        if bad:
            failures.append(f'{name}: {bad} degenerate faces')
    head = points(library['head_round'])
    place = rig.worlds(rig.solve(rig.POSES['sit_idle'])[0])
    centre = place['head'].translation
    print('  head centre', tuple(round(c, 3) for c in centre), 'skull size',
          tuple(round(max(p[k] for p in head) - min(p[k] for p in head), 3) for k in range(3)))
    for hair in names('hair'):
        print(f'  {hair:14s} crown height {centre.y + max(p.y for p in points(library[hair])):.3f}')
    for tag, side in rig.SIDES:
        s = place['shoulder_' + tag].translation
        assert (s - Vector((side * .257, 1.085, -.04))).length < 1e-4
        palm = rig.worlds(rig.solve(rig.POSES['typing'])[0])['wrist_' + tag] @ Vector((0, .055, 0))
        print(f'  typing palm {tag}', tuple(round(c, 3) for c in palm))
    for look_name, look in LOOKS.items():
        used = [m for m, _ in rig.parts_for(look, 'neutral')]
        print(f'  {look_name}: {sum(DOC["modules"][m]["triangles"] for m in used)} tris, '
              f'{len(used)} parts, {sum(len(DOC["modules"][m]["slots"]) for m in used)} unmerged draws')
    print('CHECK', 'FAILED' if failures else 'OK')
    for line in failures:
        print('  -', line)
    return failures


# ---- Rendering ----------------------------------------------------------------------------

def aim(obj, eye, target):
    eye, target = (TO_BLENDER.to_3x3() @ Vector(p) for p in (eye, target))
    obj.location = eye
    obj.rotation_euler = (target - eye).to_track_quat('-Z', 'Y').to_euler()


def block(size, at, color, bevel=.02):
    bpy.ops.mesh.primitive_cube_add(size=1)
    obj = bpy.context.object
    obj.scale = (size[0], size[2], size[1])
    obj.location = TO_BLENDER.to_3x3() @ Vector(at)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    mod = obj.modifiers.new('soft', 'BEVEL')
    mod.width, mod.segments = bevel, 3
    mat = bpy.data.materials.new('set')
    mat.use_nodes = True
    mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (*linear(color), 1)
    mat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = .85
    obj.data.materials.append(mat)
    return obj


def stage(width, height):
    scene = bpy.context.scene
    for obj in list(scene.objects):
        bpy.data.objects.remove(obj)
    scene.render.engine = 'BLENDER_EEVEE_NEXT'
    scene.eevee.taa_render_samples = 48
    scene.eevee.use_raytracing = True
    scene.eevee.shadow_pool_size = '1024'
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.view_settings.view_transform = 'Standard'
    world = scene.world or bpy.data.worlds.new('preview')
    scene.world = world
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs[0].default_value = (*linear('#f3efe4'), 1)
    world.node_tree.nodes['Background'].inputs[1].default_value = .66
    for name, eye, power, angle, color in (('key', (-4, 8, 6.5), 2.05, 14, '#fff1de'), ('fill', (5, 3, 5), .5, 60, '#e8f0ff'),
                                           ('rim', (4, 4, -6), 1.2, 20, '#dcebff')):
        light = bpy.data.objects.new(name, bpy.data.lights.new(name, 'SUN'))
        light.data.energy, light.data.angle, light.data.color = power, math.radians(angle), linear(color)
        scene.collection.objects.link(light)
        aim(light, eye, (0, 0, 0))
    floor = block((400, .1, 400), (0, -.05, 0), '#e6e5db', .001)
    floor.name = 'floor'


def shoot(name, eye, target, span):
    scene = bpy.context.scene
    camera = bpy.data.objects.new('camera', bpy.data.cameras.new('camera'))
    scene.collection.objects.link(camera)
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = span
    camera.data.clip_end = 400
    aim(camera, eye, target)
    scene.camera = camera
    path = WORK / f'{name}.png'
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    bpy.data.objects.remove(camera)
    return path


def workstation(x):
    block((.46, .06, .42), (x, .51, .005), '#8f9bb0', .024)
    block((.45, .47, .06), (x, .84, -.256), '#8f9bb0', .025)
    block((.06, .44, .06), (x, .25, 0), '#59647a')
    block((.5, .05, .44), (x, .03, 0), '#59647a')
    block((1.36, .044, .5), (x, .808, .58), '#d9b38a', .016)
    block((.5, .018, .17), (x, .843, .56), '#f4efe2', .008)


def shot_reference(library):
    """Same framing as the HTML reference."""
    stage(1500, 760)
    for i, name in enumerate(('studio_01', 'studio_02', 'studio_03')):
        assemble(library, LOOKS[name], 'stand', ((i - 1) * 1.45, 0, 0), face='neutral')
    return shoot('reference', (0, 3.2, 12), (0, 1.0, 0), 4.5)


def shot_mix(library):
    stage(1500, 760)
    for i, (name, pose) in enumerate((('mix_04', 'walk_contact'), ('mix_05', 'stand_wave'), ('mix_06', 'stand'))):
        assemble(library, LOOKS[name], pose, ((i - 1) * 1.45, 0, 0), (.55, 0, -.25)[i])
    return shoot('mix', (0, 3.2, 12), (0, 1.0, 0), 4.5)


def shot_turn(library):
    stage(1500, 760)
    for i, angle in enumerate((math.pi / 4, math.pi / 2, math.pi)):
        assemble(library, LOOKS[('studio_01', 'studio_02', 'studio_03')[i]], 'stand', ((i - 1) * 1.45, 0, 0), angle)
    return shoot('turnaround', (0, 3.2, 12), (0, 1.0, 0), 4.5)


def shot_close(library):
    stage(1500, 760)
    for i, (name, face) in enumerate((('studio_01', 'neutral'), ('mix_05', 'joy'), ('mix_04', 'hello'))):
        assemble(library, LOOKS[name], 'sit_idle', ((i - 1) * 1.12, 0, 0), (.32, -.1, -.38)[i], face)
    return shoot('close', (0, 2.7, 12), (0, 1.47, 0), 3.2)


def shot_desk(library):
    """Seated, in the same camera direction family as the office."""
    stage(1500, 760)
    for i, (name, pose) in enumerate((('studio_02', 'typing'), ('mix_06', 'wave'), ('studio_03', 'celebrate'))):
        x = (i - 1) * 1.6
        workstation(x)
        assemble(library, LOOKS[name], pose, (x, 0, 0))
    return shoot('desk', (4.2, 6, 12), (0, .98, .1), 5.0)


def shot_side(library):
    """Profile of the desk pose: hand height, lap and chair contact."""
    stage(1500, 760)
    for i, pose in enumerate(('typing', 'sit_idle', 'walk_pass')):
        z = (1 - i) * 1.5
        before = set(bpy.data.objects)
        if i < 2:
            workstation(0)
        for obj in set(bpy.data.objects) - before:
            obj.location.y -= z
        assemble(library, LOOKS[('studio_01', 'mix_05', 'studio_02')[i]], pose, (0, 0, z))
    return shoot('side', (12, 2.4, 0), (0, 1.04, 0), 4.5)


def shot_swap(library):
    """One body, one face: only the hair / glasses / outfit modules change."""
    stage(1500, 760)
    hairs = [n for n, m in DOC['modules'].items() if m['category'] == 'hair']
    outfits = (('torso_hoodie', 'forearm_ribcuff'), ('torso_cardigan', 'forearm_ribcuff'), ('torso_workjacket', 'forearm_buttoncuff'))
    cloths = ('moss', 'iris', 'rose', 'teal', 'apricot')
    for i, hair in enumerate(hairs):
        torso, forearm = outfits[i % 3]
        look = dict(hair=hair, torso=torso, forearm=forearm, accessories=[['glasses_round'], ['glasses_square', 'headphones'],
                    ['headphones'], ['glasses_square', 'badge_leader'], ['headphones', 'glasses_round']][i],
                    palette=dict(skin='honey', hair='chestnut', cloth=cloths[i], pants='navy'))
        assemble(library, look, 'sit_idle', ((i - 2) * .98, 0, 0), .2, ('neutral', 'think', 'blink', 'worried', 'sleep')[i])
    return shoot('swap', (0, 3.2, 12), (0, 1.32, 0), 4.9)


def shot_kit(library):
    """The interchangeable library, one tile per module."""
    stage(1500, 760)
    bpy.data.objects.remove(bpy.data.objects['floor'])
    colors = {k: v['color'] for k, v in DOC['slots'].items()}
    rows = [[n for n, m in DOC['modules'].items() if m['category'] == 'hair'] + ['head_round', 'head_soft'],
            [n for n, m in DOC['modules'].items() if m['category'] == 'torso'] + ['headphones', 'glasses_square', 'glasses_round', 'lanyard'],
            ['upperarm_sleeve', 'forearm_ribcuff', 'forearm_buttoncuff', 'forearm_rolled', 'hand_L', 'fingers_L', 'thumb_L', 'pelvis_base',
             'thigh_base', 'shin_base', 'shoe_sneaker', 'badge_leader'],
            ['eye_open_L', 'eye_closed_L', 'eye_happy_L', 'brow_L', 'mouth_smile', 'mouth_grin', 'mouth_pout', 'mouth_surprise', 'mouth_ponder',
             'earrings']]
    for (height, zoom), names in zip(((1.35, .8), (.42, .9), (-.42, .9), (-1.05, 1.9)), rows):
        for i, name in enumerate(names):
            pts = points(library[name])
            centre = Vector([(min(p[k] for p in pts) + max(p[k] for p in pts)) / 2 for k in range(3)])
            scale = zoom * (.45 if name == 'earrings' else 1)
            at = Vector(((i + .5) / len(names) * 5.6 - 2.8, height, 0))
            obj = bpy.data.objects.new(name, library[name])
            bpy.context.scene.collection.objects.link(obj)
            obj.matrix_world = TO_BLENDER @ Matrix.Translation(at) @ Matrix.Rotation(.35, 4, 'Y') @ Matrix.Scale(scale, 4) @ Matrix.Translation(-centre) @ BACK
            for slot in obj.material_slots:
                key = slot.material.name.split('.')[0].removeprefix('slot_')
                slot.link = 'OBJECT'
                slot.material = material(key, colors[key])
    return shoot('kit', (0, 2.5, 12), (0, .2, 0), 5.9)


SHOTS = dict(reference=shot_reference, mix=shot_mix, close=shot_close, turnaround=shot_turn, desk=shot_desk, side=shot_side, swap=shot_swap, kit=shot_kit)
SHEET = ('reference', 'close', 'mix', 'turnaround', 'desk', 'side', 'swap', 'kit')


def sheet():
    """Two-column contact sheet."""
    tiles = []
    for name in SHEET:
        image = bpy.data.images.load(str(WORK / f'{name}.png'))
        w, h = image.size
        pixels = np.empty(w * h * 4, dtype=np.float32)
        image.pixels.foreach_get(pixels)
        pixels = pixels.reshape(h, w, 4)
        tiles.append((pixels[0::2, 0::2] + pixels[1::2, 0::2] + pixels[0::2, 1::2] + pixels[1::2, 1::2]) / 4)
    rows = [np.concatenate(tiles[i:i + 2], axis=1) for i in range(0, len(tiles), 2)]
    full = np.concatenate(rows[::-1], axis=0)
    image = bpy.data.images.new('sheet', full.shape[1], full.shape[0])
    image.pixels.foreach_set(full.ravel())
    image.filepath_raw = str(HERE / 'preview.webp')
    image.file_format = 'WEBP'
    image.save(quality=88)
    print('SHEET', full.shape[1], full.shape[0], (HERE / 'preview.webp').stat().st_size // 1024, 'KB')


def main():
    args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    library = load()
    failures = check(library) if not args or '--check' in args else []
    shots = [a for a in args if a in SHOTS] or ([] if args else list(SHOTS))
    for name in shots:
        SHOTS[name](library)
    if not args:
        sheet()
        bpy.ops.wm.save_as_mainfile(filepath=str(WORK / 'office-avatar-preview.blend'), compress=True)
    if failures:
        sys.exit(1)


main()
