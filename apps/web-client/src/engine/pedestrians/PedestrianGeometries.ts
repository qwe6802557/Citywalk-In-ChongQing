import * as THREE from 'three';

/** 重庆都市行人穿搭共享色盘（近距骨骼 LOD 与中远距分体实例 LOD 严格共享同一配色表，确保无缝过渡） */
export const NPC_JACKET_PALETTE: readonly string[] = [
  '#e2e8f0',
  '#334155',
  '#3b6c94',
  '#9c5a44',
  '#475c4b',
  '#c7b299',
  '#7f2f3c',
  '#1f2937',
  '#64748b',
  '#b48a64',
  '#3e5c76',
  '#d6d3d1',
];

export const NPC_PANTS_PALETTE: readonly string[] = [
  '#1e2430',
  '#2c384b',
  '#333942',
  '#4a453f',
  '#243040',
  '#181c24',
];

export const NPC_HAIR_PALETTE: readonly string[] = [
  '#18191e',
  '#26201c',
  '#1e2028',
  '#33261f',
];

/** 中远距分体关节行人合批几何体集合（共 6 批 InstancedMesh，肩/髋关节精确归心至局部原点） */
export interface ArticulatedPedestrianGeometries {
  torso: THREE.BufferGeometry;
  head: THREE.BufferGeometry;
  armLeft: THREE.BufferGeometry;
  armRight: THREE.BufferGeometry;
  legLeft: THREE.BufferGeometry;
  legRight: THREE.BufferGeometry;
}

function mergeBufferGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const g of geos) {
    totalVerts += g.getAttribute('position').count;
    totalIndices += g.index ? g.index.count : g.getAttribute('position').count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const g of geos) {
    if (!g.getAttribute('normal')) {
      g.computeVertexNormals();
    }
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    for (let i = 0; i < pos.count; i += 1) {
      const d = (vOff + i) * 3;
      positions[d] = pos.getX(i);
      positions[d + 1] = pos.getY(i);
      positions[d + 2] = pos.getZ(i);
      normals[d] = norm.getX(i);
      normals[d + 1] = norm.getY(i);
      normals[d + 2] = norm.getZ(i);
    }
    if (g.index) {
      for (let i = 0; i < g.index.count; i += 1) {
        indices[iOff + i] = g.index.getX(i) + vOff;
      }
      iOff += g.index.count;
    } else {
      for (let i = 0; i < pos.count; i += 1) {
        indices[iOff + i] = vOff + i;
      }
      iOff += pos.count;
    }
    vOff += pos.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  out.computeBoundingSphere();
  return out;
}

/** 构建圆润都市比例（基准身高 1.72m）的分体关节行人几何体，彻底摒弃僵硬方块感 */
export function buildArticulatedPedestrianGeometries(): ArticulatedPedestrianGeometries {
  // 合身外套/卫衣躯干 + 柔和肩线与衣领（中心在足底原点上方 y ∈ [0.80, 1.44]）
  const chest = new THREE.CapsuleGeometry(0.165, 0.34, 5, 10);
  chest.scale(1.18, 1.0, 0.72);
  chest.translate(0, 1.13, 0);

  const collar = new THREE.CylinderGeometry(0.085, 0.11, 0.08, 10);
  collar.translate(0, 1.43, 0);
  const torso = mergeBufferGeos([chest, collar]);

  // 圆润头部轮廓 + 顶部发冠（整体略向前倾自然仪态，y ∈ [1.47, 1.73]）
  const cranium = new THREE.SphereGeometry(0.118, 10, 8);
  cranium.scale(0.92, 1.08, 0.98);
  cranium.translate(0, 1.59, 0.01);

  const neck = new THREE.CylinderGeometry(0.052, 0.06, 0.09, 8);
  neck.translate(0, 1.47, 0);
  const head = mergeBufferGeos([cranium, neck]);

  // 左右手臂几何体（局部原点在肩关节，自然下垂 0.56m）
  const makeArm = (sideSign: 1 | -1): THREE.BufferGeometry => {
    const sleeve = new THREE.CapsuleGeometry(0.056, 0.42, 4, 8);
    sleeve.translate(sideSign * 0.015, -0.26, 0);
    return sleeve;
  };

  // 左右腿部几何体（局部原点在髋关节，自然下垂 0.84m，底部含流线鞋廓）
  const makeLeg = (): THREE.BufferGeometry => {
    const leg = new THREE.CapsuleGeometry(0.072, 0.64, 4, 8);
    leg.translate(0, -0.39, 0);

    const shoe = new THREE.BoxGeometry(0.11, 0.085, 0.22);
    shoe.translate(0, -0.78, 0.045);
    return mergeBufferGeos([leg, shoe]);
  };

  return {
    torso,
    head,
    armLeft: makeArm(1),
    armRight: makeArm(-1),
    legLeft: makeLeg(),
    legRight: makeLeg(),
  };
}
