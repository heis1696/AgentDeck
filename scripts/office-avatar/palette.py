"""Material slots, colour sets and sample looks. Data only."""


def linear(color):
    rgb = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    return [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb]


# slot: default colour, roughness, metalness
SLOTS = {
    'skin': ('#ffdcb4', .72, 0), 'hair': ('#5d5564', .6, 0), 'brow': ('#654037', .8, 0),
    'ink': ('#382e35', .38, 0), 'white': ('#fff8e6', .5, 0), 'lip': ('#7a4038', .7, 0), 'tongue': ('#ee8d80', .7, 0),
    'cloth': ('#3f8c85', .86, 0), 'cloth_shade': ('#2f6e69', .88, 0), 'trim': ('#f6dfb8', .74, 0),
    'shirt': ('#fff4d7', .84, 0), 'pants': ('#3a4b64', .86, 0), 'shoe': ('#fff6de', .72, 0), 'sole': ('#e9d9bb', .8, 0),
    'frame': ('#263748', .42, 0), 'metal': ('#efbd62', .36, .25), 'acc': ('#f2efe6', .5, 0), 'acc_soft': ('#46526b', .8, 0),
}

PALETTES = {
    'skin': {'porcelain': '#ffe6c8', 'peach': '#ffdcb4', 'honey': '#f2bd8a', 'caramel': '#cf9264', 'cocoa': '#94603f'},
    'hair': {'ink': '#5d5564', 'auburn': '#c96549', 'chestnut': '#8b583f', 'honey': '#dfa55a', 'mist': '#b7b2bd', 'pine': '#4d6b70'},
    'cloth': {
        'teal': {'cloth': '#3f8c85', 'cloth_shade': '#2f6e69', 'trim': '#f6dfb8'},
        'apricot': {'cloth': '#e88f4d', 'cloth_shade': '#c56f38', 'trim': '#f8c283'},
        'iris': {'cloth': '#6173c6', 'cloth_shade': '#4a59a4', 'trim': '#f6dfb8'},
        'rose': {'cloth': '#d8737a', 'cloth_shade': '#b3555f', 'trim': '#ffe3cf'},
        'moss': {'cloth': '#86985a', 'cloth_shade': '#687843', 'trim': '#f3e3b0'},
        'cream': {'cloth': '#efdfc0', 'cloth_shade': '#d0b78e', 'trim': '#a8694a'},
    },
    'pants': {'navy': '#3a4b64', 'umber': '#6d5348', 'slate': '#5e6b78', 'plum': '#55465f'},
}

ACCESSORIES = {
    'glasses': ['glasses_square', 'glasses_round'], 'headwear': ['headphones'], 'ear': ['earrings'], 'chest': ['lanyard', 'badge_leader'],
}


def look(hair, torso, forearm, skin, hair_color, cloth, pants='navy', accessories=(), **extra):
    return dict(hair=hair, torso=torso, forearm=forearm, accessories=list(accessories),
                palette=dict(skin=skin, hair=hair_color, cloth=cloth, pants=pants), **extra)


LOOKS = {
    'studio_01': look('hair_sidepart', 'torso_cardigan', 'forearm_ribcuff', 'peach', 'ink', 'teal', accessories=['glasses_square']),
    'studio_02': look('hair_bob', 'torso_workjacket', 'forearm_buttoncuff', 'peach', 'auburn', 'apricot'),
    'studio_03': look('hair_bun', 'torso_hoodie', 'forearm_ribcuff', 'peach', 'ink', 'iris'),
    'mix_04': look('hair_quiff', 'torso_hoodie', 'forearm_ribcuff', 'caramel', 'chestnut', 'moss', 'umber', ['headphones']),
    'mix_05': look('hair_ponytail', 'torso_cardigan', 'forearm_rolled', 'honey', 'honey', 'rose', 'plum', ['glasses_round', 'earrings']),
    'mix_06': look('hair_sidepart', 'torso_workjacket', 'forearm_rolled', 'cocoa', 'pine', 'cream', 'slate', ['lanyard'], head='head_soft'),
}
