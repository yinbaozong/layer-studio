import * as THREE from 'three';

const VISIBLE_FEATURE=/outer|overhang|external|perimeter|外墙|悬垂|模型/i;
const HIDDEN_FEATURE=/support|支撑/i;

/** Retractions that leave a visible seam mark on the outside of the print. */
export function visibleRetracts(retracts,{support=true}={}){
 return retracts.filter(r=>VISIBLE_FEATURE.test(r.feature)&&(support||!HIDDEN_FEATURE.test(r.feature)));
}

const fract=v=>v-Math.floor(v);
const hash3=(x,y,z,seed)=>fract(Math.sin(x*12.9898+y*78.233+z*37.719+seed*19.19)*43758.5453);

/**
 * Sculpted nozzle-wipe teardrop in unit space:
 *  +X = bead travel direction (tapers into -X so it merges into the finished bead)
 *  +Y / -Y = radial wall normal (-Y points outward for right-hand normal)
 *  +Z / -Z = flattened within a single print layer so layers never fuse into pearls.
 */
export function createSeamGeometry(detail=12){
 const g=new THREE.SphereGeometry(1,detail,Math.max(6,Math.round(detail*.75)));
 const p=g.attributes.position;
 for(let i=0;i<p.count;i++){
  let x=p.getX(i),y=p.getY(i),z=p.getZ(i);
  // Elongate the trailing tail (-X) and gently blunt the lift nose (+X).
  const tail=x<0?1.35:.82;
  const pinch=x<0?1-.28*Math.min(1,-x):1-.08*x;
  x*=tail;
  y*=pinch;
  // Flatten top/bottom slightly so each scar stays inside its own layer groove.
  z=Math.sign(z)*Math.pow(Math.abs(z),.84)*pinch;
  p.setXYZ(i,x,y,z);
 }
 g.computeVertexNormals();
 return g;
}

/**
 * Count vertical neighbors within ~1 mm XY on nearby layers so aligned Z-seams
 * get a subtle tucked weld ridge instead of stacked spheres, while isolated
 * random retractions produce tiny scattered zits like real prints / Blender renders.
 */
export function classifyRetracts(retracts){
 const cell=1.1,buckets=new Map(),flags=new Uint8Array(retracts.length);
 for(let i=0;i<retracts.length;i++){
  const r=retracts[i],gx=Math.floor(r.p[0]/cell),gy=Math.floor(r.p[1]/cell),key=gx*73856093^gy*19349663;
  let arr=buckets.get(key);if(!arr){arr=[];buckets.set(key,arr);}arr.push(i);
 }
 for(let i=0;i<retracts.length;i++){
  const r=retracts[i],gx=Math.floor(r.p[0]/cell),gy=Math.floor(r.p[1]/cell),maxDz=Math.max(.65,r.height*3.2);
  let neighbors=0;
  for(let dx=-1;dx<=1&&neighbors<2;dx++)for(let dy=-1;dy<=1&&neighbors<2;dy++){
   const arr=buckets.get((gx+dx)*73856093^(gy+dy)*19349663);if(!arr)continue;
   for(let k=0;k<arr.length;k++){
    const j=arr[k];if(j===i)continue;
    const o=retracts[j],dz=Math.abs(o.p[2]-r.p[2]);
    if(dz>.04&&dz<=maxDz&&Math.hypot(o.p[0]-r.p[0],o.p[1]-r.p[1])<=r.width*2.4){neighbors++;if(neighbors>=2)break;}
   }
  }
  flags[i]=neighbors;
 }
 return flags;
}

/**
 * One InstancedMesh per tool, instances ordered by extrusion time so the
 * animation only adjusts `count`. Slicers print contours counter-clockwise and
 * holes clockwise, so the right-hand normal of the last move points away from
 * the material in both cases.
 */
export function buildBlobs(retracts,materials,{size=1,detail=12,style='filament'}={}){
 const isMarker=style==='marker'||style==='red';
 const geometry=isMarker?new THREE.SphereGeometry(1,10,8):createSeamGeometry(detail);
 const neighbors=isMarker?null:classifyRetracts(retracts);
 const boost=style==='prominent'?1.85:1;
 const byTool=new Map();
 for(let idx=0;idx<retracts.length;idx++){
  const r=retracts[idx];
  if(!byTool.has(r.tool))byTool.set(r.tool,[]);
  byTool.get(r.tool).push({r,aligned:neighbors?neighbors[idx]:0});
 }
 const meshes=[],matrix=new THREE.Matrix4(),quat=new THREE.Quaternion(),pos=new THREE.Vector3(),scale=new THREE.Vector3(),z=new THREE.Vector3(0,0,1);
 for(const [tool,list] of byTool){
  const material=materials[tool]||materials[0];if(!material)continue;
  const mesh=new THREE.InstancedMesh(geometry,material,list.length);
  const ends=new Float64Array(list.length);
  list.forEach(({r,aligned},i)=>{
   const w=r.width,h=r.height,tx=r.dir[0],ty=r.dir[1],nx=ty,ny=-tx;
   quat.setFromAxisAngle(z,Math.atan2(ty,tx));
   if(isMarker){
    const rad=w*.42*size;
    pos.set(r.p[0]+nx*(w*.48),r.p[1]+ny*(w*.48),r.p[2]-h*.5);
    scale.set(rad,rad,rad);
   }else{
    const h1=hash3(r.p[0],r.p[1],r.p[2],1),h2=hash3(r.p[0],r.p[1],r.p[2],2),h3=hash3(r.p[0],r.p[1],r.p[2],3);
    // Aligned Z-seam: shallow continuous micro-scar tucked mostly inside the bead.
    // Scattered random retract: crisp tiny pinpoint zit with natural print variation.
    const isAligned=aligned>=1;
    const protrude=isAligned
     ?w*(.022+.03*h1*(aligned===1?1.25:.85))*size*boost
     :w*(h1<.2?.018:.042+.068*h1)*size*boost;
    const ry=Math.max(.02,w*(isAligned?.14:.17)*Math.min(size*boost,1.8));
    const rx=w*(isAligned?.36+.16*h2:.28+.18*h2)*Math.min(size*(.75+.25*boost),1.8);
    // Never exceed half a layer height so individual FDM layers stay distinct.
    const rz=h*(isAligned?.36+.08*h3:.4+.1*h3)*Math.min(size,1.35);
    const radialOffset=w*.5+protrude-ry;
    const alongShift=-rx*.22+(h2-.5)*w*.06;
    pos.set(r.p[0]+nx*radialOffset+tx*alongShift,r.p[1]+ny*radialOffset+ty*alongShift,r.p[2]-h*.5);
    scale.set(rx,ry,rz);
   }
   matrix.compose(pos,quat,scale);mesh.setMatrixAt(i,matrix);ends[i]=r.end;
  });
  mesh.instanceMatrix.needsUpdate=true;mesh.castShadow=false;mesh.receiveShadow=true;mesh.frustumCulled=false;
  mesh.userData={ends};meshes.push(mesh);
 }
 return {meshes,geometry,count:retracts.length};
}

export function updateBlobs(blobs,limit){
 for(const mesh of blobs.meshes){const ends=mesh.userData.ends;let lo=0,hi=ends.length;while(lo<hi){const mid=(lo+hi)>>>1;if(ends[mid]<=limit)lo=mid+1;else hi=mid;}mesh.count=lo;}
}
