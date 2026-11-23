import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {visibleRetracts,classifyRetracts,createSeamGeometry,buildBlobs,updateBlobs} from '../src/blobs.js';

test('classifies vertically stacked Z-seams separately from scattered retractions',()=>{
 const retracts=[
  {p:[10,20,.2],dir:[1,0],tool:0,width:.42,height:.2,feature:'Outer wall',end:10},
  {p:[10.05,20.02,.4],dir:[1,0],tool:0,width:.42,height:.2,feature:'Outer wall',end:20},
  {p:[10.02,19.98,.6],dir:[1,0],tool:0,width:.42,height:.2,feature:'Outer wall',end:30},
  {p:[45,60,.8],dir:[0,1],tool:0,width:.42,height:.2,feature:'Outer wall',end:40},
 ];
 const flags=classifyRetracts(retracts);
 assert.ok(flags[0]>=1&&flags[1]>=2&&flags[2]>=1,'stacked spine seam has vertical neighbors');
 assert.equal(flags[3],0,'isolated random retract has zero vertical neighbors');
});

test('seam nibs stay shallower than half a layer and updateBlobs follows timeline',()=>{
 const geo=createSeamGeometry(12);
 assert.ok(geo.attributes.position.count>20);
 const retracts=[
  {p:[0,0,.2],dir:[1,0],tool:0,width:.42,height:.2,feature:'Outer wall',end:5},
  {p:[0,0,.4],dir:[1,0],tool:0,width:.42,height:.2,feature:'Outer wall',end:15},
  {p:[20,10,.6],dir:[0,1],tool:0,width:.42,height:.2,feature:'Inner wall',end:25},
 ];
 const vis=visibleRetracts(retracts);
 assert.equal(vis.length,2);
 const mat=[new THREE.MeshBasicMaterial()];
 const blobs=buildBlobs(vis,mat,{size:1,style:'filament'});
 assert.equal(blobs.meshes.length,1);
 const m=new THREE.Matrix4(),pos=new THREE.Vector3(),quat=new THREE.Quaternion(),scale=new THREE.Vector3();
 blobs.meshes[0].getMatrixAt(0,m);m.decompose(pos,quat,scale);
 // Height scale must stay below half a layer so adjacent layers never fuse into round pearls.
 assert.ok(scale.z<.2*.5);
 updateBlobs(blobs,10);
 assert.equal(blobs.meshes[0].count,1);
 updateBlobs(blobs,20);
 assert.equal(blobs.meshes[0].count,2);
 blobs.geometry.dispose();geo.dispose();
});
