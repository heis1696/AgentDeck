import { CylinderGeometry, Group, Mesh, MeshStandardMaterial } from 'three'
import { box, mergeParts, roundedBox, type GeoPart } from '../room-kit'
import type { Activity, FloorFactory, FloorMember, Spot } from '../company'

const oak = 0xf3cd99, ink = 0x39475a, jade = 0x418983, coral = 0xe28b62
const colors = [jade, 0x687dc2, coral, 0xaa7596, 0x6f9960]
type Actor = Spot & { activity: Activity; walkTime: number }
type Point = Pick<Spot, 'x' | 'z'>

function furniture() {
  const pieces: GeoPart[] = []
  function block(x: number, y: number, z: number, w: number, h: number, d: number, color: number, r = 0) {
    pieces.push({ geo: r ? roundedBox(w,h,d,r,2) : box(w,h,d), x,y,z,color })
  }
  function circle(x: number,y: number,z: number,r: number,h: number,color: number) {
    pieces.push({geo:new CylinderGeometry(r,r,h,20), x,y,z,color})
  }
  function finish() {
    const root = new Group()
    const mesh = new Mesh(mergeParts(pieces), new MeshStandardMaterial({ vertexColors:true, roughness:0.72 }))
    mesh.castShadow = mesh.receiveShadow = true
    root.add(mesh)
    return root
  }
  return { block, circle, finish }
}

// Every desk has an exit to its right and a clear cross aisle behind the row.
// A meeting seat has its own rear aisle so a participant never crosses the table.
export const createFloor: FloorFactory = members => {
  const size = Math.max(1, ...members.map(m => m.slot + 1))
  const cols = size <= 1 ? 1 : size <= 4 ? 2 : size <= 9 ? 3 : size <= 12 ? 4 : 6
  const rows = Math.ceil(size / cols)
  const tables = size > 12 ? 2 : 1
  const perSide = Math.ceil(size / (2 * tables))
  const width = cols * 2.9 + 4.5 * tables + 5.5
  const depth = Math.max(7.6, rows * 3.35 + 2.2, perSide * 1.38 + 4.6)
  const back = -depth/2
  const right = width/2 - 2.95
  const left = right - cols * 2.9 - 0.42
  const hall = back + 1.34
  const { block, circle, finish } = furniture()
  // Slatted panelling and framed planning boards along the long stretches of wall.
  for (const x of [-width/2+1.9, width/2-1.65]) {
    for(let n=-5;n<=5;n++) block(x+n*0.2,1.55,back+0.04,0.14,3.06,0.07,0xc08c69)
    block(x,1.88,back+0.103,1.87,1.06,0.06,ink,0.04)
    block(x,1.88,back+0.143,1.76,0.96,0.035,0xfff9eb)
    for (let n=0;n<4;n++) {
      const col=colors[n]
      block(x-0.62+n*0.39,2.18,back+0.176,0.31,0.089,0.017,col)
      for (let j=0;j<1+n%3;j++) block(x-0.62+n*0.39,2.02-j*0.2,back+0.176,0.29,0.15,0.019,n===1?0xffd387:0x9fcac8)
    }
  }
  const departments = [...new Set(members.map(m => m.department))]
  const desks = members.map(m => {
    const x = left + 1.6 + (m.slot % cols) * 2.9
    const z = (Math.floor(m.slot / cols) - (rows-1)/2) * 3.35 + 0.32
    const color = colors[departments.indexOf(m.department) % colors.length]
    block(x,0.008,z+0.23,2.58,0.012,2.17,m.leader ? 0xb5d5cb : 0xece1cf,0.18)
    block(x,0.023,z+1.26,2.25,0.016,0.075,color)
    if (m.leader) {
      block(x-1.19,0.65,z+0.25,0.085,1.29,1.97,jade)
      block(x-1.19,1.32,z+0.25,0.11,0.06,2.03,oak)
      block(x,0.735,z+0.75,2.25,0.085,1.06,0x945e46,0.1)
    }
    return {x,z,yaw:0}
  })
  const chairs: Spot[] = []
  for (let t=0;t<tables;t++) {
    const cx = left - 2.33 - 4.5*t
    const length = perSide * 1.38
    block(cx,0.012,0,3.42,0.018,length+0.6,0x8dbcb9,0.25)
    block(cx,0.78,0,1.12,0.1,length,oak,0.36)
    for (const sign of [-1,1]) {
      block(cx,0.39,sign*length*0.3,0.18,0.78,0.24,ink)
    }
    for (let j=0;j<perSide;j++) {
      const z = (j-(perSide-1)/2)*1.38
      circle(cx,0.89,z,0.085,0.12,jade)
      block(cx+0.24,0.847,z,0.22,0.024,0.34,0xfff9de)
      for (const sign of [-1,1]) {
        const x=cx+sign*0.99
        chairs.push({x,z,yaw:-sign*Math.PI/2})
        block(x,0.48,z,0.62,0.12,0.63,jade,0.1)
        block(x+sign*0.31,0.77,z,0.09,0.63,0.63,ink,0.035)
        circle(x,0.25,z,0.078,0.5,ink)
        circle(x,0.055,z,0.26,0.07,ink)
      }
    }
  }
  // Coffee counter, espresso machine, mugs, sofa and side table.
  const bar = right+1.43
  block(bar,0.47,-1.2,0.94,0.93,2.6,0x698679,0.07)
  block(bar,0.96,-1.2,1.04,0.08,2.68,oak,0.09)
  block(bar,1.32,-1.67,0.66,0.62,0.79,ink,0.1)
  block(bar-0.28,1.37,-1.67,0.2,0.21,0.62,0xc8d1cf)
  for (let i=0;i<3;i++) circle(bar-0.14,1.09,-1+i*0.29,0.1,0.18,i===1?jade:coral)
  block(bar,0.37,1.76,0.98,0.5,2.56,coral,0.18)
  block(bar+0.43,0.76,1.76,0.26,0.79,2.55,0xbf6554,0.12)
  for (const z of [0.66,2.86]) block(bar,0.71,z,1,0.37,0.32,coral,0.12)
  circle(right+0.23,0.55,2.12,0.43,0.09,oak)
  circle(right+0.23,0.29,2.12,0.09,0.55,ink)
  const breaks: Spot[] = [
    {x:right+0.3,z:-1.38,yaw:0.96},
    {x:right+0.12,z:0.14,yaw:0.45},
    {x:right+0.55,z:1.28,yaw:-2.76}
  ]
  const movers = members.map((m,i) => ({
    actor:{...desks[i],activity:'desk',walkTime:0} as Actor,
    route:[] as Point[], path:[] as Point[], goal:'', last:m.state, until:0, depart:0
  }))
  let previous = -1
  function destinations(list: readonly FloorMember[], time: number) {
    const meetings = list.filter(m=>m.activity==='meeting').sort((a,b)=>
      (a.meetingId ?? '').localeCompare(b.meetingId ?? '') || a.slot-b.slot)
    const idle = list.filter(m=>m.activity==='idle')
    return list.map((m,i) => {
      const d=desks[i], mover=movers[i]
      if (m.state==='delivered' && mover.last!=='delivered') mover.until=time+6
      mover.last=m.state
      const exit={x:d.x+0.85,z:d.z-0.21}
      const aisle={x:exit.x,z:d.z-1.38}
      if (m.activity==='meeting') {
        const seat=chairs[meetings.indexOf(m)]
        const lane=seat.x-Math.sign(seat.yaw)*0.97
        return {dest:seat,activity:'meeting' as const,path:[exit,aisle,{x:left,z:aisle.z},{x:left,z:hall},{x:lane,z:hall},{x:lane,z:seat.z}]}
      }
      const k=idle.indexOf(m)
      if (k>=0 && k<breaks.length) {
        const dest=breaks[k]
        return {dest,activity:k===0?'coffee' as const:'chat' as const,path:[exit,aisle,{x:right-0.47,z:aisle.z},{x:right-0.47,z:dest.z}]}
      }
      if (m.activity==='desk' && m.state==='delivered' && mover.until>time) {
        return {dest:{...aisle,yaw:-1.14},activity:'handoff' as const,path:[exit]}
      }
      return {dest:d,activity:m.activity==='idle'?'idle' as const:'desk' as const,path:[]}
    })
  }
  const actors=movers.map(m=>m.actor)
  return {width,depth,root:finish(),desks,step(time,list,snap) {
    const first=previous<0
    const dt=first?0:Math.max(0,time-previous)
    previous=time
    const targets=destinations(list,time)
    movers.forEach((mover,i)=>{
      const {actor}=mover
      const {dest,path,activity}=targets[i]
      const key=activity+':'+dest.x+':'+dest.z
      if (snap || first) {
        mover.route=[]
        Object.assign(actor,dest,{activity})
        mover.path=[desks[i],...path]
      } else if (key!==mover.goal) {
        mover.depart = time + (activity==='meeting' ? (members[i].slot % cols)*0.19 : 0)
        const next=[desks[i],...path]
        // Return to the last common junction, not all the way to the desk.
        let common=0
        while (common<mover.path.length && common<next.length &&
          mover.path[common].x===next[common].x && mover.path[common].z===next[common].z) common++
        const pivot=Math.max(0,common-1)
        const reverse = mover.path.slice(pivot).reverse()
        mover.route=[...reverse,...next.slice(common),dest]
        mover.path=mover.path.slice(0,pivot)
      }
      mover.goal=key
      // Leave a little distance between colleagues entering the same aisle.
      const stagger = Math.max(0, Math.min(dt,time-mover.depart))
      let remaining=stagger*1.65
      while (mover.route.length && remaining>0) {
        const target=mover.route[0]
        const dx=target.x-actor.x, dz=target.z-actor.z
        const distance=Math.hypot(dx,dz)
        if (distance>0.001) {
          const step=Math.min(remaining,distance)
          actor.x+=dx*step/distance
          actor.z+=dz*step/distance
          actor.yaw=Math.atan2(dx,dz)
          actor.walkTime+=step
          actor.activity='walk'
          remaining-=step
          if (step<distance) break
        }
        mover.path.push(mover.route.shift()!)
      }
      if (!mover.route.length) {
        Object.assign(actor,dest,{activity})
        mover.path=[desks[i],...path]
      }
    })
    return actors
  }}
}
