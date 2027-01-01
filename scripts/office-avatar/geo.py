"""Geometry helpers. Everything is authored in Three.js space (+Y up, +Z front, metres)."""
import math

import bpy
import bmesh
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

TAU = math.tau
# Three.js (x, y, z) -> Blender (x, -z, y). The glTF exporter applies the inverse.
TO_BLENDER = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))
COLOR = 'Col'


def lerp(a, b, t):
    return a + (b - a) * t


def smooth(a, b, x):
    t = min(1.0, max(0.0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


def table(points, x):
    """Piecewise smooth lookup over sorted (x, value) pairs."""
    if x <= points[0][0]:
        return points[0][1]
    for (x0, v0), (x1, v1) in zip(points, points[1:]):
        if x <= x1:
            return lerp(v0, v1, smooth(x0, x1, x))
    return points[-1][1]


def spline(points, count):
    """Catmull-Rom samples through tuples of any size."""
    points = [tuple(map(float, p)) for p in points]
    last = len(points) - 1
    out = []
    for i in range(count):
        u = i / (count - 1) * last
        k = min(int(u), last - 1)
        t = u - k
        p1, p2 = points[k], points[k + 1]
        p0 = points[k - 1] if k else tuple(2 * a - b for a, b in zip(p1, p2))
        p3 = points[k + 2] if k + 2 <= last else tuple(2 * b - a for a, b in zip(p1, p2))
        out.append(tuple(
            0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3)
            for a, b, c, d in zip(p0, p1, p2, p3)))
    return out


def superellipse(hw, hd, power, count, phase=0.0):
    out = []
    for i in range(count):
        a = phase + i * TAU / count
        c, s = math.cos(a), math.sin(a)
        out.append((math.copysign(abs(c) ** (2 / power), c) * hw, math.copysign(abs(s) ** (2 / power), s) * hd))
    return out


class Geo:
    """Mesh accumulator: vertices, faces, material slot per face, linear tint and optional normal per vertex."""

    def __init__(self):
        self.v, self.f, self.s, self.t, self.n = [], [], [], [], []

    def add(self, verts, faces, slot, tint=(1, 1, 1), out=None, normals=None):
        verts = [Vector(p) for p in verts]
        # Closed pieces are oriented by signed volume, open patches by an outward direction.
        score = 0.0
        for face in faces:
            a = verts[face[0]]
            for i in range(1, len(face) - 1):
                cross = (verts[face[i]] - a).cross(verts[face[i + 1]] - a)
                score += cross.dot(Vector(out)) if out else cross.dot(a)
        if score < 0:
            faces = [tuple(reversed(face)) for face in faces]
        base = len(self.v)
        self.v += verts
        self.f += [tuple(i + base for i in face) for face in faces]
        self.s += [slot] * len(faces)
        self.t += [tint(p) if callable(tint) else tint for p in verts]
        self.n += normals if normals else [None] * len(verts)
        return self

    def loft(self, rings, slot, tint=(1, 1, 1), caps=True):
        m = len(rings[0])
        verts = [p for ring in rings for p in ring]
        faces = []
        for r in range(len(rings) - 1):
            for i in range(m):
                j = (i + 1) % m
                faces.append((r * m + i, r * m + j, (r + 1) * m + j, (r + 1) * m + i))
        if caps:
            for ring, sign in ((0, 1), (len(rings) - 1, -1)):
                centre = sum((Vector(p) for p in rings[ring]), Vector()) / m
                verts.append(centre)
                c = len(verts) - 1
                for i in range(m):
                    j = (i + 1) % m
                    tri = (c, ring * m + j, ring * m + i)
                    faces.append(tri if sign > 0 else tuple(reversed(tri)))
        return self.add(verts, faces, slot, tint)

    def spindle(self, profile, slot, sides=16, tint=(1, 1, 1), direction=1, squash=1.0):
        """Solid of revolution around local Y. profile = (radius, height)."""
        rings = []
        for radius, height in profile:
            rings.append([(math.cos(i * TAU / sides) * radius, height * direction,
                           math.sin(i * TAU / sides) * radius * squash) for i in range(sides)])
        return self.loft(rings, slot, tint)

    def oval(self, centre, radius, slot, rot=None, lat=8, lon=14, tint=(1, 1, 1)):
        centre = Vector(centre)
        rot = rot or Matrix.Identity(3)
        rings = []
        for k in range(lat):
            a = math.pi * (k + 0.5) / lat
            # Poles are closed by loft caps, so push the end rings out slightly.
            rings.append([centre + rot @ Vector((
                math.sin(a) * math.cos(i * TAU / lon) * radius[0],
                math.cos(a) * radius[1] * (1.02 if k in (0, lat - 1) else 1),
                math.sin(a) * math.sin(i * TAU / lon) * radius[2])) for i in range(lon)])
        return self.loft(rings, slot, tint)

    def tube(self, points, radius, slot, sides=8, closed=False, flat=1.0, up=None, tint=(1, 1, 1)):
        """Round tube with soft ends. radius is a number or a function of t; flat scales along `up`."""
        pts = [Vector(p) for p in points]
        count = len(pts)
        rings = []
        normal = None
        for i, p in enumerate(pts):
            a = pts[i - 1] if (i or closed) else p
            b = pts[(i + 1) % count] if (i + 1 < count or closed) else p
            tangent = (b - a).normalized()
            if up is not None:
                ref = up(i / max(1, count - 1)) if callable(up) else Vector(up)
                normal = (ref - tangent * ref.dot(tangent)).normalized()
            elif normal is None:
                ref = Vector((0, 0, 1)) if abs(tangent.z) < 0.9 else Vector((0, 1, 0))
                normal = (ref - tangent * ref.dot(tangent)).normalized()
            else:
                normal = (normal - tangent * normal.dot(tangent)).normalized()
            side = tangent.cross(normal)
            r = radius(i / max(1, count - 1)) if callable(radius) else radius

            def ring(centre, scale):
                return [centre + (side * math.cos(k * TAU / sides) + normal * (math.sin(k * TAU / sides) * flat))
                        * (r * scale) for k in range(sides)]
            if not closed and i == 0:
                rings.append(ring(p - tangent * r * 0.72, 0.45))
                rings.append(ring(p - tangent * r * 0.42, 0.82))
            rings.append(ring(p, 1))
            if not closed and i == count - 1:
                rings.append(ring(p + tangent * r * 0.42, 0.82))
                rings.append(ring(p + tangent * r * 0.72, 0.45))
        if closed:
            m = sides
            verts = [v for ring_ in rings for v in ring_]
            faces = [(r * m + i, r * m + (i + 1) % m, (r + 1) % count * m + (i + 1) % m, (r + 1) % count * m + i)
                     for r in range(count) for i in range(m)]
            return self.add(verts, faces, slot, tint)
        return self.loft(rings, slot, tint)

    def patch(self, outline, surface, profile, slot, centre=None, tint=(1, 1, 1), normals=None):
        """Raised pad over a surface. outline = 2D points, surface(u, v, h) -> point, profile = (scale, height)."""
        m = len(outline)
        cu, cv = centre or (sum(p[0] for p in outline) / m, sum(p[1] for p in outline) / m)
        verts = [surface(cu, cv, profile[0][1])]
        uv = [(cu, cv)]
        weights = [0.0]
        for scale, height in profile[1:]:
            for u, v in outline:
                q = (cu + (u - cu) * scale, cv + (v - cv) * scale)
                uv.append(q)
                weights.append(scale)
                verts.append(surface(q[0], q[1], height))
        faces = [(0, 1 + i, 1 + (i + 1) % m) for i in range(m)]
        for r in range(len(profile) - 2):
            a, b = 1 + r * m, 1 + (r + 1) * m
            for i in range(m):
                j = (i + 1) % m
                faces.append((a + i, b + i, b + j, a + j))
        out = Vector(surface(cu, cv, 0.05)) - Vector(surface(cu, cv, 0))
        base = len(self.v)
        self.add(verts, faces, slot, (1, 1, 1), out=out, normals=[normals(*q) for q in uv] if normals else None)
        if callable(tint):
            for i, weight in enumerate(weights):
                self.t[base + i] = tint(weight)
        else:
            for i in range(len(verts)):
                self.t[base + i] = tint
        return self

    def moved(self, offset):
        offset = Vector(offset)
        self.v = [p + offset for p in self.v]
        return self

    def mirrored(self):
        out = Geo()
        flip = lambda p: Vector((-p[0], p[1], p[2]))
        out.v = [flip(p) for p in self.v]
        out.f = [tuple(reversed(face)) for face in self.f]
        out.s, out.t = list(self.s), list(self.t)
        out.n = [flip(n) if n else None for n in self.n]
        return out

    def bvh(self):
        return BVHTree.FromPolygons([tuple(p) for p in self.v], self.f)


def _to_bmesh(geo):
    bm = bmesh.new()
    verts = [bm.verts.new(p) for p in geo.v]
    for face in geo.f:
        bm.faces.new([verts[i] for i in face])
    bm.normal_update()
    return bm


def sculpt(geo, slot, voxel, target, iterations=4, keep=None, factor=0.5):
    """Fuse overlapping pieces into one clay surface, then reduce. Keeps the dense normals on the light mesh."""
    bm = _to_bmesh(geo)
    dense = bpy.data.meshes.new('tmp_dense')
    bm.to_mesh(dense)
    bm.free()
    obj = bpy.data.objects.new('tmp_dense', dense)
    bpy.context.scene.collection.objects.link(obj)
    remesh = obj.modifiers.new('fuse', 'REMESH')
    remesh.mode, remesh.voxel_size = 'VOXEL', voxel
    soften = obj.modifiers.new('soften', 'SMOOTH')
    soften.iterations, soften.factor = iterations, factor
    fused = bpy.data.meshes.new_from_object(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    dense_normals = [n.vector.copy() for n in fused.vertex_normals]
    tree = BVHTree.FromPolygons([v.co for v in fused.vertices], [tuple(p.vertices) for p in fused.polygons])
    polygons = [tuple(p.vertices) for p in fused.polygons]
    points = [v.co.copy() for v in fused.vertices]

    bm = bmesh.new()
    bm.from_mesh(fused)
    if keep:
        hidden = [f for f in bm.faces if not any(keep(v.co) for v in f.verts)]
        bmesh.ops.delete(bm, geom=hidden, context='FACES')
        loose = [v for v in bm.verts if not v.link_faces]
        bmesh.ops.delete(bm, geom=loose, context='VERTS')
    bmesh.ops.triangulate(bm, faces=bm.faces)
    light = bpy.data.meshes.new('tmp_light')
    bm.to_mesh(light)
    ratio = min(1.0, target / max(1, len(bm.faces)))
    bm.free()
    obj.modifiers.clear()
    obj.data = light
    reduce = obj.modifiers.new('reduce', 'DECIMATE')
    reduce.ratio = ratio
    low = bpy.data.meshes.new_from_object(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bm = bmesh.new()
    bm.from_mesh(low)
    # Collapse slivers left by decimation.
    bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=2e-4)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bm.to_mesh(low)
    bm.free()

    out = Geo()
    out.v = [v.co.copy() for v in low.vertices]
    out.f = [tuple(p.vertices) for p in low.polygons]
    out.s = [slot] * len(out.f)
    out.t = [(1, 1, 1)] * len(out.v)
    for p in out.v:
        hit, _, index, _ = tree.find_nearest(p)
        weights = [1 / max(1e-6, (points[i] - hit).length) for i in polygons[index]]
        normal = sum((dense_normals[i] * w for i, w in zip(polygons[index], weights)), Vector())
        out.n.append(normal.normalized())
    bpy.data.objects.remove(obj)
    for mesh in (dense, fused, light, low):
        bpy.data.meshes.remove(mesh)
    return out


def _directions(count):
    golden = math.pi * (3 - math.sqrt(5))
    out = []
    for i in range(count):
        y = 1 - 2 * (i + 0.5) / count
        r = math.sqrt(1 - y * y)
        out.append(Vector((math.cos(i * golden) * r, y, math.sin(i * golden) * r)))
    return out


RAYS = _directions(96)


def bake(geo, normals, reach, strength, extra=(), near=0.0025):
    """Cavity shading into the tint, so flat material colours still read as soft clay."""
    trees = [geo.bvh(), *extra]
    shade = []
    for p, n in zip(geo.v, normals):
        start = p + n * near
        total = blocked = 0.0
        for d in RAYS:
            c = d.dot(n)
            if c < 0.08:
                continue
            total += c
            close = min((hit[3] for hit in (t.ray_cast(start, d, reach) for t in trees) if hit[3] is not None),
                       default=None)
            if close is not None:
                blocked += c * (1 - close / reach) ** 0.6
        shade.append(strength * blocked / total if total else 0)
    return shade


def finish(name, geo, materials, paint=None, reach=0.13, strength=0.9, extra=(), near=0.0025):
    """Create the Blender mesh. paint(point, normal) returns an additional linear RGB multiplier."""
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([TO_BLENDER.to_3x3() @ p for p in geo.v], [], geo.f)
    slots = sorted(set(geo.s), key=geo.s.index)
    for slot in slots:
        mesh.materials.append(materials[slot])
    for poly, slot in zip(mesh.polygons, geo.s):
        poly.material_index = slots.index(slot)
        poly.use_smooth = True
    mesh.update()
    back = TO_BLENDER.to_3x3().transposed()
    normals = [n if n else back @ mesh.vertex_normals[i].vector for i, n in enumerate(geo.n)]
    if any(geo.n):
        mesh.normals_split_custom_set_from_vertices([TO_BLENDER.to_3x3() @ n for n in normals])
    shade = bake(geo, normals, reach, strength, extra, near)
    attr = mesh.color_attributes.new(COLOR, 'FLOAT_COLOR', 'POINT')
    for i, (p, n, t, s) in enumerate(zip(geo.v, normals, geo.t, shade)):
        extra_tint = paint(p, n) if paint else (1, 1, 1)
        # Shadows lean warm: red survives longest, like light bouncing inside clay.
        ao = (1 - s * 0.78, 1 - s * 0.95, 1 - s * 0.9)
        attr.data[i].color = (*(min(1, max(0, a * b * c)) for a, b, c in zip(t, extra_tint, ao)), 1)
    mesh.color_attributes.active_color = attr
    mesh.validate()
    return mesh
