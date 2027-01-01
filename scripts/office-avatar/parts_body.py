"""Torso, sleeves, hands, legs and chest accessories. Limb origins sit on their joints."""
import math

from mathutils import Matrix, Vector

from geo import TAU, Geo, sculpt, smooth, spline, superellipse, table

UPPER, FORE, PALM = 0.292, 0.289, 0.055
THIGH, SHIN, ANKLE = 0.255, 0.515, 0.085
SECTION = 2.5
# y, half width, half depth, centre z. Spine space: y = 0 is world 0.734.
TORSO = [(-0.15, 0.218, 0.150, 0.012), (-0.07, 0.238, 0.166, 0.01), (0.05, 0.236, 0.166, 0.008),
         (0.18, 0.231, 0.158, 0.006), (0.3, 0.232, 0.146, 0.006), (0.375, 0.212, 0.126, 0.01),
         (0.42, 0.158, 0.106, 0.016), (0.458, 0.1, 0.086, 0.022)]


def torso_at(y):
    return [table([(row[0], row[k]) for row in TORSO], y) for k in (1, 2, 3)]


def torso_ring(y, off=0.0, count=28):
    hw, hd, cz = torso_at(y)
    return [Vector((u, y, v + cz)) for u, v in superellipse(hw + off, hd + off, SECTION, count, TAU / count / 2)]


def chest(x, y, h=0.0):
    """Front surface of the torso."""
    hw, hd, cz = torso_at(y)
    u = min(0.999, abs(x) / hw)
    z = cz + hd * (1 - u ** SECTION) ** (1 / SECTION)
    n = Vector((math.copysign(u ** (SECTION - 1) / hw, x), 0.18 * smooth(0.2, 0.4, y) / hd,
                max(0.05, (1 - u ** SECTION) ** ((SECTION - 1) / SECTION)) / hd)).normalized()
    return Vector((x, y, z)) + n * h


def rounded(cx, cy, hw, hh, power=5, count=24):
    return [(cx + u, cy + v) for u, v in superellipse(hw, hh, power, count, TAU / count / 2)]


def pad(height, sink=0.006):
    return [(0, height), (0.62, height), (0.9, height * 0.86), (1, height * 0.3), (1.01, -sink)]


def shell(g, hem):
    """Common body. The hem band is a separate colour so every outfit has a clear lower edge."""
    ys = [-0.088, -0.04, 0.03, 0.11, 0.19, 0.26, 0.315, 0.36, 0.4, 0.435, 0.458]
    g.loft([torso_ring(y) for y in ys], 'cloth')
    flare = 0.011 if hem == 'rib' else 0.005
    rows = [(-0.158, -0.03), (-0.158, flare - 0.012), (-0.15, flare), (-0.095, flare + 0.002), (-0.083, flare - 0.004),
            (-0.079, -0.012)]
    rings = []
    for y, off in rows:
        ring = torso_ring(max(y, -0.15), off, 44 if hem == 'rib' else 28)
        rings.append([Vector((p.x, y, p.z)) for p in ring])
    rib = (lambda p: (1, 1, 1) if int((math.atan2(p.x, p.z) + math.pi) / TAU * 44 + .5) % 2 else (0.84,) * 3)
    g.loft(rings, 'cloth_shade', tint=rib if hem == 'rib' else (1, 1, 1))


def collar_path(points, count=23, lift=0.0):
    """Mirror a right-hand list of (x, y) front points into one smooth loop over the shoulders."""
    return [chest(x, y, lift) for x, y in spline(points, count)]


def shirt(g, apex, width, slot='shirt'):
    """V-shaped inset under the chin."""
    top = 0.43
    outline = spline([(-width, top), (-width * .55, (top + apex) / 2), (0, apex), (width * .55, (top + apex) / 2),
                      (width, top)], 15)
    outline += [(width * k, top + 0.012) for k in (0.6, 0.2, -0.2, -0.6)]
    g.patch(outline, chest, [(0, .004), (.5, .004), (.85, .004), (1, .004), (1.01, -.006)], slot, centre=(0, top - .06))


def torso_cardigan():
    g = Geo()
    shell(g, 'rib')
    shirt(g, 0.2, 0.112)
    # Ribbed V band, from behind the neck down to the apex, then the button placket.
    for side in (-1, 1):
        edge = [chest(side * x, y, .004) for x, y in spline([(.132, .425), (.104, .36), (.058, .272), (.006, .196)], 12)]
        g.tube([Vector((side * .1, .452, -.04)), Vector((side * .136, .445, .02))] + edge, .0185, 'cloth_shade', sides=8,
               flat=.72, up=(0, .2, 1))
    g.patch(rounded(0, .052, .021, .156, 8), chest, pad(.0085), 'cloth_shade')
    for y in (.155, .065, -.025):
        g.patch([(u, y + v) for u, v in superellipse(.0115, .0115, 2, 10)], chest, [(0, .0155), (.7, .0145), (1, .006)], 'trim')
    for side in (-1, 1):
        g.patch(rounded(side * .125, .012, .056, .046), chest, pad(.008), 'cloth')
        g.patch(rounded(side * .125, .052, .058, .0115), chest, pad(.0125), 'cloth_shade')
    return g


def torso_workjacket():
    g = Geo()
    shell(g, 'band')
    shirt(g, 0.262, 0.104)
    # Fold-down collar: two thick wedges meeting above the zip.
    for side in (-1, 1):
        outline = [(side * u, v) for u, v in ((.012, .262), (.05, .262), (.13, .335), (.155, .395), (.128, .432), (.085, .425),
                                              (.048, .35))]
        g.patch(outline, chest, pad(.0225), 'cloth_shade', centre=(side * .09, .35))
    g.tube(spline([(-.136, .432, .05), (-.125, .455, -.05), (0, .462, -.092), (.125, .455, -.05), (.136, .432, .05)], 15),
           .03, 'cloth_shade', sides=8, flat=.62, up=(0, .25, 1))
    # Storm flap with snaps.
    g.patch(rounded(.008, .09, .027, .182, 9), chest, pad(.0095), 'cloth')
    for y in (.225, .13, .035, -.055):
        g.patch([(.008 + u, y + v) for u, v in superellipse(.0105, .0105, 2, 10)], chest,
                [(0, .0155), (.7, .0145), (1, .006)], 'metal')
    # Chest pocket on the +X side is the colour accent from the reference.
    g.patch(rounded(.118, .182, .05, .044), chest, pad(.0095), 'trim')
    g.patch(rounded(.118, .22, .054, .0175, 4), chest, pad(.0155), 'trim', tint=(.84, .8, .76))
    for side in (-1, 1):
        slash = [chest(side * x, y, .004) for x, y in spline([(.15, .075), (.137, .03), (.12, -.02)], 7)]
        g.tube(slash, .0095, 'cloth_shade', sides=6)
    return g


def torso_hoodie():
    g = Geo()
    shell(g, 'rib')
    shirt(g, 0.315, 0.08)
    # Hood: one rolled, generous ring, plus the soft bag resting on the upper back.
    ring, radii = [], []
    for i in range(28):
        a = i * TAU / 28
        front = (1 + math.cos(a)) / 2
        ring.append(Vector((math.sin(a) * .152, .425 - .098 * front ** 2,
                            .01 + math.cos(a) * (.128 if math.cos(a) > 0 else .085))))
        radii.append(.041 + .012 * (1 - front))
    hood = Geo()
    hood.tube(ring, lambda t: radii[min(27, round(t * 27))], 'cloth', sides=12, closed=True)
    hood.oval((0, .385, -.102), (.148, .082, .068), 'cloth', Matrix.Rotation(.18, 3, 'X'), 10, 18)
    hood = sculpt(hood, 'cloth', .0095, 1100, 3, keep=lambda p: p.y > .2)
    g.add(hood.v, hood.f, 'cloth', normals=hood.n)
    for side in (-1, 1):
        cord = [chest(side * .052, .292, .012), chest(side * .056, .25, .013), chest(side * .059, .2, .01),
                chest(side * .058, .165 - .012 * side, .008)]
        g.tube(spline(cord, 9), .0082, 'trim', sides=6)
        g.oval(chest(side * .058, .152 - .012 * side, .009), (.0115, .0165, .0115), 'trim', lat=5, lon=8)
    # Kangaroo pocket with sloped openings.
    outline = [(-.085, .1), (.085, .1), (.105, .09), (.148, .0), (.145, -.06), (.12, -.07), (-.12, -.07), (-.145, -.06),
               (-.148, .0), (-.105, .09)]
    outline = [p for a, b in zip(outline, outline[1:] + outline[:1]) for p in (a, ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))]
    g.patch(outline, chest, pad(.0125), 'cloth', centre=(0, .012))
    for side in (-1, 1):
        g.tube([chest(side * x, y, .012) for x, y in ((.1, .088), (.124, .042), (.147, -.006))], .0062, 'cloth_shade', sides=6)
    return g


def ball(radius, height, top=True, count=4):
    """Quarter-circle profile closing a limb at a joint."""
    steps = [i / count * math.pi / 2 for i in range(count)]
    if top:
        return [(radius * math.cos(a), height + radius * math.sin(a)) for a in steps] + [(radius * .2, height + radius * .985)]
    return [(radius * .2, height - radius * .985)] + [(radius * math.cos(a), height - radius * math.sin(a)) for a in reversed(steps)]


def upperarm_sleeve():
    g = Geo()
    profile = ball(.086, .02, False) + [(.089, .055), (.0895, .12), (.086, .19), (.082, .25)] + ball(.0795, UPPER)
    return g.spindle(profile, 'cloth', 18)


def _forearm(g, slot, cuff_at):
    body = ball(.0785, 0, False) + [(.08, .05), (.078, .11), (.074, .17), (.071, cuff_at), (.05, cuff_at + .006)]
    g.spindle(body, slot, 18)


def forearm_ribcuff():
    g = Geo()
    _forearm(g, 'cloth', .232)
    cuff = Geo()
    rows = [(.05, .222), (.07, .223), (.0745, .231), (.0705, .25), (.0695, .268), (.066, .277), (.052, .279), (.046, .262)]
    rib = lambda p: (1, 1, 1) if int((math.atan2(p.x, p.z) + math.pi) / TAU * 24 + .5) % 2 else (.84,) * 3
    cuff.spindle(rows, 'cloth_shade', 24, tint=rib)
    return _merge(g, cuff)


def forearm_buttoncuff():
    g = Geo()
    _forearm(g, 'cloth', .222)
    g.spindle([(.05, .208), (.076, .21), (.08, .218), (.0785, .262), (.075, .275), (.055, .277), (.048, .258)], 'cloth_shade', 20)
    for side in (-1, 1):
        g.oval((side * .0785, .242, 0), (.007, .0115, .0115), 'metal', lat=5, lon=8)
    return g


def forearm_rolled():
    """Bare forearm with the sleeve pushed to the elbow."""
    g = Geo()
    g.spindle([(.03, .02), (.06, .03), (.061, .09), (.057, .15), (.05, .21), (.044, .26)] + ball(.041, FORE), 'skin', 16,
              tint=lambda p: (1, 1 - .1 * smooth(.1, .3, p.y), 1 - .14 * smooth(.1, .3, p.y)))
    g.spindle(ball(.0845, 0, False) + [(.085, .014), (.089, .024), (.0895, .05), (.0875, .074), (.08, .082), (.055, .08)], 'cloth_shade', 20)
    return g


def _merge(a, b):
    a.add(b.v, b.f, b.s[0])
    a.t[-len(b.t):] = b.t
    return a


def hand(side):
    """Palm faces local +Z, fingers extend along +Y from the wrist."""
    g = Geo()
    g.spindle([(.02, -.05), (.034, -.04), (.039, 0), (.045, .025)], 'skin', 14, squash=.9)
    g.oval((0, .05, 0), (.056, .05, .035), 'skin', lat=10, lon=16)
    return sculpt(g, 'skin', .0052, 420, 3)


def fingers(side):
    """Fused mitten: four readable stubs, one bend joint."""
    g = Geo()
    for i, length in enumerate((.056, .068, .066, .05)):
        x = (i - 1.5) * .0265 * -side
        g.tube([(x * .86, -.012, -.001), (x, length * .5, .001), (x * 1.06, length, .006)], lambda t: .0182 - .002 * t, 'skin', sides=10)
    return sculpt(g, 'skin', .0042, 560, 2)


def thumb(side):
    g = Geo()
    g.tube([(0, -.01, 0), (-side * .012, .024, .005), (-side * .016, .05, .01)], lambda t: .021 - .003 * t, 'skin', sides=10)
    return g


def neck():
    g = Geo()
    return g.spindle([(.06, -.11), (.108, -.1), (.1, -.04), (.098, .03), (.06, .05)], 'skin', 18,
                     tint=(.93, .78, .7), squash=.9)


def pelvis():
    g = Geo()
    rows = [(-.09, .13, .085), (-.088, .175, .115), (-.07, .2, .134), (-.03, .212, .142), (.04, .208, .142), (.085, .19, .13), (.09, .15, .1)]
    g.loft([[Vector((u, y, v)) for u, v in superellipse(hw, hd, 2.8, 24)] for y, hw, hd in rows], 'pants')
    return g


def thigh():
    g = Geo()
    profile = ball(.096, 0, False) + [(.0975, .05), (.096, .12), (.092, .19)] + ball(.0895, THIGH)
    return g.spindle(profile, 'pants', 18, direction=-1)


def shin():
    g = Geo()
    g.spindle(ball(.0895, 0, False) + [(.0895, .06), (.0875, .16), (.084, .28), (.081, .39), (.08, .42), (.05, .424)], 'pants', 18, direction=-1)
    g.spindle([(.06, .402), (.083, .404), (.088, .412), (.088, .462), (.0845, .472), (.066, .474), (.058, .45)], 'pants', 20, direction=-1,
              tint=(.78, .78, .8))
    g.spindle([(.04, .43), (.056, .44), (.056, .5), (.05, .53)], 'shirt', 14, direction=-1)
    return g


def shoe():
    """Ankle origin. Sole rests at -ANKLE."""
    g = Geo()

    def rings(rows):
        out = []
        for y, hw, back, front, power in rows:
            hd, cz = (front + back) / 2, (front - back) / 2
            ring = []
            for u, v in superellipse(hw, hd, power, 24):
                narrow = 1 - .13 * smooth(.02, -.1, v)
                ring.append(Vector((u * narrow, y - ANKLE, v + cz)))
            out.append(ring)
        return out

    g.loft(rings([(0, .08, .08, .182, 2.5), (.004, .095, .093, .197, 2.5), (.022, .1, .098, .204, 2.5), (.036, .097, .095, .2, 2.5),
                  (.039, .08, .08, .18, 2.5)]), 'sole')
    g.loft(rings([(.032, .09, .089, .192, 2.4), (.056, .094, .09, .193, 2.4), (.08, .09, .086, .178, 2.3), (.1, .079, .079, .14, 2.2),
                  (.116, .066, .072, .094, 2.1), (.126, .055, .066, .068, 2), (.13, .042, .05, .05, 2)]), 'shoe')
    for z, y in ((.088, .121), (.114, .114)):
        g.tube([(x, y - ANKLE - .9 * x * x / .05 * .25, z) for x in (-.036, -.018, 0, .018, .036)], .0078, 'sole', sides=6)
    return g


def lanyard():
    g = Geo()
    for side in (-1, 1):
        pts = [chest(side * x, y, .022) for x, y in spline([(.12, .425), (.088, .35), (.045, .24), (.008, .15)], 10)]
        g.tube([Vector((side * .1, .458, -.03))] + pts, .0105, 'acc', sides=6, flat=.45, up=(0, .1, 1))
    g.oval(chest(0, .139, .026), (.0125, .016, .0085), 'metal', lat=5, lon=8)
    lift = lambda u, v, h: Vector((u, v, chest(0, v, .019).z + h))
    g.patch(rounded(0, .07, .05, .062, 6), lift, pad(.0125, .008), 'shirt')
    g.patch(rounded(0, .107, .05, .0195, 5, 16), lift, [(0, .0142), (.8, .0142), (1, .0125)], 'acc')
    g.patch([(-.019 + u, .068 + v) for u, v in superellipse(.0145, .0145, 2, 12)], lift, [(0, .0148), (.8, .0145), (1, .012)], 'acc_soft')
    for y, w, x in ((.074, .0145, .021), (.056, .0125, .019), (.034, .034, 0)):
        g.patch(rounded(x, y, w, .0042, 3, 10), lift, [(0, .0145), (.8, .014), (1, .012)], 'acc_soft')
    return g


def badge_leader():
    """Crown pin. Origin at its back face, socket `badge`."""
    g = Geo()
    flat = lambda u, v, h: Vector((u, v, h))
    g.patch(superellipse(.041, .041, 2.6, 24), flat, [(0, .013), (.8, .013), (.95, .01), (1, 0)], 'metal')
    crown = [(-.024, -.014), (.024, -.014), (.027, .013), (.0125, .002), (0, .021), (-.0125, .002), (-.027, .013)]
    g.patch(crown, flat, [(0, .0195), (.88, .019), (1, .0125)], 'acc', centre=(0, -.005))
    return g
