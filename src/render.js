import * as THREE from 'three';
import {EffectComposer} from 'three/addons/postprocessing/EffectComposer.js';
import {RenderPass} from 'three/addons/postprocessing/RenderPass.js';
import {GTAOPass} from 'three/addons/postprocessing/GTAOPass.js';
import {FullScreenQuad} from 'three/addons/postprocessing/Pass.js';

function halton(i,b){let f=1,r=0;while(i>0){f/=b;r+=f*(i%b);i=Math.floor(i/b);}return r;}
const SEQUENCE=Array.from({length:256},(_,i)=>{
 const k=i+1;
 const jx=(halton(k,2)-.5)*2,jy=(halton(k,3)-.5)*2;
 const weight=Math.exp(-(jx*jx+jy*jy)/(2*.42*.42));
 const lr=Math.sqrt(halton(k,5)),la=halton(k,7)*Math.PI*2;
 return {jx,jy,weight,light:[lr*Math.cos(la),lr*Math.sin(la)]};
});

const accumulateMaterial=new THREE.RawShaderMaterial({
 uniforms:{tPrev:{value:null},tNew:{value:null},uAlpha:{value:1}},
 vertexShader:`precision highp float;attribute vec3 position;attribute vec2 uv;varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}`,
 fragmentShader:`precision highp float;uniform sampler2D tPrev;uniform sampler2D tNew;uniform float uAlpha;varying vec2 vUv;void main(){gl_FragColor=mix(texture2D(tPrev,vUv),texture2D(tNew,vUv),uAlpha);}`,
 depthTest:false,depthWrite:false,
});

// uLook: 0 = 自然柔润 (balanced blend of AgX highlight rolloff + clean white point + calm saturation),
//        1 = 清透低反差 (softer contrast & lower saturation, easy on the eyes),
//        2 = 明快鲜亮 (crisper contrast without harsh neon clipping).
const presentMaterial=new THREE.RawShaderMaterial({
 uniforms:{
  tDiffuse:{value:null},
  toneMappingExposure:{value:1},
  uLook:{value:0},
  uSeed:{value:0},
  uTransparent:{value:0},
  uDither:{value:1},
 },
 vertexShader:`precision highp float;attribute vec3 position;attribute vec2 uv;varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}`,
 fragmentShader:`precision highp float;
 uniform sampler2D tDiffuse;uniform float uLook;uniform float uSeed;uniform float uTransparent;uniform float uDither;varying vec2 vUv;
 #include <tonemapping_pars_fragment>
 #include <colorspace_pars_fragment>
 float h(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
 void main(){
  vec4 c=texture2D(tDiffuse,vUv);
  float a=uTransparent>.5?clamp(c.a,0.,1.):1.;
  if(uTransparent>.5&&a>1e-4)c.rgb/=a;
  vec3 agx=AgXToneMapping(c.rgb);
  vec3 neu=NeutralToneMapping(c.rgb);
  vec3 col;
  if(uLook<.5){
   // Natural studio: eliminates AgX's gray veil while taming Neutral's harsh contrast & neon saturation.
   col=mix(agx,neu,.52);
   col=clamp((col-.012)*1.035,0.,1.);
   float luma=dot(col,vec3(.2126,.7152,.0722));
   col=mix(vec3(luma),col,.88);
  }else if(uLook<1.5){
   // Soft low-contrast: airy shadows and calm pastel-friendly saturation.
   col=mix(agx,neu,.38);
   col=pow(clamp(col,0.,1.),vec3(.95));
   float luma=dot(col,vec3(.2126,.7152,.0722));
   col=mix(vec3(luma),col,.80);
  }else{
   // Crisp showcase: clean bright whites with controlled chroma.
   col=mix(agx,neu,.68);
   col=clamp((col-.018)*1.06,0.,1.);
   float luma=dot(col,vec3(.2126,.7152,.0722));
   col=mix(vec3(luma),col,.94);
  }
  vec4 outCol=sRGBTransferOETF(vec4(max(col,0.),1.));
  if(uTransparent<.5){
   outCol.rgb+=uDither*(h(gl_FragCoord.xy+uSeed)+h(gl_FragCoord.yx*1.37+uSeed)-1.)/255.;
   gl_FragColor=vec4(outCol.rgb,1.);
  }else{
   gl_FragColor=vec4(outCol.rgb*a,a);
  }
 }`,
 depthTest:false,depthWrite:false,
});

export function createPipeline(renderer,scene,camera){
 const rtBase={type:THREE.HalfFloatType,minFilter:THREE.LinearFilter,magFilter:THREE.LinearFilter};
 const composer=new EffectComposer(renderer,new THREE.WebGLRenderTarget(1,1,{...rtBase,depthBuffer:true}));
 composer.renderToScreen=false;
 const renderPass=new RenderPass(scene,camera);renderPass.clearAlpha=0;
 composer.addPass(renderPass);
 // Subtle built-in GTAO grounds crevices and contact shadows automatically without UI clutter.
 const ao=new GTAOPass(scene,camera,1,1);
 ao.updateGtaoMaterial({radius:3.8,distanceExponent:1.45,thickness:3.4,scale:1.1,samples:16});
 ao.blendIntensity=.48;ao.pdRings=3;composer.addPass(ao);
 const rtOptions={...rtBase,depthBuffer:false};
 const accum=[new THREE.WebGLRenderTarget(1,1,rtOptions),new THREE.WebGLRenderTarget(1,1,rtOptions)];
 const accQuad=new FullScreenQuad(accumulateMaterial),outQuad=new FullScreenQuad(presentMaterial);
 let current=0,weightSum=0,cssW=1,cssH=1;
 const lightBase=new THREE.Vector3(),lightU=new THREE.Vector3(),lightV=new THREE.Vector3();
 const options={light:null,lightRadius:0,look:0,transparent:false,dither:1};

 function setSize(w,h,pixelRatio){
  cssW=w;cssH=h;composer.setPixelRatio(pixelRatio);composer.setSize(w,h);
  const iw=Math.max(1,Math.round(w*pixelRatio)),ih=Math.max(1,Math.round(h*pixelRatio));
  for(const t of accum)t.setSize(iw,ih);
  weightSum=0;
 }
 function setHighQualityAO(high){
  ao.updateGtaoMaterial({samples:high?28:16});
  ao.pdRings=high?4:3;
 }
 /** Render one jittered sample and fold it into the running weighted mean. */
 function renderSample(index){
  const s=index===0?{jx:0,jy:0,weight:1,light:[0,0]}:SEQUENCE[(index-1)%SEQUENCE.length];
  if(index===0)weightSum=0;
  camera.setViewOffset(cssW,cssH,s.jx,s.jy,cssW,cssH);
  const light=options.light;
  if(light&&options.lightRadius>0&&index>0){
   lightBase.copy(light.position);
   const dir=lightBase.clone().sub(light.target.position).normalize();
   lightU.set(-dir.y,dir.x,0).normalize();if(lightU.lengthSq()<1e-6)lightU.set(1,0,0);lightV.crossVectors(dir,lightU).normalize();
   light.position.addScaledVector(lightU,s.light[0]*options.lightRadius).addScaledVector(lightV,s.light[1]*options.lightRadius);
  }
  composer.render();
  if(light&&options.lightRadius>0&&index>0)light.position.copy(lightBase);
  camera.clearViewOffset();camera.updateMatrixWorld();
  const alpha=s.weight/(weightSum+s.weight);weightSum+=s.weight;
  accumulateMaterial.uniforms.tPrev.value=accum[current].texture;accumulateMaterial.uniforms.tNew.value=composer.readBuffer.texture;accumulateMaterial.uniforms.uAlpha.value=alpha;
  const next=1-current;renderer.setRenderTarget(accum[next]);accQuad.render(renderer);renderer.setRenderTarget(null);current=next;
 }
 function present(seed=0){
  const u=presentMaterial.uniforms;
  u.tDiffuse.value=accum[current].texture;
  u.toneMappingExposure.value=renderer.toneMappingExposure;
  u.uLook.value=options.look;
  u.uSeed.value=seed%997;
  u.uTransparent.value=options.transparent?1:0;
  u.uDither.value=options.dither;
  renderer.setClearColor(0x000000,0);
  renderer.setRenderTarget(null);outQuad.render(renderer);
 }
 return {composer,ao,options,setSize,setHighQualityAO,renderSample,present,
  renderFrame(samples,seed){for(let i=0;i<samples;i++)renderSample(i);present(seed);}};
}
