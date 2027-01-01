"""Shared skeleton, pose solver and expression table. Pure maths in Three.js space, no scene access."""
import math

from mathutils import Euler, Matrix, Quaternion, Vector

from parts_body import ANKLE, FORE, PALM, SHIN, THIGH, UPPER, chest
from parts_head import BROW, EYE, MOUTH, face_point

SIDES = (('L', -1), ('R', 1))  # L = -X (left side of the screen), same as the existing employee.ts
PELVIS = (0, 0.63, -0.045)
SPINE = (0, 0.734, -0.058)
SHOULDER = (0.257, 0.351, 0.018)  # spine space -> world (0.257, 1.085, -0.04)


def _sockets():
    out = {
        'pelvis': ('root', PELVIS), 'spine': ('root', SPINE), 'neck': ('spine', (0, 0.469, 0.026)),
        'head': ('neck', (0, 0.296, 0)), 'mouth': ('head', tuple(face_point(*MOUTH))),
        'badge': ('spine', tuple(chest(0.125, 0.318, 0.004))),
    }
    for tag, side in SIDES:
        out['eye_' + tag] = ('head', tuple(face_point(side * EYE[0], EYE[1])))
        out['brow_' + tag] = ('head', tuple(face_point(side * BROW[0], BROW[1])))
        out['shoulder_' + tag] = ('root', (side * 0.257, 1.085, -0.04))
        out['elbow_' + tag] = ('root', None)
        out['wrist_' + tag] = ('root', None)
        out['fingers_' + tag] = ('wrist_' + tag, (0, 0.08, 0))
        out['thumb_' + tag] = ('wrist_' + tag, (-side * 0.04, 0.03, 0.006))
        out['hip_' + tag] = ('pelvis', (side * 0.108, 0, 0.01))
        out['knee_' + tag] = ('hip_' + tag, (0, -THIGH, 0))
        out['ankle_' + tag] = ('knee_' + tag, (0, -SHIN, 0))
    return out


SOCKETS = _sockets()
BADGE_ROT = Euler((-0.12, 0.3, 0))


def hand(at, pitch, roll=0.0, curl=0.2, elbow=0.0, yaw=0.0):
    """Same fields as employee-motion.ts; yaw (new, optional) twists the palm around the fingers."""
    return dict(at=at, pitch=pitch, roll=roll, curl=curl, elbow=elbow, yaw=yaw)


def both(at, pitch, roll=0.0, curl=0.2, elbow=0.0, yaw=0.0):
    """Mirror a right-hand target."""
    x, y, z = at
    return dict(left=hand((-x, y, z), pitch, -roll, curl, elbow, -yaw), right=hand(at, pitch, roll, curl, elbow, yaw))


SEATED = dict(leg_scale=1.0, legs=[(-1.453, 0.12, 1.453, 0.0)] * 2)
STAND_SCALE = 0.7
STANDING = dict(leg_scale=STAND_SCALE, legs=[(0.0, 0.05, 0.0, 0.0)] * 2)


def walk(phase):
    """legs = (hip pitch, yaw, knee bend, ankle). Negative hip pitch swings forward."""
    legs = []
    for offset in (0.0, math.pi):
        p = phase + offset
        swing = -0.5 * math.sin(p)
        bend = 0.12 + 0.6 * max(0.0, math.cos(p)) ** 1.5
        legs.append((swing, 0.04, bend, -0.6 * (swing + bend)))
    s = math.sin(phase)
    return dict(leg_scale=STAND_SCALE, legs=legs, lean=0.05, sway=0.008 * math.cos(phase),
                left=hand((-0.345, 0.55 + 0.04 * abs(s), 0.01 - 0.2 * s), 2.95 - 0.55 * max(0, -s), 0.06, 0.5, 0.8, 1.1),
                right=hand((0.345, 0.55 + 0.04 * abs(s), 0.01 + 0.2 * s), 2.95 - 0.55 * max(0, s), -0.06, 0.5, 0.8, -1.1))


POSES = {
    'typing': dict(SEATED, lean=.052, nod=.08, turn=-.11, face='focus', **both((.17, .9, .55), 1.57, -.06, .33, .85)),
    'wave': dict(SEATED, lean=-.021, sway=.047, lift=.012, nod=-.04, turn=.11, tilt=-.065, face='hello',
                 left=hand((-.214, .745, .183), 2.18, .15, .28), right=hand((.575, 1.45, .19), .07, -.15, .03)),
    'sit_idle': dict(SEATED, nod=.0, face='neutral', **both((.214, .745, .183), 2.18, -.15, .28)),
    'celebrate': dict(SEATED, lean=-.058, lift=.021, nod=-.11, turn=.04, tilt=-.07, face='joy',
                      left=hand((-.575, 1.53, .12), -.23, .28, .75), right=hand((.575, 1.56, .135), -.18, -.28, .75)),
    'stand': dict(STANDING, face='neutral', **both((.345, .535, .02), 3.0, -.06, .45, .8, -1.1)),
    'stand_wave': dict(STANDING, tilt=-.07, turn=.08, face='hello', left=hand((-.345, .535, .02), 3.0, .06, .45, .8, 1.1),
                       right=hand((.575, 1.45, .16), .07, -.15, .03)),
    'walk_contact': dict(walk(math.pi / 2), face='neutral'),
    'walk_pass': dict(walk(math.pi), face='neutral'),
}

# eye: module variant; eye_scale: height multiplier; brow: dy (m) and inner-end rotation (rad).
FACES = {
    'neutral': dict(eye='eye_open', eye_scale=1, brow_y=0, brow_rot=0, mouth='mouth_smile'),
    'hello': dict(eye='eye_open', eye_scale=1.04, brow_y=.014, brow_rot=.06, mouth='mouth_grin'),
    'joy': dict(eye='eye_happy', eye_scale=1, brow_y=.018, brow_rot=.08, mouth='mouth_grin'),
    'focus': dict(eye='eye_open', eye_scale=.88, brow_y=-.005, brow_rot=-.12, mouth='mouth_smile'),
    'think': dict(eye='eye_open', eye_scale=.8, brow_y=-.004, brow_rot=-.16, mouth='mouth_ponder'),
    'worried': dict(eye='eye_open', eye_scale=.72, brow_y=.01, brow_rot=.3, mouth='mouth_pout'),
    'sleep': dict(eye='eye_closed', eye_scale=1, brow_y=-.004, brow_rot=.05, mouth='mouth_surprise'),
    'blink': dict(eye='eye_closed', eye_scale=1, brow_y=0, brow_rot=0, mouth='mouth_smile'),
}


def _quat(x=0.0, y=0.0, z=0.0):
    """Same matrix as three.js Euler(x, y, z, 'XYZ')."""
    return (Matrix.Rotation(x, 3, 'X') @ Matrix.Rotation(y, 3, 'Y') @ Matrix.Rotation(z, 3, 'Z')).to_quaternion()


def _clearance(at, pitch, flex):
    """Port of the desk-edge clearance in employee.ts, seated only."""
    def step(x, a, b):
        t = min(1, max(0, (x - a) / (b - a)))
        return t * t * (3 - 2 * t)
    reach = .025 * math.sin(pitch) + .081 * max(0, math.sin(pitch + flex))
    forward = at[2] + max(.048, reach + .023)
    edge = .931 - .054 * step(at[2], .414, .493)
    drop = -.025 * math.cos(pitch) - .081 * math.cos(pitch + flex)
    return max(0, max(edge, .859 + drop) - at[1]) * step(forward, .273, .316)


def solve(pose):
    """Returns joint -> (parent, position, quaternion) and the vertical scale for thigh/shin modules."""
    scale = pose['leg_scale']
    seated = scale == 1.0
    get = lambda key: pose.get(key, 0.0)
    joints = {name: [parent, Vector(pos or (0, 0, 0)), Quaternion()] for name, (parent, pos) in SOCKETS.items()}
    joints['badge'][2] = BADGE_ROT.to_quaternion()

    # Legs first: the lower foot decides the pelvis height when standing.
    rise = 0.0
    lows = []
    for (tag, side), (pitch, yaw, bend, ankle) in zip(SIDES, pose['legs']):
        hip = (Matrix.Rotation(side * yaw, 3, 'Y') @ Matrix.Rotation(pitch, 3, 'X')).to_quaternion()
        joints['hip_' + tag][2] = hip
        joints['knee_' + tag][1] *= scale
        joints['ankle_' + tag][1] *= scale
        joints['knee_' + tag][2] = _quat(bend)
        joints['ankle_' + tag][2] = _quat(ankle)
        foot = hip @ (joints['knee_' + tag][1] + _quat(bend) @ joints['ankle_' + tag][1])
        flat = hip @ _quat(bend) @ _quat(ankle)
        lows.append(min((foot + flat @ Vector((0, -ANKLE, z))).y for z in (-.095, 0, .19)))
    if not seated:
        rise = -min(lows) - PELVIS[1]
    lift = Vector((get('sway'), rise + get('lift'), 0))
    joints['pelvis'][1] += Vector((get('sway') * .4, rise, 0))
    joints['spine'][1] += lift
    joints['spine'][2] = _quat(get('lean'), 0, get('sway') * -.8)
    joints['neck'][2] = _quat(get('nod'), get('turn'), get('tilt'))

    torso = Matrix.Translation(joints['spine'][1]) @ joints['spine'][2].to_matrix().to_4x4()
    for tag, side in SIDES:
        target = pose['left' if side < 0 else 'right']
        shoulder = torso @ Vector((side * SHOULDER[0], SHOULDER[1], SHOULDER[2]))
        palm = _quat(target['pitch'], target['yaw'], target['roll'])
        flex = target['curl'] * 1.45
        wrist = Vector(target['at']) + palm @ Vector((0, -PALM, 0))
        wrist.y += _clearance(target['at'], target['pitch'], flex) if seated else rise
        axis = wrist - shoulder
        distance = min(UPPER + FORE - .0001, max(.01, axis.length))
        axis.normalize()
        along = (distance ** 2 + UPPER ** 2 - FORE ** 2) / (2 * distance)
        away = math.sqrt(max(0, UPPER ** 2 - along ** 2))
        bend = target['elbow']
        pole = Vector((side * (.92 - bend * .57), -.84 + bend * 1.25, -.28 - bend * .34))
        pole = (pole - axis * pole.dot(axis)).normalized()
        elbow = shoulder + axis * along + pole * away
        wrist = shoulder + axis * distance
        up = Vector((0, 1, 0))
        joints['shoulder_' + tag][1:] = [shoulder, up.rotation_difference(elbow - shoulder)]
        joints['elbow_' + tag][1:] = [elbow, up.rotation_difference(wrist - elbow)]
        joints['wrist_' + tag][1:] = [wrist, palm]
        joints['fingers_' + tag][2] = _quat(flex)
        joints['thumb_' + tag][2] = _quat(0, 0, side * (.62 - target['curl'] * .5))
    return joints, scale


def worlds(joints):
    """Flatten the hierarchy to world matrices."""
    done = {'root': Matrix.Identity(4)}

    def visit(name):
        if name not in done:
            parent, pos, quat = joints[name]
            done[name] = visit(parent) @ Matrix.Translation(pos) @ quat.to_matrix().to_4x4()
        return done[name]
    for name in joints:
        visit(name)
    return done


def parts_for(look, face):
    """(module, socket) pairs for one avatar. Swapping a look key only swaps modules."""
    f = FACES[face]
    parts = [
        (look.get('head', 'head_round'), 'head'), (look['hair'], 'head'), (f['mouth'], 'mouth'),
        (look['torso'], 'spine'), ('neck_base', 'spine_neck'), ('pelvis_base', 'pelvis'),
    ]
    for tag, _ in SIDES:
        parts += [(f['eye'] + '_' + tag, 'eye_' + tag), ('brow_' + tag, 'brow_' + tag),
                  (look.get('upperarm', 'upperarm_sleeve'), 'shoulder_' + tag), (look['forearm'], 'elbow_' + tag),
                  ('hand_' + tag, 'wrist_' + tag), ('fingers_' + tag, 'fingers_' + tag), ('thumb_' + tag, 'thumb_' + tag),
                  ('thigh_base', 'hip_' + tag), ('shin_base', 'knee_' + tag), ('shoe_sneaker', 'ankle_' + tag)]
    for name in look.get('accessories', ()):
        parts.append((name, {'lanyard': 'spine', 'badge_leader': 'badge'}.get(name, 'head')))
    return parts


def placements(look, pose_name, face=None):
    """World matrices (Three.js space) for every module of one avatar."""
    pose = POSES[pose_name]
    joints, scale = solve(pose)
    world = worlds(joints)
    # The neck filler follows the torso, not the nod.
    world['spine_neck'] = world['spine'] @ Matrix.Translation((0, 0.469, 0.026))
    face = face or pose['face']
    f = FACES[face]
    out = []
    for module, socket in parts_for(look, face):
        m = world[socket].copy()
        if socket.startswith('eye_') and f['eye'] == 'eye_open':
            m = m @ Matrix.Diagonal((1, f['eye_scale'], 1, 1))
        elif socket.startswith('brow_'):
            side = -1 if socket.endswith('L') else 1
            m = m @ Matrix.Translation((0, f['brow_y'], 0)) @ Matrix.Rotation(-side * f['brow_rot'], 4, 'Z')
        elif module in ('thigh_base', 'shin_base'):
            m = m @ Matrix.Diagonal((1, scale, 1, 1))
        out.append((module, socket, m))
    return out


def dump_pose(name):
    """JSON-ready local transforms; quaternions are [x, y, z, w] like three.js."""
    joints, scale = solve(POSES[name])
    r = lambda values: [round(v, 5) + 0.0 for v in values]
    return dict(face=POSES[name]['face'], legScale=scale, joints={
        key: dict(position=r(pos), quaternion=r((q.x, q.y, q.z, q.w)))
        for key, (_, pos, q) in joints.items() if not key.startswith(('eye', 'brow', 'mouth', 'badge'))})
