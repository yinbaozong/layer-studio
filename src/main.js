import './style.css';
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {unzipSync,strFromU8} from 'fflate';
import {probeEncoding,exportVideo,RESOLUTIONS} from './exporter.js';
import {buildBeadChunks,updateBeadDrawRange} from './beads.js';
import {buildBlobs,updateBlobs,visibleRetracts} from './blobs.js';
import {createBuildPlate} from './plate.js';
import {createSceneSet,SCENES} from './scenes.js';
import {createPipeline} from './render.js';
import {sample,unpack} from './parser.js';

const MAX_MODELS=3;
const STILL_SIZES={1080:[1920,1080],1440:[2560,1440],2160:[3840,2160],2880:[5120,2880]};
const FILAMENT_SWATCHES=[
 {label:'炭黑',hex:'#23262a'},
 {label:'象牙白',hex:'#f2f1ed'},
 {label:'拓竹绿',hex:'#00A142'},
 {label:'暖明黄',hex:'#f4b41a'},
 {label:'钴蓝',hex:'#1f6feb'},
 {label:'冰川蓝',hex:'#5bc0eb'},
 {label:'中国红',hex:'#d93829'},
 {label:'活力橙',hex:'#f06a2b'},
 {label:'冷岩灰',hex:'#8a929a'},
 {label:'沙漠卡其',hex:'#d4bda0'},
 {label:'樱花粉',hex:'#ea8ca3'},
 {label:'星夜紫',hex:'#6c4ce6'},
];
const LIGHT_PRESETS={
 blender:{az:52,el:46,key:1.08,fill:.72,rim:1.25},
 studio:{az:34,el:54,key:.95,fill:1.2,rim:.9},
 dramatic:{az:78,el:38,key:1.35,fill:.28,rim:1.65},
 grazing:{az:64,el:74,key:1.2,fill:.52,rim:1.25},
 warm:{az:46,el:42,key:1.12,fill:.8,rim:1.2},
 cool:{az:58,el:48,key:1.0,fill:.75,rim:1.4},
};

const $=id=>document.getElementById(id),stage=$('stage');
let dirty=true,sampleIndex=0,interacting=false;
const markDirty=()=>{dirty=true;};
document.addEventListener('input',markDirty);document.addEventListener('change',markDirty);

const previewPixelRatio=Math.min(window.devicePixelRatio||1,2);
const renderer=new THREE.WebGLRenderer({alpha:true,antialias:false,preserveDrawingBuffer:true,powerPreference:'high-performance'});
renderer.setPixelRatio(previewPixelRatio);renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFShadowMap;
renderer.toneMapping=THREE.AgXToneMapping;renderer.toneMappingExposure=1;
stage.prepend(renderer.domElement);

const scene=new THREE.Scene();scene.background=new THREE.Color('#dcdedf');
const camera=new THREE.PerspectiveCamera(32,1,.5,6000);camera.up.set(0,0,1);
const controls=new OrbitControls(camera,renderer.domElement);controls.enableDamping=false;controls.maxPolarAngle=Math.PI*.495;

const hemi=new THREE.HemisphereLight('#f2f5fa','#6b655e',.32);hemi.position.set(0,0,1);scene.add(hemi);
const key=new THREE.DirectionalLight('#fff6eb',2.7);key.castShadow=true;key.shadow.mapSize.set(2048,2048);scene.add(key);scene.add(key.target);
const fill=new THREE.DirectionalLight('#cfe0f7',.38);scene.add(fill);scene.add(fill.target);
const rim=new THREE.DirectionalLight('#ffffff',1.35);scene.add(rim);scene.add(rim.target);

const sceneSet=createSceneSet(renderer,scene);
const plate=createBuildPlate(renderer,markDirty);scene.add(plate.group);
const modelsRoot=new THREE.Group();scene.add(modelsRoot);
const ringsGroup=new THREE.Group();scene.add(ringsGroup);
const pipeline=createPipeline(renderer,scene,camera);

let models=[],activeModelId=null,nextModelId=1;
const selectedSlots=new Set([0]);
let combinedBounds=new THREE.Box3(new THREE.Vector3(-25,-25,0),new THREE.Vector3(25,25,30));
let combinedCenter=new THREE.Vector3(),combinedSize=new THREE.Vector3(50,50,30);
let keys=[],base=null,playing=false,last=performance.now(),exporting=false,cancelled=false,shadowR=60;
let dragMode=false,dragging=null,hoveredModelId=null,flashTimer=null,flashRing=false;

const notice=s=>{$('notice').textContent=s;$('notice').style.display='block';clearTimeout(notice.timer);notice.timer=setTimeout(()=>$('notice').style.display='none',8000);};
const activeModel=()=>models.find(m=>m.id===activeModelId)||models[0]||null;

// ── Scenes & lighting ────────────────────────────────────────────────
$('scene').replaceChildren(...Object.entries(SCENES).map(([value,s])=>{const o=document.createElement('option');o.value=value;o.textContent=s.label;return o;}));
function setBackground(color){scene.background=new THREE.Color(color);sceneSet.setBackground(color);dirty=true;}
function applyToneMapping(){
 const t=$('toneMapping').value;
 pipeline.options.look=t==='soft'?1:t==='crisp'?2:0;
 dirty=true;
}
function applyScene(name,{keepBackground=false}={}){
 const s=sceneSet.apply(name);
 if(!keepBackground)$('background').value=s.bg;
 setBackground($('background').value);applyLighting();
}
function applyLightPresetSliders(){
 const p=LIGHT_PRESETS[$('lighting').value]||LIGHT_PRESETS.blender;
 $('lightAzimuth').value=p.az;$('lightElevation').value=p.el;
 $('keyPower').value=p.key;$('fillPower').value=p.fill;$('rimPower').value=p.rim;
 syncReadouts();applyLighting();
}
function positionLights(){
 const r=shadowR;
 const targetZ=combinedBounds.min.z+combinedSize.z*.42;
 key.target.position.set(combinedCenter.x,combinedCenter.y,targetZ);
 fill.target.position.copy(key.target.position);
 rim.target.position.copy(key.target.position);
 let az=THREE.MathUtils.degToRad(+$('lightAzimuth').value);
 if($('lightFollowCam').checked){
  const dx=camera.position.x-controls.target.x,dy=camera.position.y-controls.target.y;
  az+=Math.atan2(dy,dx)+Math.PI*.5;
 }
 const el=THREE.MathUtils.degToRad(THREE.MathUtils.clamp(+$('lightElevation').value,10,86));
 const dist=r*3.1,ch=Math.cos(el),sh=Math.sin(el);
 key.position.set(combinedCenter.x-Math.sin(az)*ch*dist,combinedCenter.y-Math.cos(az)*ch*dist,targetZ+sh*dist);
 const faz=az-2.05,raz=az+2.72;
 fill.position.set(combinedCenter.x-Math.sin(faz)*r*2.2,combinedCenter.y-Math.cos(faz)*r*2.2,targetZ+r*1.05);
 rim.position.set(combinedCenter.x-Math.sin(raz)*r*2.4,combinedCenter.y-Math.cos(raz)*r*2.4,targetZ+r*1.65);
 key.target.updateMatrixWorld();fill.target.updateMatrixWorld();rim.target.updateMatrixWorld();
 applySoftness();
}
function applyLighting(){
 const s=sceneSet.current,mode=$('lighting').value;
 const kp=+$('keyPower').value,fp=+$('fillPower').value,rp=+$('rimPower').value;
 hemi.color.set(s.hemi[0]);hemi.groundColor.set(s.hemi[1]);hemi.intensity=s.hemi[2]*fp;
 key.color.set(s.key[0]);key.intensity=s.key[1]*kp;
 fill.color.set(s.fill[0]);fill.intensity=s.fill[1]*fp;
 rim.color.set(s.rim[0]);rim.intensity=s.rim[1]*rp;
 scene.environmentIntensity=s.envIntensity*(.35+.65*fp);
 if(mode==='warm'){key.color.lerp(new THREE.Color('#ffbf78'),.5);fill.color.lerp(new THREE.Color('#ffd9b0'),.35);hemi.color.lerp(new THREE.Color('#ffd7a8'),.4);}
 if(mode==='cool'){key.color.lerp(new THREE.Color('#c2d6ff'),.55);rim.color.lerp(new THREE.Color('#8fb6ff'),.55);}
 positionLights();
 dirty=true;
}
function applySoftness(){
 const v=+$('softness').value;
 key.shadow.radius=1+v*.55;
 pipeline.options.lightRadius=v*.032*key.position.distanceTo(key.target.position);
 dirty=true;
}

// ── Filament materials ───────────────────────────────────────────────
const FINISHES={
 matte:{roughness:.8,metalness:0,clearcoat:0,clearcoatRoughness:.55,sheen:.28,specularIntensity:.35},
 satin:{roughness:.48,metalness:0,clearcoat:.1,clearcoatRoughness:.45,sheen:.08,specularIntensity:.52},
 gloss:{roughness:.2,metalness:0,clearcoat:.58,clearcoatRoughness:.14,sheen:0,specularIntensity:.78},
 silk:{roughness:.28,metalness:.36,clearcoat:.25,clearcoatRoughness:.2,sheen:.6,specularIntensity:1},
 basic:{roughness:.6,metalness:0,clearcoat:.05,clearcoatRoughness:.5,sheen:.12,specularIntensity:.44},
};
function createFilamentMaterial(color){return new THREE.MeshPhysicalMaterial({color,roughness:.48,metalness:0,clearcoat:.1,clearcoatRoughness:.45,sheenRoughness:.7});}
function syncEntryBlobMaterials(entry){
 while(entry.blobMaterials.length<entry.materials.length)entry.blobMaterials.push(new THREE.MeshPhysicalMaterial({sheenRoughness:.7}));
 entry.materials.forEach((m,i)=>{
  const b=entry.blobMaterials[i];
  b.color.copy(m.color);
  // Keep seam scars matched to the actual filament finish instead of glossy pearls.
  b.roughness=Math.max(.15,m.roughness*.9);
  b.metalness=m.metalness;
  b.clearcoat=Math.min(1,m.clearcoat+.03);
  b.clearcoatRoughness=m.clearcoatRoughness;
  b.sheen=m.sheen;
  b.sheenColor.copy(m.sheenColor);
  b.specularIntensity=m.specularIntensity;
 });
}
function updateMaterials(){
 const f=FINISHES[$('finish').value]||FINISHES.satin;
 for(const entry of models){
  entry.materials.forEach(m=>{Object.assign(m,f);m.sheenColor.copy(m.color).lerp(new THREE.Color('#ffffff'),.45);});
  syncEntryBlobMaterials(entry);
 }
 dirty=true;
}

// ── Per-model geometry & seam blobs ──────────────────────────────────
const AUX=/purge|flush|wipe|prime|skirt|brim|tower|custom/i;
function releaseArray(){this.array=null;}
const markerBlobMaterial=new THREE.MeshPhysicalMaterial({color:'#f4f4f0',roughness:.45,clearcoat:.2,emissive:'#ffffff',emissiveIntensity:.08});

function rebuildEntryBlobs(entry){
 if(entry.blobs){for(const m of entry.blobs.meshes)entry.inner.remove(m);entry.blobs.geometry.dispose();entry.blobs=null;}
 entry.stats.visibleRetracts=0;
 if(!$('retract').checked)return;
 const list=visibleRetracts(entry.data.retracts||[],{support:$('support').checked});
 entry.stats.visibleRetracts=list.length;
 if(!list.length)return;
 const style=$('retractColor').value;
 if(style==='marker'||style==='red')markerBlobMaterial.color.set(style==='red'?'#ff3b30':'#f4f4f0');
 syncEntryBlobMaterials(entry);
 const mats=(style==='marker'||style==='red')?entry.materials.map(()=>markerBlobMaterial):entry.blobMaterials;
 entry.blobs=buildBlobs(list,mats,{size:+$('retractSize').value,style});
 for(const m of entry.blobs.meshes)entry.inner.add(m);
}
function rebuildAllBlobs(){
 for(const entry of models)rebuildEntryBlobs(entry);
 updateSidebarStats();
 evaluate(+$('timeline').value);
 dirty=true;
}
function rebuildEntry(entry){
 for(const m of entry.meshes){m.geometry.dispose();entry.inner.remove(m);}entry.meshes=[];
 const visible=entry.data.segments.filter(s=>($('purge').checked||(!s.auxiliary&&!AUX.test(s.feature)))&&($('support').checked||!/support/i.test(s.feature)));
 const totalBudget=visible.length*Math.max(1,models.length*.75);
 const quality=totalBudget>3000000?'draft':totalBudget>600000?'low':totalBudget>150000?'medium':'high';
 if(visible.length){
  const result=buildBeadChunks(visible,{quality,widthScale:+$('beadWidth').value,layerGap:+$('layerGap').value});
  for(const chunk of result.chunks){
   const g=chunk.geometry;g.index.onUpload(releaseArray);for(const a of Object.values(g.attributes))a.onUpload(releaseArray);
   const m=new THREE.Mesh(g,entry.materials[chunk.tool]);m.castShadow=true;m.receiveShadow=true;m.userData=chunk;
   entry.inner.add(m);entry.meshes.push(m);
  }
  entry.stats.triangles=result.stats.triangles;entry.stats.quality=quality;
 }else{entry.stats.triangles=0;entry.stats.quality=quality;}
 entry.inner.position.set(-entry.localCenter.x,-entry.localCenter.y,0);
 rebuildEntryBlobs(entry);
}
function rebuildAll(){
 dirty=true;
 if(!models.length)return;
 updateMaterials();
 for(const entry of models)rebuildEntry(entry);
 updateSidebarStats();
 evaluate(+$('timeline').value);
}
function disposeEntry(entry){
 for(const m of entry.meshes)m.geometry.dispose();
 if(entry.blobs)entry.blobs.geometry.dispose();
 entry.materials.forEach(m=>m.dispose());
 entry.blobMaterials.forEach(m=>m.dispose());
 entry.ring.geometry.dispose();entry.ring.material.dispose();
 modelsRoot.remove(entry.group);
 ringsGroup.remove(entry.ring);
}

// ── Combined bounds, plate & layout ──────────────────────────────────
function entryWorldBox(entry){
 entry.group.updateMatrixWorld(true);
 return entry.localBounds.clone().applyMatrix4(entry.inner.matrixWorld);
}
function updateRingVisuals(){
 ringsGroup.visible=!exporting&&(dragMode||!!dragging||flashRing);
 for(const entry of models){
  entry.ring.position.set(entry.pos.x,entry.pos.y,.05);
  entry.ring.visible=entry.visible&&ringsGroup.visible;
  const isHot=entry.id===(dragging?.entry.id??hoveredModelId??activeModelId);
  entry.ring.material.color.set(isHot?'#ff7a45':'#dce4ec');
  entry.ring.material.opacity=dragging?.entry===entry?.85:isHot?.62:.26;
 }
 dirty=true;
}
function fitShadowCamera(){
 const r=Math.max(combinedSize.length()*.54+8,32);shadowR=r;
 const cam=key.shadow.camera;cam.left=-r;cam.right=r;cam.top=r;cam.bottom=-r;cam.near=Math.max(1,r*.35);cam.far=r*6.5+240;cam.updateProjectionMatrix();
 key.shadow.normalBias=.022;key.shadow.bias=-.00012;
 pipeline.options.light=key;
 positionLights();
}
function updateCombinedBounds({reframeCamera=false}={}){
 const visibleModels=models.filter(m=>m.visible);
 if(!visibleModels.length){
  combinedBounds.set(new THREE.Vector3(-25,-25,0),new THREE.Vector3(25,25,30));
 }else{
  combinedBounds.makeEmpty();
  for(const m of visibleModels)combinedBounds.union(entryWorldBox(m));
 }
 combinedBounds.getCenter(combinedCenter);
 combinedBounds.getSize(combinedSize);
 const baseBed=models[0]?.data.bed?.width||256;
 let px=0,py=0,bedSize=baseBed;
 if(models.length===1&&Math.hypot(models[0].pos.x,models[0].pos.y)<1e-3&&models[0].data.bed){
  const b=models[0].data.bed;
  px=(b.minX+b.maxX)/2-models[0].localCenter.x;
  py=(b.minY+b.maxY)/2-models[0].localCenter.y;
 }else{
  px=combinedCenter.x;py=combinedCenter.y;
  const needed=Math.ceil(Math.max(combinedSize.x,combinedSize.y)*1.22+24);
  bedSize=Math.max(baseBed,needed);
 }
 plate.setSize(bedSize);plate.setPosition(px,py);sceneSet.setBed(bedSize,px,py);
 fitShadowCamera();
 if(reframeCamera){
  const scale=Math.max(combinedSize.x,combinedSize.y,40);
  const radius=Math.max(combinedSize.length()*.5,25),distance=radius/Math.sin(THREE.MathUtils.degToRad(camera.fov*.5))*1.08;
  controls.target.set(combinedCenter.x,combinedCenter.y,combinedBounds.min.z+combinedSize.z*.42);
  camera.position.copy(controls.target).addScaledVector(new THREE.Vector3(.52,-.78,.36).normalize(),distance);
  camera.near=Math.max(.5,scale*.008);camera.far=Math.max(5000,scale*24);camera.updateProjectionMatrix();camera.lookAt(controls.target);
  captureBase();
 }
 updateRingVisuals();
 dirty=true;
}
function autoArrangeRow({reframe=true}={}){
 const list=models.filter(m=>m.visible);
 if(!list.length)return;
 const widths=list.map(m=>{const rad=Math.abs(THREE.MathUtils.degToRad(m.rotZ)),c=Math.abs(Math.cos(rad)),s=Math.abs(Math.sin(rad));return m.localSize.x*c+m.localSize.y*s;});
 const avg=widths.reduce((a,b)=>a+b,0)/widths.length;
 const gap=Math.max(18,avg*.18);
 const totalW=widths.reduce((a,b)=>a+b,0)+gap*(list.length-1);
 let cursor=-totalW*.5;
 list.forEach((m,i)=>{
  m.pos.x=cursor+widths[i]*.5;m.pos.y=0;
  m.group.position.set(m.pos.x,m.pos.y,0);
  cursor+=widths[i]+gap;
 });
 renderModelList();
 updateCombinedBounds({reframeCamera:reframe});
 flashSelectionRing();
}

// ── Model selection, multi-select color sync & UI ────────────────────
function targetModelsForColor(){
 const checked=models.filter(m=>m.checked);
 if(checked.length)return checked;
 const cur=activeModel();
 return cur?[cur]:[];
}
function setMaterialHex(entry,matIndex,hex){
 const m=entry.materials[matIndex];if(!m)return;
 m.color.set(hex);
 m.sheenColor.copy(m.color).lerp(new THREE.Color('#ffffff'),.45);
}
function applyBatchColor(hex){
 const targets=targetModelsForColor();
 if(!targets.length)return;
 $('batchColor').value=hex.toLowerCase();
 for(const entry of targets){
  const indices=selectedSlots.size?[...selectedSlots].filter(i=>i<entry.materials.length):entry.materials.map((_,i)=>i);
  const useIndices=indices.length?indices:entry.materials.map((_,i)=>i);
  for(const i of useIndices)setMaterialHex(entry,i,hex);
  syncEntryBlobMaterials(entry);
 }
 renderPalette();
 dirty=true;
}
function updateBatchHint(){
 const targets=targetModelsForColor();
 const modelDesc=models.filter(m=>m.checked).length>1?`已勾选的 ${targets.length} 个模型`:targets[0]?`模型 #${models.indexOf(targets[0])+1}`:'当前模型';
 const slotDesc=selectedSlots.size?`已勾选的 ${selectedSlots.size} 个耗材槽`:'全部耗材槽';
 $('batchTargetHint').textContent=`批量换色作用于：${modelDesc} · ${slotDesc}`;
}
function initSwatchGrid(){
 const grid=$('swatchGrid');grid.replaceChildren();
 for(const sw of FILAMENT_SWATCHES){
  const btn=document.createElement('button');
  btn.type='button';btn.className='swatch-btn';btn.title=`${sw.label} (${sw.hex.toUpperCase()})`;
  const dot=document.createElement('span');dot.className='swatch-dot';dot.style.background=sw.hex;
  const txt=document.createElement('span');txt.className='swatch-label';txt.textContent=sw.label;
  btn.append(dot,txt);
  btn.onclick=()=>applyBatchColor(sw.hex);
  grid.append(btn);
 }
 $('batchColor').oninput=e=>applyBatchColor(e.target.value);
 $('checkAllSlots').onclick=()=>{
  const maxSlots=models.reduce((n,m)=>Math.max(n,m.materials.length),0);
  for(let i=0;i<maxSlots;i++)selectedSlots.add(i);
  renderPalette();
 };
 $('uncheckSlots').onclick=()=>{selectedSlots.clear();renderPalette();};
 $('checkAllModels').onclick=()=>{models.forEach(m=>{m.checked=true;});renderModelList();updateBatchHint();};
 $('uncheckModels').onclick=()=>{models.forEach(m=>{m.checked=false;});renderModelList();updateBatchHint();};
}

function flashSelectionRing(){
 flashRing=true;updateRingVisuals();
 clearTimeout(flashTimer);
 flashTimer=setTimeout(()=>{flashRing=false;updateRingVisuals();},1200);
}
function renderPalette(){
 const cur=activeModel();
 $('palette').replaceChildren();
 if(!cur){$('paletteTitle').textContent='当前模型耗材配色';updateBatchHint();return;}
 $('paletteTitle').textContent=`模型 #${models.indexOf(cur)+1} 耗材配色（可多选）`;
 cur.materials.forEach((m,i)=>{
  const row=document.createElement('div');
  const chk=document.createElement('input');
  chk.type='checkbox';chk.className='slot-check';chk.title='勾选此耗材槽参与批量换色';
  chk.checked=selectedSlots.has(i);
  chk.onchange=()=>{if(chk.checked)selectedSlots.add(i);else selectedSlots.delete(i);updateBatchHint();};
  const input=document.createElement('input');
  input.type='color';input.value='#'+m.color.getHexString();
  const hexTag=document.createElement('span');hexTag.className='hex-tag';hexTag.textContent=('#'+m.color.getHexString()).toUpperCase();
  input.oninput=()=>{
   const hex=input.value;
   const multiModels=models.filter(x=>x.checked);
   if(selectedSlots.has(i)&&(selectedSlots.size>1||multiModels.length>1)){
    const targets=multiModels.length?multiModels:[cur];
    for(const entry of targets){
     for(const slot of selectedSlots)if(slot<entry.materials.length)setMaterialHex(entry,slot,hex);
     syncEntryBlobMaterials(entry);
    }
    // Refresh sibling swatches in place without closing the open native color picker.
    [...$('palette').children].forEach((r,idx)=>{
     if(selectedSlots.has(idx)&&cur.materials[idx]){
      const c='#'+cur.materials[idx].color.getHexString();
      r.querySelector('input[type=color]').value=c;
      r.querySelector('.hex-tag').textContent=c.toUpperCase();
     }
    });
   }else if(multiModels.length>1&&cur.checked){
    for(const entry of multiModels){setMaterialHex(entry,i,hex);syncEntryBlobMaterials(entry);}
    hexTag.textContent=hex.toUpperCase();
   }else{
    setMaterialHex(cur,i,hex);syncEntryBlobMaterials(cur);
    hexTag.textContent=hex.toUpperCase();
   }
   dirty=true;
  };
  const label=document.createElement('span');label.textContent=`耗材 ${i+1}`;
  row.append(chk,input,label,hexTag);$('palette').append(row);
 });
 updateBatchHint();
}
function updateSidebarStats(){
 const cur=activeModel();
 if(!models.length){$('filename').textContent='未加载模型';$('stats').textContent='';$('retractStats').textContent='';return;}
 $('filename').textContent=models.length===1?models[0].name:`对比模式 · 共 ${models.length} 个模型`;
 const totalTri=models.reduce((n,m)=>n+(m.visible?m.stats.triangles:0),0);
 const totalSeg=models.reduce((n,m)=>n+m.data.segments.length,0);
 $('stats').textContent=models.length===1
  ?`${models[0].data.layers} 层 · ${(totalSeg/1000).toFixed(1)}k 段 · ${models[0].materials.length} 色`
  :`${models.length}/${MAX_MODELS} 模型 · ${(totalSeg/1000).toFixed(1)}k 段 · ${(totalTri/1e6).toFixed(2)}M 面`;
 if(cur){
  $('retractStats').textContent=$('retract').checked
   ?(cur.stats.visibleRetracts?`当前模型 ${cur.stats.visibleRetracts.toLocaleString()} 处外壁回抽痕（共 ${(cur.data.retracts||[]).length.toLocaleString()} 次回抽）`:'当前模型未检测到外壁回抽点。')
   :'已隐藏回抽接缝细节。';
 }
}
function formatDurationShort(sec){
 if(!(sec>0))return '';
 const h=Math.floor(sec/3600),m=Math.round((sec%3600)/60);
 return h?`${h}h${m?m+'m':''}`:`${Math.max(1,m)}m`;
}
function baseGrowthSpeed(){
 const active=models.filter(m=>m.visible);
 const list=active.length?active:models;
 if(!list.length)return 1;
 return Math.max(.05,Math.min(1,...list.map(m=>m.speed||1)));
}
function effectiveModelMultiplier(entry){
 return (entry.speed||1)/baseGrowthSpeed();
}
function updateSpeedReadout(){
 const cur=activeModel();
 if(!cur){$('modelSpeed').value=1;$('modelSpeedVal').textContent='1.00×';return;}
 const spd=cur.speed||1;
 $('modelSpeed').value=spd;
 const mult=effectiveModelMultiplier(cur);
 const finishPct=Math.round(100/Math.max(1,mult));
 $('modelSpeedVal').textContent=mult>1.02?`${spd.toFixed(2)}×（约 ${finishPct}% 印完）`:`${spd.toFixed(2)}×`;
}
function renderModelList(){
 const wrap=$('modelList');wrap.replaceChildren();
 models.forEach((entry,idx)=>{
  const card=document.createElement('div');
  card.className='model-card'+(entry.id===activeModelId?' active':'')+(entry.visible?'':' hidden-model');
  card.onclick=()=>{selectModel(entry.id);flashSelectionRing();};
  const chk=document.createElement('input');
  chk.type='checkbox';chk.className='model-check';chk.checked=!!entry.checked;chk.title='勾选后与其他勾选模型一起批量换色';
  chk.onclick=e=>e.stopPropagation();
  chk.onchange=()=>{entry.checked=chk.checked;updateBatchHint();};
  const badge=document.createElement('span');badge.className='model-badge';badge.textContent=`#${idx+1}`;
  const meta=document.createElement('div');meta.className='model-meta';
  const title=document.createElement('div');title.className='model-name';title.textContent=entry.name;title.title=entry.name;
  const sub=document.createElement('div');sub.className='model-sub';
  const lh=entry.data.layerHeight?`${(+entry.data.layerHeight).toFixed(2).replace(/0$/,'')}mm`:'';
  const dur=formatDurationShort(entry.data.printSeconds);
  sub.textContent=[`${entry.data.layers} 层`,lh,dur].filter(Boolean).join(' · ');
  meta.append(title,sub);
  const spd=entry.speed||1;
  const spdTag=document.createElement('span');
  spdTag.className='speed-pill'+(Math.abs(spd-1)>.02?' fast':'');
  spdTag.textContent=`${spd.toFixed(2)}×`;
  spdTag.title=`生长速度倍率 ${spd.toFixed(2)}×（选中此模型可在下方滑块单独调节）`;
  const visBtn=document.createElement('button');visBtn.className='icon-btn';visBtn.textContent=entry.visible?'👁':'🚫';visBtn.title=entry.visible?'隐藏此模型':'显示此模型';
  visBtn.onclick=e=>{e.stopPropagation();entry.visible=!entry.visible;entry.group.visible=entry.visible;renderModelList();updateSpeedReadout();updateCombinedBounds({reframeCamera:false});updateSidebarStats();evaluate(+$('timeline').value);};
  card.append(chk,badge,meta,spdTag,visBtn);
  if(models.length>1){
   const delBtn=document.createElement('button');delBtn.className='icon-btn';delBtn.textContent='✕';delBtn.title='移除此模型';
   delBtn.onclick=e=>{e.stopPropagation();removeModel(entry.id);};
   card.append(delBtn);
  }
  wrap.append(card);
 });
 const atLimit=models.length>=MAX_MODELS;
 $('addModel').disabled=atLimit;$('addModelSide').disabled=atLimit;
 $('addModelSide').textContent=atLimit?`已达上限 (${MAX_MODELS}/${MAX_MODELS})`:`＋ 导入对比模型 (${models.length}/${MAX_MODELS})`;
 updateBatchHint();
}
function selectModel(id){
 activeModelId=id;
 const cur=activeModel();
 if(cur){$('modelRot').value=cur.rotZ;$('modelRotVal').textContent=`${Math.round(cur.rotZ)}°`;}
 updateSpeedReadout();
 renderModelList();renderPalette();updateSidebarStats();updateRingVisuals();
}
function removeModel(id){
 const idx=models.findIndex(m=>m.id===id);if(idx<0||models.length<=1)return;
 disposeEntry(models[idx]);models.splice(idx,1);
 if(activeModelId===id)activeModelId=models[0].id;
 selectModel(activeModelId);
 updateCombinedBounds({reframeCamera:false});
}

// ── Interactive viewport dragging ────────────────────────────────────
const raycaster=new THREE.Raycaster(),ndc=new THREE.Vector2(),dragPlane=new THREE.Plane(new THREE.Vector3(0,0,1),0);
const invMat=new THREE.Matrix4(),localRay=new THREE.Ray(),hitVec=new THREE.Vector3(),worldHit=new THREE.Vector3();

function setDragMode(on){
 dragMode=!!on;
 $('modeDrag').classList.toggle('active',dragMode);
 $('modeOrbit').classList.toggle('active',!dragMode);
 renderer.domElement.style.cursor=dragMode?'grab':'';
 updateRingVisuals();
}
$('modeOrbit').onclick=()=>setDragMode(false);
$('modeDrag').onclick=()=>setDragMode(!dragMode);
$('arrangeRow').onclick=$('lineupBtn').onclick=()=>{autoArrangeRow({reframe:true});notice('已将所有模型横向并排对齐。');};

function updateNdc(e){
 const rect=renderer.domElement.getBoundingClientRect();
 ndc.x=((e.clientX-rect.left)/rect.width)*2-1;
 ndc.y=-((e.clientY-rect.top)/rect.height)*2+1;
}
function pickModelAtEvent(e){
 updateNdc(e);raycaster.setFromCamera(ndc,camera);
 let best=null,bestDist=Infinity;
 for(const entry of models){
  if(!entry.visible)continue;
  entry.inner.updateMatrixWorld(true);
  invMat.copy(entry.inner.matrixWorld).invert();
  localRay.copy(raycaster.ray).applyMatrix4(invMat);
  if(localRay.intersectsBox(entry.localBounds)){
   for(const m of entry.meshes){
    const bb=m.geometry.boundingBox;
    if(bb&&localRay.intersectBox(bb,hitVec)){
     worldHit.copy(hitVec).applyMatrix4(entry.inner.matrixWorld);
     const d=worldHit.distanceToSquared(camera.position);
     if(d<bestDist){bestDist=d;best=entry;}
    }
   }
  }
  // In explicit drag mode, also allow grabbing the base footprint disk on Z=0.
  if(dragMode&&!best&&raycaster.ray.intersectPlane(dragPlane,worldHit)){
   const r=Math.max(entry.localSize.x,entry.localSize.y)*.56+6;
   const d2=(worldHit.x-entry.pos.x)**2+(worldHit.y-entry.pos.y)**2;
   if(d2<=r*r){const camD=worldHit.distanceToSquared(camera.position);if(camD<bestDist){bestDist=camD;best=entry;}}
  }
 }
 return best;
}

renderer.domElement.addEventListener('pointerdown',e=>{
 if(exporting||e.button!==0||(!dragMode&&!e.shiftKey))return;
 const picked=pickModelAtEvent(e);
 if(!picked)return;
 selectModel(picked.id);
 if(!raycaster.ray.intersectPlane(dragPlane,worldHit))return;
 e.stopImmediatePropagation();
 renderer.domElement.setPointerCapture(e.pointerId);
 controls.enabled=false;interacting=true;playing=false;$('play').textContent='▶';
 dragging={pointerId:e.pointerId,entry:picked,offsetX:picked.pos.x-worldHit.x,offsetY:picked.pos.y-worldHit.y};
 renderer.domElement.style.cursor='grabbing';
 updateRingVisuals();
},{capture:true});

window.addEventListener('pointermove',e=>{
 if(exporting)return;
 if(dragging&&e.pointerId===dragging.pointerId){
  updateNdc(e);raycaster.setFromCamera(ndc,camera);
  if(raycaster.ray.intersectPlane(dragPlane,worldHit)){
   const entry=dragging.entry;
   entry.pos.x=THREE.MathUtils.clamp(worldHit.x+dragging.offsetX,-1500,1500);
   entry.pos.y=THREE.MathUtils.clamp(worldHit.y+dragging.offsetY,-1500,1500);
   entry.group.position.set(entry.pos.x,entry.pos.y,0);
   entry.ring.position.set(entry.pos.x,entry.pos.y,.05);
   const idx=models.indexOf(entry);
   const sub=$('modelList').children[idx]?.querySelector('.model-sub');
   if(sub)sub.textContent=`${entry.data.layers} 层 · X:${Math.round(entry.pos.x)} Y:${Math.round(entry.pos.y)} mm`;
   dirty=true;
  }
  return;
 }
 if(dragMode&&!interacting){
  const hit=pickModelAtEvent(e);
  const nextId=hit?.id??null;
  if(nextId!==hoveredModelId){hoveredModelId=nextId;updateRingVisuals();}
  renderer.domElement.style.cursor=hit?'grab':'';
 }
});

function finishDrag(e){
 if(!dragging||e.pointerId!==dragging.pointerId)return;
 try{renderer.domElement.releasePointerCapture(e.pointerId);}catch{}
 dragging=null;controls.enabled=true;interacting=false;
 renderer.domElement.style.cursor=dragMode?'grab':'';
 updateCombinedBounds({reframeCamera:false});
 renderModelList();
}
window.addEventListener('pointerup',finishDrag);
window.addEventListener('pointercancel',finishDrag);

$('modelRot').oninput=()=>{
 const cur=activeModel();if(!cur)return;
 cur.rotZ=+$('modelRot').value;
 cur.group.rotation.z=THREE.MathUtils.degToRad(cur.rotZ);
 $('modelRotVal').textContent=`${Math.round(cur.rotZ)}°`;
 updateCombinedBounds({reframeCamera:false});
};
function setEntrySpeed(entry,speed){
 if(!entry)return;
 entry.speed=THREE.MathUtils.clamp(+speed||1,.25,4);
 updateSpeedReadout();
 renderModelList();
 evaluate(+$('timeline').value);
}
$('modelSpeed').oninput=()=>{
 const cur=activeModel();if(!cur)return;
 setEntrySpeed(cur,+$('modelSpeed').value);
};
function autoSyncSpeeds(){
 const list=models.filter(m=>m.visible);
 if(list.length<2){notice('请先导入至少 2 个不同层高 / 不同耗时的模型，再一键自动配速（也可直接拖动滑块调节当前模型快慢）。');return;}
 const hasAllTimes=list.every(m=>m.data.printSeconds>0);
 const effort=m=>hasAllTimes?m.data.printSeconds:(m.data.modelTotal||m.data.total||m.data.layers||1);
 const maxEffort=Math.max(...list.map(effort),1);
 for(const m of list){
  const raw=maxEffort/Math.max(1e-6,effort(m));
  m.speed=Math.round(THREE.MathUtils.clamp(raw,.25,4)*20)/20;
 }
 updateSpeedReadout();renderModelList();evaluate(+$('timeline').value);
 const summary=models.map((m,i)=>`#${i+1} ${m.speed.toFixed(2)}×`).join(' · ');
 notice(`已按${hasAllTimes?'真实切片预估耗时':'总挤出路径 / 层高密度'}自动配速（${summary}）。点击底部 ▶ 播放或拖动进度条即可查看快慢差异！`);
}
$('autoSpeedBtn').onclick=autoSyncSpeeds;
$('resetSpeedBtn').onclick=()=>{
 models.forEach(m=>{m.speed=1;});
 updateSpeedReadout();renderModelList();evaluate(+$('timeline').value);
 notice('已恢复所有模型 1.00× 同步生长速度。');
};

// ── Timeline & camera ────────────────────────────────────────────────
function lowerBoundEnd(segs,limit){
 let lo=0,hi=segs.length-1,ans=segs.length-1;
 while(lo<=hi){
  const mid=(lo+hi)>>>1;
  if(segs[mid].end>=limit){ans=mid;hi=mid-1;}
  else lo=mid+1;
 }
 return Math.max(0,ans);
}
function snapshot(){return {position:camera.position.toArray(),target:controls.target.toArray(),fov:camera.fov};}
function useView(v){camera.position.fromArray(v.position);controls.target.fromArray(v.target);camera.fov=v.fov;camera.updateProjectionMatrix();camera.lookAt(controls.target);}
function captureBase(){base=snapshot();}
function timelinePhases(t){
 const duration=Math.max(4,+$('duration').value||20);
 const introSec=Math.min(.4,duration*.04);
 const outroSec=THREE.MathUtils.clamp(+$('outroHold').value||0,0,duration*.65);
 const printEndSec=Math.max(introSec+.5,duration-outroSec);
 const sec=THREE.MathUtils.clamp(t,0,1)*duration;
 const p=THREE.MathUtils.clamp((sec-introSec)/(printEndSec-introSec),0,1);
 const outroProgress=outroSec>.05&&sec>printEndSec?THREE.MathUtils.clamp((sec-printEndSec)/outroSec,0,1):0;
 return {duration,sec,printEndSec,outroSec,p,outroProgress};
}
function syncCameraModeUi(){
 const mode=$('camera').value;
 $('orbitControls').hidden=mode==='fixed'||mode==='keys';
}
function evaluate(t){
 if(!models.length)return;
 const {duration,sec,outroSec,printEndSec,p,outroProgress}=timelinePhases(t);
 const baseSpd=baseGrowthSpeed();
 const perModelPct=[];
 let maxPrintedZ=0;
 for(let idx=0;idx<models.length;idx++){
  const entry=models[idx];
  const entryP=THREE.MathUtils.clamp(p*((entry.speed||1)/baseSpd),0,1);
  perModelPct.push(Math.round(entryP*100));
  let limit=entry.data.total*entryP;
  const segs=entry.data.segments;
  if($('growth').value==='layer'&&entryP<1&&segs.length){
   const sIdx=lowerBoundEnd(segs,limit);
   const target=segs[sIdx]?.b[2]||0;let k=sIdx;
   while(k>0&&Math.abs(segs[k-1].b[2]-target)<.001)k--;
   limit=k?segs[k-1].end:0;
  }
  for(const m of entry.meshes)updateBeadDrawRange(m.userData,limit);
  if(entry.blobs)updateBlobs(entry.blobs,limit);
  if(entry.visible&&segs.length){
   const h=entryP>=1?entry.localSize.z:(segs[lowerBoundEnd(segs,limit)]?.b[2]||0);
   if(h>maxPrintedZ)maxPrintedZ=h;
  }
 }
 const mode=$('camera').value;
 if(mode==='keys'&&keys.length){
  const sorted=[...keys].sort((a,b)=>a.t-b.t);let a=sorted[0],b=sorted.at(-1);
  if(t<=a.t)b=a;else if(t>=b.t)a=b;else for(let i=1;i<sorted.length;i++)if(sorted[i].t>=t){a=sorted[i-1];b=sorted[i];break;}
  let f=b.t===a.t?0:(t-a.t)/(b.t-a.t);f=f*f*(3-2*f);
  const av=new THREE.Vector3().fromArray(a.position),bv=new THREE.Vector3().fromArray(b.position),at=new THREE.Vector3().fromArray(a.target),bt=new THREE.Vector3().fromArray(b.target);
  const as=new THREE.Spherical().setFromVector3(new THREE.Vector3(av.x-at.x,av.z-at.z,av.y-at.y)),bs=new THREE.Spherical().setFromVector3(new THREE.Vector3(bv.x-bt.x,bv.z-bt.z,bv.y-bt.y));
  let angle=bs.theta-as.theta;angle=Math.atan2(Math.sin(angle),Math.cos(angle));
  const sp=new THREE.Spherical(THREE.MathUtils.lerp(as.radius,bs.radius,f),THREE.MathUtils.lerp(as.phi,bs.phi,f),as.theta+angle*f);
  const v=new THREE.Vector3().setFromSpherical(sp);controls.target.copy(at.lerp(bt,f));
  camera.position.copy(controls.target).add(new THREE.Vector3(v.x,v.z,v.y));camera.fov=THREE.MathUtils.lerp(a.fov,b.fov,f);camera.updateProjectionMatrix();camera.lookAt(controls.target);
 }else if(base){
  useView(base);
  if(mode!=='fixed'){
   const offset=camera.position.clone().sub(controls.target);
   const printOrbitDeg=+$('orbit').value||0;
   const extraOrbitDeg=outroSec>.05?(+$('outroOrbit').value||0):0;
   const printSpin=printEndSec>0?THREE.MathUtils.clamp(sec/printEndSec,0,1):1;
   // Smooth showcase continuation: seamless velocity right at completion, gentle ease-out at video end.
   const u=outroProgress;
   const outroSpin=u*(1.15+u*(.35-.5*u));
   const totalDeg=printOrbitDeg*printSpin+extraOrbitDeg*outroSpin;
   offset.applyAxisAngle(new THREE.Vector3(0,0,1),THREE.MathUtils.degToRad(totalDeg));
   if(mode==='rise'){
    const rawH=p>=1?combinedSize.z:Math.max(p*combinedSize.z*.85,maxPrintedZ);
    const settle=u*u*(3-2*u);
    const riseTargetZ=Math.max(2,rawH*.54);
    const heroTargetZ=Math.max(2,combinedBounds.min.z+combinedSize.z*.45);
    controls.target.z=THREE.MathUtils.lerp(riseTargetZ,heroTargetZ,settle);
    offset.z+=rawH*THREE.MathUtils.lerp(.12,.04,settle);
   }
   camera.position.copy(controls.target).add(offset);camera.lookAt(controls.target);
  }
 }
 camera.updateMatrixWorld();
 if($('lightFollowCam').checked)positionLights();
 $('time').textContent=`${sec.toFixed(1)} / ${duration.toFixed(1)} s`;
 const distinctSpeeds=models.length>1&&models.some(m=>Math.abs((m.speed||1)-(models[0].speed||1))>.02);
 const inShowcase=p>=1&&outroSec>.05&&sec>printEndSec;
 $('layer').textContent=inShowcase
  ?'100% · 完印展示'
  :(distinctSpeeds?perModelPct.map((pct,i)=>`#${i+1} ${pct}%`).join(' · '):`${Math.round(p*100)}%`);
 dirty=true;
}

function setShadowMap(px){if(key.shadow.map?.width===px)return;key.shadow.map?.dispose();key.shadow.map=null;key.shadow.mapSize.set(px,px);}
let exportPixelRatio=null;
function resize(w=stage.clientWidth,h=stage.clientHeight){
 renderer.setSize(w,h,false);camera.aspect=w/Math.max(1,h);camera.updateProjectionMatrix();
 const ratio=exportPixelRatio??Math.min(previewPixelRatio*THREE.MathUtils.clamp(900/Math.max(1,w),1.25,2),2);
 pipeline.setSize(w,h,ratio);dirty=true;
}
new ResizeObserver(()=>{if(!exporting)resize();}).observe(stage);

function frame(){
 requestAnimationFrame(frame);const now=performance.now();
 if(!exporting){
  if(playing){let t=+$('timeline').value+(now-last)/1000/+$('duration').value;if(t>=1){t=1;playing=false;$('play').textContent='▶';}$('timeline').value=t;evaluate(t);}
  const target=+$('previewSamples').value;
  if(dirty){pipeline.renderSample(0);sampleIndex=1;pipeline.present();dirty=false;$('samples').textContent='';}
  else if(!interacting&&!playing&&sampleIndex<target){pipeline.renderSample(sampleIndex++);pipeline.present();$('samples').textContent=sampleIndex<target?`抗锯齿 ${sampleIndex}/${target}`:`✓ ${target}× 采样`;}
 }
 last=now;
}
controls.addEventListener('change',()=>{if($('lightFollowCam').checked)positionLights();markDirty();});
controls.addEventListener('start',()=>{interacting=true;playing=false;$('play').textContent='▶';});
controls.addEventListener('end',()=>{interacting=false;captureBase();});

// ── Parsing & multi-model loading ────────────────────────────────────
async function parseInWorker(source){
 const worker=new Worker(new URL('./worker.js',import.meta.url),{type:'module'});
 try{
  return await new Promise((resolve,reject)=>{
   worker.onmessage=({data})=>data.error?reject(Error(data.error)):resolve(unpack(data.result));
   worker.onerror=e=>reject(Error(e.message));
   if(typeof source==='string')worker.postMessage(source);
   else worker.postMessage(source,[source.buffer]);
  });
 }finally{worker.terminate();}
}
function createModelEntry(parsed,name,palette=[]){
 const localBounds=new THREE.Box3(),v=new THREE.Vector3();
 for(const s of parsed.segments){if(s.auxiliary)continue;localBounds.expandByPoint(v.fromArray(s.a));localBounds.expandByPoint(v.fromArray(s.b));}
 if(localBounds.isEmpty())for(const s of parsed.segments){localBounds.expandByPoint(v.fromArray(s.a));localBounds.expandByPoint(v.fromArray(s.b));}
 const localCenter=new THREE.Vector3(),localSize=new THREE.Vector3();
 localBounds.getCenter(localCenter);localBounds.getSize(localSize);
 const count=parsed.segments.reduce((n,s)=>Math.max(n,s.tool),0)+1;
 const defaultPalette=['#e88755','#e6d6b3','#398a90','#b7b2d9'];
 const materials=Array.from({length:count},(_,i)=>createFilamentMaterial(palette[i]||parsed.colors[i]||defaultPalette[(i+models.length)%defaultPalette.length]));
 const group=new THREE.Group(),inner=new THREE.Group();
 group.add(inner);modelsRoot.add(group);
 const rOuter=Math.max(localSize.x,localSize.y)*.56+5;
 const ringGeo=new THREE.RingGeometry(Math.max(2,rOuter-2.2),rOuter,64);
 const ringMat=new THREE.MeshBasicMaterial({color:'#ff7a45',transparent:true,opacity:.65,side:THREE.DoubleSide,depthWrite:false});
 const ring=new THREE.Mesh(ringGeo,ringMat);ring.visible=false;ringsGroup.add(ring);
 return {
  id:nextModelId++,name,data:parsed,group,inner,ring,
  meshes:[],blobs:null,materials,blobMaterials:[],
  localBounds,localCenter,localSize,
  pos:{x:0,y:0},rotZ:0,speed:1,visible:true,checked:false,
  stats:{triangles:0,quality:'high',visibleRetracts:0},
 };
}

async function extractFilePayload(file){
 if(/\.3mf$/i.test(file.name)){
  const files=unzipSync(new Uint8Array(await file.arrayBuffer()));
  const paths=Object.keys(files).filter(k=>/\.gcode$/i.test(k));
  if(!paths.length)throw Error(`“${file.name}”是未切片的 3MF，请先从 Bambu Studio 导出切片文件。`);
  let path=paths[0];
  if(paths.length>1){
   const n=Number(prompt(`${file.name}\n`+paths.map((s,i)=>`${i+1}. ${s}`).join('\n')+'\n选择盘编号','1'));
   if(!Number.isInteger(n)||n<1||n>paths.length)return null;
   path=paths[n-1];
  }
  let colors=[],metaHint={};
  const info=Object.keys(files).find(k=>/slice_info\.config$/.test(k));
  if(info){
   const xml=new DOMParser().parseFromString(strFromU8(files[info]),'text/xml');
   const id=path.match(/plate_(\d+)/)?.[1];
   const plateNode=[...xml.querySelectorAll('plate')].find(p=>[...p.querySelectorAll('metadata')].some(m=>m.getAttribute('key')==='index'&&m.getAttribute('value')===id));
   const scope=plateNode||xml;
   scope.querySelectorAll('filament').forEach(f=>{const c=f.getAttribute('color');if(c)colors[Number(f.getAttribute('id'))-1]=c;});
   const pred=scope.querySelector('metadata[key="prediction"]')?.getAttribute('value');
   if(pred&&+pred>0)metaHint.printSeconds=Math.round(+pred);
   const lh=scope.querySelector('metadata[key="layer_height"]')?.getAttribute('value');
   if(lh&&+lh>0)metaHint.layerHeight=+lh;
  }
  const config=Object.keys(files).find(k=>/project_settings\.config$/.test(k));
  if(config){try{const fallback=JSON.parse(strFromU8(files[config])).filament_colour||[];fallback.forEach((c,i)=>{if(!colors[i])colors[i]=c;});}catch{}}
  return {source:files[path],name:file.name,palette:colors,metaHint};
 }
 return {source:new Uint8Array(await file.arrayBuffer()),name:file.name,palette:[],metaHint:{}};
}

async function loadGcode(source,name,palette=[],{append=false,isSample=false,metaHint={}}={}){
 if(append&&models.length>=MAX_MODELS){notice(`最多同时导入 ${MAX_MODELS} 个模型进行对比；请先移除一个模型。`);return null;}
 playing=false;$('play').textContent='▶';notice(`正在解析“${name}”…`);
 const t0=performance.now();
 try{
  const parsed=await parseInWorker(source);
  if(!parsed.printSeconds&&metaHint.printSeconds)parsed.printSeconds=metaHint.printSeconds;
  if(!parsed.layerHeight&&metaHint.layerHeight)parsed.layerHeight=metaHint.layerHeight;
  const t1=performance.now();
  if(!append){models.forEach(disposeEntry);models=[];keys=[];renderKeys();}
  const entry=createModelEntry(parsed,name,palette);
  entry.isSample=!!isSample;
  if(append&&models.length){
   // Place the newly added model cleanly to the right of existing models.
   let maxRight=-Infinity;
   for(const m of models)maxRight=Math.max(maxRight,m.pos.x+m.localSize.x*.5);
   const gap=Math.max(20,entry.localSize.x*.2);
   entry.pos.x=maxRight+gap+entry.localSize.x*.5;entry.pos.y=0;
   entry.group.position.set(entry.pos.x,0,0);
  }
  models.push(entry);
  activeModelId=entry.id;
  $('timeline').value=1;
  rebuildAll();
  if(append&&models.length>1)setDragMode(true);
  selectModel(entry.id);
  updateCombinedBounds({reframeCamera:true});
  const t2=performance.now();
  notice(`已载入“${name}”（${parsed.layers} 层 · 解析 ${((t1-t0)/1000).toFixed(1)}s · 建模 ${((t2-t1)/1000).toFixed(1)}s）${models.length>1?'。已开启拖拽模式，可直接拖动模型对比！':'。'}`);
  return entry;
 }catch(e){console.error(e);notice(e.message);return null;}
}

const isSupportedSliceFile=file=>/\.(gcode|gco|g|3mf)$/i.test(file?.name||'');
const onlySampleLoaded=()=>models.length===1&&!!models[0].isSample;

async function handleFiles(fileList,{append=false}={}){
 const all=[...fileList];if(!all.length)return;
 const jsonFile=all.find(f=>/\.json$/i.test(f.name));
 if(jsonFile&&all.length===1){await loadSceneFromFile(jsonFile);return;}
 const list=all.filter(isSupportedSliceFile);
 if(!list.length){notice('不支持的文件格式：请拖入 Bambu Studio 导出的 .gcode / .gcode.3mf 切片文件（或 .json 场景文件）。');return;}
 // If only the built-in demo vase is on stage and user appends via quick-drop, still allow append if requested explicitly, else replace cleanly.
 const slotsLeft=append?MAX_MODELS-models.length:MAX_MODELS;
 if(slotsLeft<=0){notice(`最多同时导入 ${MAX_MODELS} 个模型；请先删除一个模型再添加。`);return;}
 const chosen=list.slice(0,slotsLeft);
 if(list.length>slotsLeft)notice(`最多支持 ${MAX_MODELS} 个模型，已取前 ${slotsLeft} 个文件导入。`);
 for(let i=0;i<chosen.length;i++){
  try{
   const payload=await extractFilePayload(chosen[i]);
   if(!payload)continue;
   await loadGcode(payload.source,payload.name,payload.palette,{append:append||i>0,metaHint:payload.metaHint});
  }catch(err){notice(err.message);}
 }
 if(models.length>1)autoArrangeRow({reframe:true});
}

$('sample').onclick=()=>loadGcode(sample(),'三色花瓶 · 示例',[],{append:false,isSample:true});
$('open').onclick=()=>$('file').click();
$('addModel').onclick=$('addModelSide').onclick=()=>{
 if(models.length>=MAX_MODELS){notice(`最多同时导入 ${MAX_MODELS} 个模型；请点击模型卡片右侧 ✕ 移除后再添加。`);return;}
 $('addFile').click();
};
$('dropQuickHint').onclick=()=>onlySampleLoaded()?$('file').click():(models.length<MAX_MODELS?$('addFile').click():$('file').click());
$('file').onchange=async e=>{await handleFiles(e.target.files,{append:false});e.target.value='';};
$('addFile').onchange=async e=>{await handleFiles(e.target.files,{append:true});e.target.value='';};

// ── Whole-window File Drag & Drop ────────────────────────────────────
const hasDraggedFiles=e=>!exporting&&e.dataTransfer?.types&&[...e.dataTransfer.types].includes('Files');
let activeDropMode='replace';
function refreshDropOverlay(target){
 const canAppend=!onlySampleLoaded()&&models.length>0&&models.length<MAX_MODELS;
 $('dropAppend').hidden=!canAppend;
 if(canAppend){
  $('dropAppendTitle').textContent=`松开追加为对比模型（${models.length}/${MAX_MODELS}）`;
  $('dropAppendSub').textContent='保留当前场景中的模型，导入后自动横向并排对比';
  $('dropReplaceTitle').textContent='松开替换全部模型';
  $('dropReplaceSub').textContent='清空当前场景中的模型，仅打开此次拖入的文件';
 }else{
  $('dropReplaceTitle').textContent=models.length>=MAX_MODELS?'松开替换当前全部模型（已满 3/3）':'松开导入切片文件';
  $('dropReplaceSub').textContent='支持 .gcode / .gcode.3mf（可一次拖入最多 3 个并排对比）· 也支持 .json 场景配置';
 }
 const overZone=target?.closest?.('[data-drop-mode]');
 const overCompareSidebar=target?.closest?.('#modelCompareSection,#addModel');
 if(overZone)activeDropMode=overZone.dataset.dropMode;
 else if(overCompareSidebar&&models.length<MAX_MODELS&&!onlySampleLoaded())activeDropMode='append';
 else activeDropMode=canAppend?'append':'replace';
 $('dropAppend').classList.toggle('active',canAppend&&activeDropMode==='append');
 $('dropReplace').classList.toggle('active',!canAppend||activeDropMode==='replace');
 $('dropQuickHint').classList.toggle('drag-hot',!!overCompareSidebar);
 $('dropOverlay').hidden=false;
}
function hideDropOverlay(){
 $('dropOverlay').hidden=true;
 $('dropAppend').classList.remove('active');
 $('dropReplace').classList.remove('active');
 $('dropQuickHint').classList.remove('drag-hot');
}
window.addEventListener('dragenter',e=>{if(!hasDraggedFiles(e))return;e.preventDefault();refreshDropOverlay(e.target);});
window.addEventListener('dragover',e=>{if(!hasDraggedFiles(e))return;e.preventDefault();e.dataTransfer.dropEffect='copy';refreshDropOverlay(e.target);});
window.addEventListener('dragleave',e=>{if(!e.relatedTarget||!document.documentElement.contains(e.relatedTarget))hideDropOverlay();});
window.addEventListener('blur',hideDropOverlay);
window.addEventListener('drop',async e=>{
 if(!e.dataTransfer?.files?.length){hideDropOverlay();return;}
 e.preventDefault();
 if(exporting){hideDropOverlay();return;}
 refreshDropOverlay(e.target);
 const append=activeDropMode==='append'&&models.length>0&&models.length<MAX_MODELS&&!onlySampleLoaded();
 const files=[...e.dataTransfer.files];
 hideDropOverlay();
 await handleFiles(files,{append});
});

// ── Controls wiring ──────────────────────────────────────────────────
$('play').onclick=()=>{playing=!playing;if(playing&&+$('timeline').value>=1)$('timeline').value=0;$('play').textContent=playing?'Ⅱ':'▶';};
$('reset').onclick=()=>{$('timeline').value=0;evaluate(0);};
$('timeline').oninput=()=>{playing=false;$('play').textContent='▶';evaluate(+$('timeline').value);};
for(const id of ['purge','support','beadWidth','layerGap'])$(id).onchange=rebuildAll;
for(const id of ['retract','retractSize','retractColor'])$(id).onchange=rebuildAllBlobs;
$('finish').onchange=updateMaterials;$('plateStyle').onchange=()=>plate.setStyle($('plateStyle').value);
$('scene').onchange=()=>applyScene($('scene').value);
$('background').oninput=()=>setBackground($('background').value);
$('bgReset').onclick=()=>{$('background').value=sceneSet.current.bg;setBackground(sceneSet.current.bg);};
$('lighting').onchange=applyLightPresetSliders;
$('toneMapping').onchange=applyToneMapping;
for(const id of ['lightAzimuth','lightElevation','keyPower','fillPower','rimPower'])$(id).oninput=applyLighting;
$('lightFollowCam').onchange=applyLighting;
$('lightReset').onclick=()=>{$('lighting').value='blender';applyLightPresetSliders();$('exposure').value=1;renderer.toneMappingExposure=1;syncReadouts();};
$('softness').oninput=applySoftness;
$('exposure').oninput=()=>{renderer.toneMappingExposure=+$('exposure').value;dirty=true;};
for(const id of ['camera','orbit','outroOrbit','outroHold','growth','duration'])$(id).addEventListener('input',()=>{syncCameraModeUi();evaluate(+$('timeline').value);});

const readouts={
 beadWidth:v=>(+v).toFixed(2),retractSize:v=>(+v).toFixed(2),
 lightAzimuth:v=>v+'°',lightElevation:v=>v+'°',
 keyPower:v=>(+v).toFixed(2),fillPower:v=>(+v).toFixed(2),rimPower:v=>(+v).toFixed(2),
 exposure:v=>(+v).toFixed(2),softness:v=>v,orbit:v=>v+'°',outroOrbit:v=>`+${v}°`,
};
function syncReadouts(){for(const [id,fmt] of Object.entries(readouts))$(id+'Val').textContent=fmt($(id).value);}
for(const id of Object.keys(readouts))$(id).addEventListener('input',syncReadouts);

function renderKeys(){$('keys').replaceChildren();keys.sort((a,b)=>a.t-b.t).forEach((k,i)=>{const row=document.createElement('div');row.className='keyrow';const jump=document.createElement('button');jump.textContent=`${(k.t*100).toFixed(0)}% · 机位 ${i+1}`;jump.onclick=()=>{$('timeline').value=k.t;useView(k);captureBase();dirty=true;};const replace=document.createElement('button');replace.textContent='覆盖';replace.onclick=()=>{Object.assign(k,snapshot());};const del=document.createElement('button');del.textContent='×';del.onclick=()=>{keys.splice(i,1);renderKeys();};row.append(jump,replace,del);$('keys').append(row);});}
$('key').onclick=()=>{const t=+$('timeline').value;const existing=keys.find(k=>Math.abs(k.t-t)<.001);if(existing)Object.assign(existing,snapshot());else keys.push({t,...snapshot()});$('camera').value='keys';syncCameraModeUi();renderKeys();notice('机位已记录。移动时间轴，调整视角后可继续添加。');};
function download(blob,name){const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}

const settings=[
 'scene','background','plateStyle','beadWidth','layerGap','finish',
 'retract','retractSize','retractColor','purge','support',
 'lighting','toneMapping','lightAzimuth','lightElevation','keyPower','fillPower','rimPower','lightFollowCam',
 'exposure','softness','previewSamples',
 'imgResolution','imgSamples','imgFormat','imgTransparent',
 'camera','orbit','outroOrbit','outroHold','aaQuality','resolution','duration','growth',
];
$('save').onclick=()=>{
 const payload={
  version:3,keys,base,
  models:models.map(m=>({name:m.name,pos:m.pos,rotZ:m.rotZ,speed:m.speed||1,visible:m.visible,colors:m.materials.map(mat=>'#'+mat.color.getHexString())})),
  settings:Object.fromEntries(settings.map(id=>[id,$(id).type==='checkbox'?$(id).checked:$(id).value])),
 };
 download(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}),'layer-studio.scene.json');
};
async function loadSceneFromFile(file){
 if(!file)return;
 try{
  const s=JSON.parse(await file.text());
  if(![1,2,3].includes(s.version)||!s.settings)throw Error('不支持的场景文件');
  for(const id of settings){
   const el=$(id),value=s.settings[id];
   if(!el||value===undefined||(el.tagName==='SELECT'&&![...el.options].some(o=>o.value===String(value))))continue;
   if(el.type==='checkbox')el.checked=!!value;else el.value=value;
  }
  keys=s.keys||[];if(s.base)base=s.base;
  if(s.models?.length){
   s.models.forEach((saved,idx)=>{
    const entry=models[idx];if(!entry)return;
    if(saved.pos){entry.pos.x=+saved.pos.x||0;entry.pos.y=+saved.pos.y||0;entry.group.position.set(entry.pos.x,entry.pos.y,0);}
    if(saved.rotZ!==undefined){entry.rotZ=+saved.rotZ||0;entry.group.rotation.z=THREE.MathUtils.degToRad(entry.rotZ);}
    if(saved.speed!==undefined)entry.speed=THREE.MathUtils.clamp(+saved.speed||1,.25,4);
    if(saved.visible!==undefined){entry.visible=!!saved.visible;entry.group.visible=entry.visible;}
    saved.colors?.forEach((c,i)=>entry.materials[i]?.color.set(c));
   });
  }else if(s.colors&&models[0]){
   s.colors.forEach((c,i)=>models[0].materials[i]?.color.set(c));
  }
  applyToneMapping();applyScene($('scene').value,{keepBackground:true});plate.setStyle($('plateStyle').value);
  renderer.toneMappingExposure=+$('exposure').value;syncCameraModeUi();syncReadouts();renderKeys();
  rebuildAll();selectModel(activeModel()?.id);updateCombinedBounds({reframeCamera:false});
  if(s.base)useView(s.base);
  prepareExport();notice('场景设置已恢复。');
 }catch(err){notice('载入场景失败：'+err.message);}
}
$('load').onclick=()=>$('sceneFile').click();
$('sceneFile').onchange=async e=>{await loadSceneFromFile(e.target.files[0]);e.target.value='';};

// ── High-precision Still Image Export ────────────────────────────────
let lastImgUrl=null;
function setUiLocked(locked){
 document.querySelectorAll('aside input,aside select,aside button,header button,footer button,footer input,#stageTools button').forEach(e=>e.disabled=locked);
 if(!locked){renderModelList();$('export').disabled=!exportEncoding;}
}
async function exportStillImage(){
 if(exporting||!models.length)return;
 const resChoice=$('imgResolution').value;
 const maxTex=Math.min(renderer.capabilities.maxTextureSize||4096,8192);
 let [width,height]=resChoice==='viewport'
  ?[Math.round(stage.clientWidth*previewPixelRatio),Math.round(stage.clientHeight*previewPixelRatio)]
  :(STILL_SIZES[resChoice]||STILL_SIZES[2160]);
 if(width>maxTex||height>maxTex){const scale=maxTex/Math.max(width,height);width=Math.round(width*scale);height=Math.round(height*scale);}
 const totalSamples=+$('imgSamples').value||64;
 const fmt=$('imgFormat').value;
 const mime=fmt==='jpeg'?'image/jpeg':fmt==='webp'?'image/webp':'image/png';
 const ext=fmt==='jpeg'?'jpg':fmt;
 const transparent=$('imgTransparent').checked&&fmt!=='jpeg';

 const savedBg=scene.background,savedFloorVis=sceneSet.group.visible,savedPlateVis=plate.group.visible;
 exporting=true;playing=false;cancelled=false;$('play').textContent='▶';controls.enabled=false;
 updateRingVisuals();
 setUiLocked(true);
 $('progress').hidden=false;$('progress').querySelector('progress').value=0;
 $('progressText').textContent=`准备高精度静帧渲染 · ${width}×${height}…`;$('progressEta').textContent='';

 try{
  if(transparent){scene.background=null;sceneSet.group.visible=false;plate.group.visible=false;pipeline.options.transparent=true;}
  pipeline.options.dither=fmt==='png'?.35:1;
  pipeline.setHighQualityAO(true);
  renderer.setPixelRatio(1);exportPixelRatio=1;
  setShadowMap(Math.min(width>=3840?8192:4096,maxTex));
  resize(width,height);
  // Warm up shadow map & matrices on the current frame state.
  const savedMode=$('camera').value,savedView=snapshot();
  $('camera').value='fixed';useView(savedView);

  const started=performance.now(),batch=4;
  for(let i=0;i<totalSamples;i+=batch){
   if(cancelled)throw Object.assign(Error('已取消'),{name:'AbortError'});
   const end=Math.min(totalSamples,i+batch);
   for(let s=i;s<end;s++)pipeline.renderSample(s);
   pipeline.present(end);
   const done=end,pct=done/totalSamples;
   $('progress').querySelector('progress').value=pct;
   $('progressText').textContent=`正在高精度渲染图片 ${done} / ${totalSamples} 次采样 · ${width}×${height}`;
   if(done<totalSamples){
    const eta=(performance.now()-started)/done*(totalSamples-done)/1000;
    $('progressEta').textContent=`预计剩余 ${eta.toFixed(1)} 秒`;
    await new Promise(r=>requestAnimationFrame(r));
   }
  }
  $('camera').value=savedMode;
  const blob=await new Promise((resolve,reject)=>renderer.domElement.toBlob(b=>b?resolve(b):reject(Error('图片编码失败')),mime,fmt==='png'?undefined:.96));
  if(lastImgUrl)URL.revokeObjectURL(lastImgUrl);
  lastImgUrl=URL.createObjectURL(blob);
  const fileName=`layer-studio-${models.length>1?models.length+'models-':''}${width}x${height}-${totalSamples}spp.${ext}`;
  $('resultImg').src=lastImgUrl;
  const link=$('imgDownload');link.href=lastImgUrl;link.download=fileName;
  link.textContent=`下载 ${ext.toUpperCase()} · ${width}×${height} · ${(blob.size/1048576).toFixed(2)} MB`;
  $('imgResult').hidden=false;
  link.click();
  notice(`已导出高清渲染图：${width} × ${height}（${totalSamples}× 累积采样${transparent?' · 透明背景':''}）。`);
 }catch(err){
  if(err.name!=='AbortError'){console.error(err);notice('导出图片失败：'+err.message);}
  else notice('已取消图片渲染。');
 }finally{
  scene.background=savedBg;sceneSet.group.visible=savedFloorVis;plate.group.visible=savedPlateVis;
  pipeline.options.transparent=false;pipeline.options.dither=1;pipeline.setHighQualityAO(false);
  setShadowMap(2048);renderer.setPixelRatio(previewPixelRatio);exportPixelRatio=null;
  exporting=false;controls.enabled=true;$('progress').hidden=true;
  setUiLocked(false);resize();updateRingVisuals();dirty=true;
 }
}
$('exportImg').onclick=$('renderStill').onclick=exportStillImage;

// ── Video Export ─────────────────────────────────────────────────────
$('cancel').onclick=()=>cancelled=true;
const AA_SAMPLES={standard:4,high:12,ultra:24,cinema:48};
let exportEncoding=null,probeId=0,lastVideoUrl=null;
async function prepareExport(){
 const id=++probeId;exportEncoding=null;$('export').disabled=true;$('exportStatus').textContent='正在检查视频编码器…';
 try{const result=await probeEncoding(+$('resolution').value);if(id!==probeId)return;exportEncoding=result;$('exportStatus').textContent=`${result.ext.toUpperCase()} · ${result.codec.toUpperCase()} · ${result.config.width}×${result.config.height} · 30 FPS · 已就绪`;$('export').disabled=false;}
 catch(error){if(id===probeId)$('exportStatus').textContent=error.message;}
}
$('resolution').onchange=prepareExport;
$('export').onclick=async()=>{
 if(exporting||!models.length||!exportEncoding)return;
 const encoding=exportEncoding,height=+$('resolution').value,width=RESOLUTIONS[height].width;
 const duration=Math.max(4,Math.min(120,+$('duration').value||20));$('duration').value=duration;
 const samples=AA_SAMPLES[$('aaQuality').value]||12;
 const old=+$('timeline').value,oldView=snapshot();let stream,handedOff=false;
 try{
  if($('destination').value==='disk'){
   if(!window.showSaveFilePicker)throw Error('此浏览器不支持直接写盘，请选择“生成后下载”。');
   const handle=await showSaveFilePicker({suggestedName:`layer-studio-${height}p.${encoding.ext}`,types:[{description:'视频',accept:{[encoding.mime]:[`.${encoding.ext}`]}}]});
   stream=await handle.createWritable();
  }
  exporting=true;playing=false;cancelled=false;$('play').textContent='▶';controls.enabled=false;
  updateRingVisuals();
  $('progress').hidden=false;$('progressText').textContent='准备逐帧渲染…';$('progressEta').textContent='';
  setUiLocked(true);
  renderer.setPixelRatio(1);exportPixelRatio=1;setShadowMap(4096);
  resize(width,height);handedOff=true;
  const started=performance.now();
  const result=await exportVideo({canvas:renderer.domElement,height,duration,encoding,stream,
   renderFrame:({progress,index})=>{evaluate(progress);pipeline.renderFrame(samples,index);},
   onProgress:({completed,total,progress})=>{
    $('progressText').textContent=`正在渲染 ${completed} / ${total} 帧 · ${width}×${height} · ${samples}× 采样`;$('progress').querySelector('progress').value=progress;
    const eta=(performance.now()-started)/completed*(total-completed)/1000;$('progressEta').textContent=`预计剩余 ${eta>=60?Math.floor(eta/60)+' 分 ':''}${Math.round(eta%60)} 秒`;
   },
   isCancelled:()=>cancelled});
  if(result.blob){
   if(lastVideoUrl)URL.revokeObjectURL(lastVideoUrl);lastVideoUrl=URL.createObjectURL(result.blob);
   const link=$('videoDownload');link.href=lastVideoUrl;link.download=`layer-studio-${height}p.${result.ext}`;link.textContent=`下载 ${result.ext.toUpperCase()} · ${(result.blob.size/1048576).toFixed(1)} MB`;
   $('resultVideo').src=lastVideoUrl;$('exportResult').hidden=false;link.click();
  }
  notice(`已完成 ${result.width} × ${result.height} / 30fps，共 ${result.frameCount} 帧。`);
 }catch(error){
  if(stream&&!handedOff)try{await stream.abort();}catch{}
  if(error.name!=='AbortError'){console.error('Video export failed',error);notice('导出失败：'+error.message);$('exportStatus').textContent='导出失败：'+error.message;}
  else notice('已取消导出。');
 }finally{
  exporting=false;controls.enabled=true;$('progress').hidden=true;
  setShadowMap(2048);renderer.setPixelRatio(previewPixelRatio);exportPixelRatio=null;
  setUiLocked(false);resize();evaluate(old);useView(oldView);updateRingVisuals();dirty=true;
 }
};

// Debug hook for automated visual verification.
window.__layerStudio={
 camera,controls,pipeline,renderer,
 get models(){return models;},
 setScene(name){$('scene').value=name;applyScene(name);},
 async loadUrl(url,{append=false}={}){
  const blob=await (await fetch(url)).blob();
  const payload=await extractFilePayload(new File([blob],decodeURIComponent(url.split('/').pop())));
  if(payload)await loadGcode(payload.source,payload.name,payload.palette,{append});
 },
 addSample(name='示例对比模型',palette=[]){return loadGcode(sample(),name,palette,{append:true});},
 moveModel(index,x,y){const m=models[index];if(!m)return;m.pos.x=x;m.pos.y=y;m.group.position.set(x,y,0);updateCombinedBounds({reframeCamera:false});renderModelList();},
 setModelSpeed(index,speed){setEntrySpeed(models[index],speed);},
 autoSyncSpeeds,
 autoArrange:()=>autoArrangeRow({reframe:true}),
 applyBatchColor,
 exportStillImage,
 setView(pos,target){camera.position.set(...pos);controls.target.set(...target);camera.lookAt(controls.target);controls.update();captureBase();dirty=true;},
};

initSwatchGrid();applyToneMapping();applyScene('studio');syncCameraModeUi();syncReadouts();prepareExport();resize();frame();loadGcode(sample(),'三色花瓶 · 示例',[],{isSample:true});
