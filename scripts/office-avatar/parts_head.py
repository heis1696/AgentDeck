"""Head, face, hair and head accessories. Origin = head centre, unless a socket is subtracted."""
import math

from mathutils import Matrix, Vector

from geo import TAU, Geo, sculpt, smooth, spline, superellipse, table

# Skull: a soft superellipsoid. Hair, face and glasses all derive from this one surface.
A, B, C, P = 0.362, 0.345, 0.322, 2.45
EYE = (0.156, -0.04)
BROW = (0.160, 0.066)
MOUTH = (0.0, -0.172)
EAR = (0.366, -0.045, -0.005)


def _widen(y):
    """Fuller cheeks below the eyes, a hint of taper at the temples."""
    return 1 + 0.035 * math.exp(-((y + 0.1) / 0.11) ** 2) - 0.03 * smooth(0.08, 0.3, y)


def head_dir(d):
    d = Vector(d).normalized()
    r = (abs(d.x / A) ** P + abs(d.y / B) ** P + abs(d.z / C) ** P) ** (-1 / P)
    p = d * r
    return Vector((p.x * _widen(p.y), p.y, p.z))


def head_depth(p):
    """Positive outside the skull, negative inside (approximate metres)."""
    x = p[0] / _widen(max(-B, min(B, p[1])))
    return ((abs(x / A) ** P + abs(p[1] / B) ** P + abs(p[2] / C) ** P) ** (1 / P) - 1) * 0.34


def head_normal(p):
    e = 0.002
    return Vector([head_depth([p[j] + (e if i == j else 0) for j in range(3)])
                   - head_depth([p[j] - (e if i == j else 0) for j in range(3)]) for i in range(3)]).normalized()


def face_point(x, y, h=0.0):
    inner = 1 - abs(x / (A * _widen(y))) ** P - abs(y / B) ** P
    p = Vector((x, y, C * max(0.0, inner) ** (1 / P)))
    return p + head_normal(p) * h if h else p


def face_normal(x, y):
    return head_normal(face_point(x, y))


def skin_paint(p, _n):
    """Warm fall-off towards the jaw, as in the reference gradient."""
    k = smooth(0.05, -0.34, p[1])
    return 1 - 0.05 * k, 1 - 0.19 * k, 1 - 0.27 * k


def head(jaw=0.0):
    g = Geo()
    n = 15
    index, verts, faces = {}, [], []

    def vertex(d):
        key = tuple(round(c, 5) for c in d)
        if key not in index:
            index[key] = len(verts)
            # Even out the cube-sphere spacing.
            p = head_dir([math.tan(c * math.pi / 4) for c in d])
            bump = 0.013 * math.exp(-(p.x / 0.032) ** 2 - ((p.y + 0.098) / 0.026) ** 2) if p.z > 0 else 0
            low = smooth(-0.06, -0.3, p.y) * jaw
            verts.append(Vector((p.x * (1 - low), p.y, p.z + bump)))
        return index[key]

    for axis in range(3):
        for sign in (-1, 1):
            for i in range(n):
                for j in range(n):
                    quad = []
                    for a, b in ((0, 0), (1, 0), (1, 1), (0, 1)):
                        d = [0, 0, 0]
                        d[axis] = sign
                        d[(axis + 1) % 3] = -1 + 2 * (i + a) / n
                        d[(axis + 2) % 3] = -1 + 2 * (j + b) / n
                        quad.append(vertex(d))
                    faces.append(quad if sign > 0 else quad[::-1])
    g.add(verts, faces, 'skin')

    def cheek(x, y, h=0.0):
        p = face_point(x, y, h)
        return Vector((p.x * (1 - smooth(-0.06, -0.3, p.y) * jaw), p.y, p.z))

    for side in (-1, 1):
        ear = Geo()
        tilt = Matrix.Rotation(side * 0.2, 3, 'Y') @ Matrix.Rotation(-side * 0.14, 3, 'Z')
        centre = Vector((side * EAR[0], EAR[1], EAR[2]))
        rings = []
        # Cupped ear: rim on the outside, dished centre facing front/side.
        for scale, out in ((0.55, -0.03), (1.0, -0.012), (1.06, 0.006), (0.96, 0.02), (0.76, 0.02), (0.5, 0.009)):
            rings.append([centre + tilt @ Vector((side * (0.03 + math.cos(a) * 0.052 * scale),
                                                  math.sin(a) * 0.088 * scale, out + 0.006))
                          for a in (i * TAU / 16 for i in range(16))])
        def inner(p, c=centre, t=tilt):
            q = t.transposed() @ (p - c)
            k = smooth(0.05, 0.02, math.hypot(q.x - side * 0.03, q.y * 0.62)) * smooth(0.005, 0.016, q.z)
            return 1 - 0.1 * k, 1 - 0.34 * k, 1 - 0.36 * k
        ear.loft(rings, 'skin', tint=inner)
        g.add(ear.v, ear.f, 'skin')
        g.t[-len(ear.t):] = ear.t
        # Blush shares the skin slot and fades to the same tint, so every skin tone stays consistent.
        outline = [(side * 0.226 + u, -0.117 + v) for u, v in superellipse(0.074, 0.036, 2, 20)]
        fade = lambda w: (1 - 0.03 * smooth(1, 0.3, w), 1 - 0.38 * smooth(1, 0.25, w), 1 - 0.36 * smooth(1, 0.25, w))
        g.patch(outline, cheek, [(0, 0.0022), (0.3, 0.0022), (0.55, 0.0021), (0.8, 0.0018), (1, 0.0009)],
                'skin', tint=fade, normals=face_normal)
    return g


def local(socket):
    """Surface function relative to a face socket."""
    origin = face_point(*socket)
    return lambda u, v, h=0.0: face_point(socket[0] + u, socket[1] + v, h) - origin


def dome(height, sink=0.005):
    return [(0, height), (0.45, height * 0.95), (0.78, height * 0.68), (0.94, height * 0.3), (1, -sink)]


def eye_open(side):
    g = Geo()
    surf = local((side * EYE[0], EYE[1]))
    g.patch(superellipse(0.0305, 0.051, 2.35, 20), surf, dome(0.013), 'ink')
    g.patch([(-0.0095 + u, 0.0215 + v) for u, v in superellipse(0.0098, 0.0112, 2, 10)], surf,
            [(0, 0.0165), (0.7, 0.0155), (1, 0.009)], 'white')
    return g


def stroke(socket, pts, radius, slot='lip', lift=0.0):
    g = Geo()
    surf = local(socket)
    g.tube([surf(u, v, lift) for u, v in spline(pts, 11)], radius, slot, sides=6)
    return g


def arc(half, rise, tilt=0.0, count=9):
    """Smooth parabola, positive rise arches upwards."""
    return [(half * k, rise * (1 - k * k) - rise / 2 + tilt * k) for k in (i / (count - 1) * 2 - 1 for i in range(count))]


def eye_closed(side):
    return stroke((side * EYE[0], EYE[1]), arc(.045, -.024), 0.0088, 'ink', 0.002)


def eye_happy(side):
    return stroke((side * EYE[0], EYE[1]), arc(.043, .036), 0.0094, 'ink', 0.002)


def brow(side):
    g = Geo()
    surf = local((side * BROW[0], BROW[1]))
    g.tube([surf(u, v, 0.003) for u, v in arc(.043, .019, -side * .004)],
           lambda t: 0.0068 + 0.0032 * math.sin(math.pi * t), 'brow', sides=6)
    return g


def mouth(kind):
    surf = local(MOUTH)
    g = Geo()
    if kind == 'smile':
        return stroke(MOUTH, arc(.05, -.031), 0.0088)
    if kind == 'pout':
        return stroke(MOUTH, arc(.041, .025), 0.0088)
    if kind == 'ponder':
        return stroke(MOUTH, [(-0.034, -0.005), (-0.008, 0.005), (0.016, 0.0), (0.04, 0.009)], 0.0088)
    if kind == 'surprise':
        g.patch(superellipse(0.0235, 0.03, 2, 18), surf, dome(0.007), 'lip')
        g.patch([(u, -0.013 + v) for u, v in superellipse(0.0145, 0.0105, 2, 12)], surf,
                [(0, 0.0105), (0.7, 0.0098), (1, 0.005)], 'tongue')
        return g
    # Grin: a rounded D, flat on top, with a soft tooth band and tongue.
    outline = []
    for i in range(26):
        a = i * TAU / 26
        outline.append((math.cos(a) * 0.066, math.sin(a) * (0.014 if math.sin(a) > 0 else 0.046)))
    g.patch(outline, surf, dome(0.007), 'lip', centre=(0, -0.01))
    g.patch([(u, -0.001 + v) for u, v in superellipse(0.045, 0.0085, 3, 16)], surf,
            [(0, 0.0112), (0.8, 0.0105), (1, 0.005)], 'white')
    g.patch([(u, -0.029 + v) for u, v in superellipse(0.029, 0.011, 2, 14)], surf,
            [(0, 0.0108), (0.75, 0.01), (1, 0.004)], 'tongue')
    return g


# ---- Hair ---------------------------------------------------------------------------------

def hair_point(az, el, off, hang=0.0):
    """Head-hugging coordinates in degrees. Below the equator 1 degree = 5 mm; hang=1 falls straight."""
    a, e = math.radians(az), math.radians(max(el, 0))
    p = head_dir((math.sin(a) * math.cos(e), math.sin(e), math.cos(a) * math.cos(e)))
    if el >= 0:
        return p + head_normal(p) * off
    y = el * 0.005
    fit = max(0.0, 1 - abs(y / B) ** P) ** (1 / P)
    k = hang + (1 - hang) * max(0.42, fit)
    flat = Vector((p.x, 0, p.z))
    return Vector((p.x * k, y, p.z * k)) + flat.normalized() * off


def lock(g, path, width, thick=0.034, hang=0.0, tip=0.2, root=0.55, rings=13):
    """A tapered, lens-shaped bundle of hair flowing over the skull."""
    samples = spline(path, rings)
    centres = [hair_point(az, el, off, hang) for az, el, off in samples]
    loops = []
    for i, c in enumerate(centres):
        t = i / (rings - 1)
        tangent = (centres[min(i + 1, rings - 1)] - centres[max(i - 1, 0)]).normalized()
        outward = Vector((c.x, max(c.y, 0) if hang else c.y, c.z)).normalized()
        outward = (outward - tangent * outward.dot(tangent)).normalized()
        side = tangent.cross(outward)
        grow = root + (1 - root) * smooth(0, 0.35, t)
        taper = 1 - (1 - tip) * smooth(0.5, 1, t) ** 1.25
        w, h = width * grow * taper, thick * (0.75 + 0.25 * grow) * (0.45 + 0.55 * taper)
        loops.append([c + side * (math.cos(k * TAU / 12) * w) + outward * (math.sin(k * TAU / 12) * h)
                      for k in range(12)])
    g.loft(loops, 'hair')


def cap(g, hairline, off):
    """Closed shell between the skull and the hair volume, trimmed at the hairline (azimuth -> elevation)."""
    columns, steps = 56, 14
    outer, inner = [], []
    for s in range(1, steps + 1):
        t = s / steps
        ring_o, ring_i = [], []
        for i in range(columns):
            az = i * 360 / columns - 180
            el = 90 - (90 - table(hairline, abs(az))) * t
            edge = 1 - 0.72 * smooth(0.8, 1, t)
            ring_o.append(hair_point(az, el, off(az, el) * edge))
            ring_i.append(hair_point(az, el, -0.035))
        outer.append(ring_o)
        inner.append(ring_i)
    g.loft(outer + inner[::-1], 'hair')


SHORT_LINE = [(0, 42), (30, 38), (58, 27), (76, 6), (86, 2), (104, 8), (122, -22), (150, -42), (180, -46)]


def back_locks(g, azimuths, width=0.078, off=0.088, end=-47, crown=(180, 80), lift=0.015):
    for i, az in enumerate(azimuths):
        jitter = 3 * math.sin(i * 2.4)
        g_az = crown[0] + (az - crown[0]) * 0.5
        lock(g, [(g_az, crown[1], off * 0.6), (az, 58, off), (az + jitter, 24, off * 0.9),
                 (az + jitter, -14, off * 0.68), (az + jitter * 2, end + 3 * math.cos(i * 2), lift)], width, 0.03)


def finish_hair(g, target):
    return sculpt(g, 'hair', 0.0098, target, iterations=4, keep=lambda p: head_depth(p) > -0.008)


def parted(g, side=1):
    """Shared swept fringe. side=1 parts on +X."""
    cap(g, SHORT_LINE, lambda az, el: 0.058 + 0.026 * smooth(10, 80, el))
    big = [
        ([(13, 49, .03), (-4, 46, .066), (-24, 33, .066), (-41, 17.5, .03)], .07),
        ([(14, 60, .05), (-14, 56, .092), (-44, 39, .084), (-63, 13, .034)], .08),
        ([(17, 72, .065), (-34, 67, .102), (-68, 43, .088), (-80, 9, .048), (-83, -15, .016)], .083),
        ([(24, 82, .065), (-82, 70, .102), (-100, 42, .084), (-104, 9, .046)], .083),
    ]
    small = [
        ([(11, 50, .03), (25, 46, .064), (41, 34, .06), (53, 21, .028)], .058),
        ([(13, 62, .05), (38, 56, .088), (62, 36, .078), (77, 7, .044), (82, -14, .016)], .076),
        ([(20, 76, .065), (70, 67, .098), (98, 42, .08), (103, 9, .046)], .08),
    ]
    for path, width in big + small:
        lock(g, [(az * side, el, off) for az, el, off in path], width)


def hair_sidepart():
    g = Geo()
    parted(g)
    back_locks(g, (126, 148, 170, 192, 214, 234))
    return finish_hair(g, 3500)


def hair_bun():
    g = Geo()
    parted(g, -1)
    # Combed up towards the bun instead of hanging to the nape.
    for i, az in enumerate((118, 142, 166, 190, 214, 238)):
        lock(g, [(az, -44, .012), (az, -10, .05), (az - 4, 28, .072), (165 + (az - 165) * .35, 62, .07)],
             .074, .028, tip=.5, root=.5)
    c = Vector((0.19, 0.395, -0.11))
    lean = Matrix.Rotation(-0.42, 3, 'Z') @ Matrix.Rotation(-0.4, 3, 'X')
    g.oval(c, (0.15, 0.144, 0.15), 'hair', lean, 14, 22)
    # One continuous coil wraps the bun and tucks under.
    coil = []
    for i in range(64):
        t = i / 63
        a, h = t * TAU * 2.1, 0.085 - 0.18 * t
        r = 0.138 * math.sqrt(max(0.04, 1 - (h / 0.14) ** 2))
        coil.append(c + lean @ Vector((math.cos(a) * r, h, math.sin(a) * r)))
    g.tube(coil, lambda t: 0.008 + 0.02 * math.sin(math.pi * min(1, t * 1.05 + 0.02)), 'hair', sides=8)
    return finish_hair(g, 3800)


def hair_bob():
    g = Geo()
    line = [(0, 27), (36, 25), (60, 18), (80, 6), (96, 10), (112, -28), (180, -52)]
    cap(g, line, lambda az, el: 0.064 + 0.026 * smooth(10, 80, el))
    # Broad fringe panels. Only the two gaps from the reference stay open.
    for path, width in [
        ([(-26, 82, .06), (-62, 62, .094), (-64, 38, .084), (-55, 15, .04)], .1),
        ([(-12, 80, .06), (-34, 60, .096), (-41, 38, .088), (-38, 15.5, .04)], .092),
        ([(2, 80, .06), (-6, 58, .098), (-6, 38, .09), (-2, 15.5, .042)], .096),
        ([(8, 80, .06), (10, 58, .1), (12, 38, .092), (14, 15.5, .042)], .098),
        ([(14, 80, .06), (26, 58, .098), (30, 38, .09), (30, 16, .042)], .092),
        ([(26, 82, .06), (58, 62, .094), (66, 38, .084), (62, 13, .04)], .094),
    ]:
        lock(g, path, width, .036, tip=.62, root=.7)
    for side in (-1, 1):
        lock(g, [(side * 40, 82, .06), (side * 80, 62, .094), (side * 82, 30, .07), (side * 80, 2, .046),
                 (side * 77, -20, .018)], .082, tip=.35, root=.7)
    # One full curtain behind the ears, turned in at the ends, with shallow bundle grooves.
    for i, az in enumerate((101, 116, 132, 148, 164, 180, 196, 212, 228, 244, 259)):
        drop = -62 + 2 * math.cos(i * 2.1)
        lock(g, [(180 + (az - 180) * .5, 82, .06), (az, 56, .088), (az, 18, .07), (az, -24, .072), (az, -46, .074),
                 (az + (180 - az) * .04, drop, .034)], .088, .036, hang=.93, tip=.72, root=.7, rings=15)
    return finish_hair(g, 4000)


def hair_quiff():
    g = Geo()
    cap(g, SHORT_LINE, lambda az, el: 0.034 + 0.05 * smooth(25, 75, el))
    # Front bundles leave the hairline, lift off the forehead and sweep over to -X.
    for az, lean, high in ((46, 12, .088), (29, 16, .104), (11, 20, .118), (-8, 22, .122), (-27, 20, .112), (-45, 14, .094)):
        lock(g, [(az, 35 - abs(az) * .06, -.012), (az - lean * .3, 45, high * .68), (az - lean, 59, high),
                 (az - lean * 2.2, 76, high * .84), (az - lean * 4, 84, .05)], .074, .04, tip=.5, root=.85)
    for side in (-1, 1):
        for az, top in ((70, 42), (92, 50), (113, 50)):
            lock(g, [(side * (az - 12), top + 20, .066), (side * az, top, .07), (side * (az + 4), 26, .054),
                     (side * (az + 5), 7 if az > 80 else -8, .018)], .076, .028, root=.7)
    back_locks(g, (134, 157, 180, 203, 226), off=.074, end=-45)
    return finish_hair(g, 3600)


def hair_ponytail():
    g = Geo()
    cap(g, SHORT_LINE, lambda az, el: 0.05 + 0.024 * smooth(10, 80, el))
    # Centre curtain bangs leave the forehead open.
    for side in (-1, 1):
        for path, width in [
            ([(1, 52, .03), (14, 47, .066), (33, 34, .066), (52, 16, .03)], .06),
            ([(3, 64, .05), (28, 57, .088), (58, 37, .078), (74, 8, .04), (77, -24, .018)], .068),
            ([(6, 77, .06), (60, 67, .09), (94, 44, .072), (112, 18, .05)], .078),
        ]:
            lock(g, [(az * side, el, off) for az, el, off in path], width)
    for az in (116, 138, 160, 180, 200, 222, 244):
        lock(g, [(az, -43, .012), (az, -12, .046), (180 + (az - 180) * .8, 16, .06), (180 + (az - 180) * .2, 36, .05)],
             .07, .028, tip=.5, root=.5)
    # Tail: three overlapping bundles sharing one springy arc.
    for dx, w, dz, end in ((-.045, .066, 0, -.2), (.05, .064, .004, -.235), (0, .074, -.045, -.285)):
        pts = spline([(0, .205, -.33), (dx * .5, .235, -.43 + dz * .5), (dx, .1, -.505 + dz), (dx * 1.1, -.08, -.49 + dz),
                      (dx * .5, end, -.425 + dz * .3)], 16)
        g.tube(pts, lambda t, w=w: w * (.62 + .38 * smooth(0, .3, t)) * (1 - .74 * smooth(.5, 1, t)), 'hair', sides=12)
    hair = finish_hair(g, 3800)
    tie = [Vector((0, .222, -.385)) + Matrix.Rotation(-0.25, 3, 'X') @ Vector((math.cos(a) * .064, math.sin(a) * .064, 0))
           for a in (i * TAU / 18 for i in range(18))]
    hair.tube(tie, .0215, 'trim', sides=7, closed=True)
    return hair


SHEEN = Vector((-0.45, 0.78, 0.5)).normalized()


def hair_paint(p, n):
    """Broad baked sheen plus darker tips, echoing the highlight stroke in the reference."""
    glow = max(0.0, n.dot(SHEEN)) ** 5
    k = 0.66 + 0.34 * glow - 0.12 * smooth(0.02, -0.3, p[1])
    return k, k * (1 - 0.03 * (1 - glow)), k


# ---- Head accessories ---------------------------------------------------------------------

def _lens_z(x):
    return 0.35 - 0.42 * x * x


def glasses(power, hw, hh):
    g = Geo()
    for side in (-1, 1):
        cx, cy = side * 0.161, -0.046
        g.tube([(cx + u, cy + v, _lens_z(cx + u)) for u, v in superellipse(hw, hh, power, 32, 0.05)],
               0.0112, 'frame', sides=7, closed=True)
        edge = 0.161 + hw
        g.tube(spline([(side * (edge + .002), -0.026, _lens_z(edge) - 0.002), (side * 0.345, -0.018, 0.248),
                       (side * 0.389, -0.012, 0.13), (side * 0.398, -0.012, 0.03), (side * 0.386, -0.05, -0.055)], 13),
               0.0095, 'frame', sides=6)
    inner = 0.161 - hw
    g.tube([(u, -0.03 + 0.011 * (1 - (u / inner) ** 2), _lens_z(0) + .002) for u in
            (inner * (i / 3 - 1) for i in range(7))], 0.0095, 'frame', sides=6)
    return g


def headphones():
    g = Geo()
    band = []
    for u, v in superellipse(0.47, 0.514, 3.4, 56):
        if v >= -0.001:
            band.append((u, v - 0.02, -0.035))
    band.sort(key=lambda p: math.atan2(p[1] + 0.02, p[0]))
    outward = lambda t: Vector((math.cos(t * math.pi), math.sin(t * math.pi), 0))
    g.tube(band, 0.029, 'acc', sides=10, flat=0.55, up=outward)
    pad = [Vector(p) for p in band[6:-6]]
    g.tube([p - Vector((p.x, p.y, 0)).normalized() * 0.012 for p in pad], 0.024, 'acc_soft', sides=8, flat=0.5,
           up=lambda t: outward(0.2 + 0.6 * t))
    for side in (-1, 1):
        for x, r, slot, depth in ((0.408, 0.102, 'acc_soft', 0.03), (0.453, 0.094, 'acc', 0.03)):
            rings = []
            for scale, d in ((0.5, -1), (0.9, -0.95), (1, -0.45), (1, 0.45), (0.88, 0.92), (0.45, 1.05)):
                rings.append([(side * (x + d * depth), -0.045 + math.sin(a) * r * scale * 1.06,
                               -0.02 + math.cos(a) * r * scale) for a in (i * TAU / 22 for i in range(22))])
            g.loft(rings, slot)
        g.loft([[(side * x, -0.045 + math.sin(a) * r, -0.02 + math.cos(a) * r) for a in
                 (i * TAU / 18 for i in range(18))] for x, r in ((0.476, 0.052), (0.49, 0.05), (0.492, 0.04))], 'trim')
    return g


def earrings():
    g = Geo()
    for side in (-1, 1):
        g.oval((side * 0.408, -0.137, 0.022), (0.0165, 0.0165, 0.0165), 'metal', lat=6, lon=10)
    return g
