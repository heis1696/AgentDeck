// 房间调色板：微缩软陶办公室全部数值色（0xRRGGBB）集中一处，暖色奶油基调 + 蓝天绿植点缀。

export const ROOM_COLORS = {
  platform: 0x926757, // 地台红棕
  pedestal: 0x7d5142, // 底座深棕
  wall: 0xf8edda, // 奶油墙
  trim: 0xfffaef, // 踢脚线/挂画轨
  frame: 0xfffbf2, // 窗框/白件
  pelmet: 0xc99168, // 窗楣木色
  glass: 0xd8f1f4, // 玻璃淡青
  skyTop: 0x8ad5e9, // 天空蓝
  skyHorizon: 0xffecc9, // 地平线暖雾
  cloud: 0xffffff,
  terrace: 0xe9dcc2, // 窗外露台地面
  plate: 0x40867e, // AgentDeck 品牌墙青绿
  plateUnderline: 0xf9b478, // 品牌下划线暖橙
  signDot: 0xffffff,
  clockBody: 0xfffbf2,
  clockFace: 0xffffff,
  ink: 0x40313b, // 深墨部件（指针/灯杆/壶柄）
  credenza: 0xc99168, // 矮柜木色
  credenzaTop: 0xd8a06f,
  credenzaDark: 0x7d5142,
  shelfWood: 0xb9835f, // 书柜木色
  kettle: 0xd86563,
  mugA: 0xf9b478,
  mugB: 0x40867e,
  steam: 0xffffff,
  fan: 0x40867e,
  fanBlade: 0xfff5df,
  pot: 0xfff5df, // 花盆奶油
  soil: 0xa97e63,
  lampShade: 0xf9b478,
  lampGlow: 0xffd9a0,
  beanbag: 0x7182e3,
  trunk: 0x926757,
  shadow: 0x000000
} as const

/** 地板拼条暖橡木色阶 */
export const FLOOR_PLANKS = [0xe5c8ac, 0xe0c2a0, 0xe3bd98, 0xdcb794, 0xe8c9ac, 0xe4c09d]

/** 书脊色（暖亮收藏感） */
export const BOOK_COLORS = [0xd16b42, 0xe09850, 0x40867e, 0x7182e3, 0xd86563, 0x279889, 0xf2d9ac, 0x926757]

/** 植冠绿（参考图三层绿） */
export const LEAF_COLORS = [0x347e6e, 0x7eb56b, 0x2f7263]

/** 窗外城市：近景实色 / 中景雾感 / 远景淡影 */
export const CITY_NEAR = [0x7fb2c4, 0x679db3, 0x93c0cc, 0x5d8ba6, 0x8fb8a8, 0xf0e3cb, 0x5f9e94]
export const CITY_FAR = [0xa9ccd8, 0x9ec3cf, 0xbad6dd, 0x88b4c4]
export const CITY_DISTANT = 0xc4dbe2

/** 挂旗串暖色循环 */
export const PENNANTS = [0xf9b478, 0xd86563, 0x40867e, 0x7182e3, 0xe09850]
