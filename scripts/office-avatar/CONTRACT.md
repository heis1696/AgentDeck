# 办公室员工模块库：装配契约

- 资产：`src/renderer/src/components/station/office/avatar-assets/office-avatar.glb`（网格）、`office-avatar.json`（清单，下称 `doc`）
- 坐标：米，+Y 上，+Z 正面。`_L` 指 -X（画面左侧），与现有 `employee.ts` 的 `side = -1` 一致
- 纯 glTF 2.0：无贴图、无扩展、无需解码器、不联网。`scene.children` 是 44 个同级节点，节点变换全为单位矩阵，几何原点就是挂点

## 复建

```sh
blender --background --factory-startup --python-exit-code 1 --python scripts/office-avatar/build.py
blender --background --factory-startup --python-exit-code 1 --python scripts/office-avatar/render.py
node scripts/office-avatar/verify.mjs
```

`build.py` 写 GLB、清单和 `out/office-avatar/office-avatar.blend`。`render.py` 在空场景回读 GLB，检查混搭间隙，再出图；加 `-- --check` 只检查，加 `-- desk swap` 只出指定图。

| 文件 | 内容 |
|---|---|
| `parts_head.py` / `parts_body.py` | 各部件造型。头发、眼镜、五官都从同一个头骨曲面函数推出，新增发型只写一个函数 |
| `palette.py` | 槽位默认色、色板、样例搭配 |
| `rig.py` | 挂点、IK、姿态、表情 |
| `geo.py` | 网格工具、软陶融合、环境遮蔽烘焙 |

## 挂点

`doc.sockets[name] = { parent, position }`，位置相对父节点。

```
root ─ pelvis (0,.63,-.045) ─ hip_L/R (±.108,0,.01) ─ knee (0,-.255,0) ─ ankle (0,-.515,0)
     ├ spine (0,.734,-.058) ─ neck (0,.469,.026) ─ head (0,.296,0) ─ eye_L/R, brow_L/R, mouth
     │                      └ badge（另用 doc.badgeEuler）
     └ shoulder_L/R (±.257,1.085,-.04)、elbow_L/R、wrist_L/R ─ fingers_L/R, thumb_L/R
```

- 手臂三节都挂在 root 下，位置由 IK 求得，与现有 `positionArm` 相同：上臂 0.292、前臂 0.289、腕到掌心 0.055。手臂远端沿 **+Y**，掌心朝 +Z，可直接沿用原解算
- 腿远端沿 **-Y**，零旋转就是直立。坐姿：`hip.rotation` 先绕 Y 外张 ±0.12，再绕 X 转 -1.453；`knee.rotation.x = 1.453`
- 站立和行走用 `legScale = 0.7`：`knee`、`ankle` 的位置和大腿、小腿**网格**的 `scale.y` 同乘 0.7。不要缩放关节 Group，否则子级会变形。此时骨盆高约 0.624，坐、站头高基本相同。切换时把 `legScale` 与关节角一起插值
- `neck_base` 挂 `spine`，位置取 `sockets.neck.position`，不跟随点头

## 部件

`doc.modules[name] = { category, socket, slots, triangles, vertices }`

| 可选项 | 模块 |
|---|---|
| 头 | `head_round` `head_soft` |
| 发型 | `hair_sidepart` `hair_bob` `hair_bun` `hair_quiff` `hair_ponytail` |
| 服装 | `torso_cardigan` `torso_workjacket` `torso_hoodie` |
| 前臂（左右共用） | `forearm_ribcuff` `forearm_buttoncuff` `forearm_rolled` |
| 配饰 | `glasses_square` `glasses_round`（二选一）、`headphones` `earrings` `lanyard` `badge_leader` |
| 固定共用 | `neck_base` `upperarm_sleeve` `pelvis_base` `thigh_base` `shin_base` `shoe_sneaker`，以及 `hand` `fingers` `thumb` 的 `_L/_R` |

任意头、发型、服装、前臂可以自由组合。`lanyard` 挂 `spine`，`badge_leader` 挂 `badge`，其余配饰挂 `head`。

## 换色

材质名是 `slot_<槽位>`，颜色取 `doc.palettes`，默认值在 `doc.slots`。一个 `cloth` 色板同时给 `cloth`、`cloth_shade`、`trim`。

顶点色是中性的明暗倍率（遮蔽、发丝高光、腮红），与槽位色相乘。**必须保留 `vertexColors = true`**，丢掉后会变成平涂。发色因此比色值看起来暗一些。GLTFLoader 会共享材质，改色前先克隆。

## 装配

```ts
const { scene } = await new GLTFLoader().parseAsync(arrayBuffer, '')
const library = new Map(scene.children.map(node => [node.name, node]))
```

1. 按 `doc.sockets` 建一套 Group，按 `doc.looks[x]` 选部件
2. 每个关节内把部件几何克隆一份，把槽位色（线性空间）乘进 `color`，写成 Float32 后用 `mergeGeometries` 合并。所有几何的属性布局相同，可以直接合并
3. 整个人共用一个白色、`vertexColors`、粗糙度约 0.76 的 `MeshStandardMaterial`

这样一人约 25 个网格；不合并则是 37 到 42 次绘制。相同搭配可以缓存合并结果。换一个部件只需重建它所在的关节。释放时注意：未合并的几何属于共享库，不能随单个员工销毁。

## 表情

`doc.expressions[name] = { eye, eyeScaleY, browY, browRot, mouth }`

- 眼：`eye_open` `eye_closed` `eye_happy`，各有 `_L/_R`。眨眼时把 `eye_open` 的 `scale.y` 压到约 0.15，再切到 `eye_closed`
- 视线：整只眼平移，x、y 都不超过 ±0.012。没有独立虹膜
- 眉：`position.y = 挂点 y + browY`；`rotation.z` 左眉为 `+browRot`，右眉为 `-browRot`。正值是内端上扬
- 嘴：`mouth_smile` `mouth_grin` `mouth_pout` `mouth_surprise` `mouth_ponder`，与现有 `Expression` 同名，可直接切换或缩放

## 样例姿态

`doc.poses[name] = { face, legScale, joints: { [joint]: { position, quaternion } } }`，四元数顺序为 xyzw，都是相对父节点的局部值，可直接写入 Group。

| 姿态 | 用途 |
|---|---|
| `typing` | 掌心 (±0.17, 0.90, 0.55) |
| `wave` `celebrate` `sit_idle` | 坐姿挥手、庆祝、双手放膝 |
| `stand` `stand_wave` | 站立、站立挥手 |
| `walk_contact` `walk_pass` | 步态的两个关键帧，另一侧镜像 |

连续步态见 `rig.py` 的 `walk(phase)`。

新头比旧头宽，举手目标建议用 `x = ±0.575`（旧值 ±0.495 时手在画面上会叠住耳侧）：挥手 `(0.575, 1.45, 0.19)`，庆祝 `(±0.575, 1.53~1.56, 0.12~0.135)`。

垂手姿态多一个可选参数 `yaw`（右手 -1.1，左手 1.1），让掌心朝向大腿：`Euler(pitch, yaw, roll, 'XYZ')`。坐姿目标不需要它。
