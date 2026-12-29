import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';

export type PedestrianGender = 'male' | 'female';
export type PedestrianWalkStyle = 'primary' | 'relaxed';
export type PedestrianIdleStyle = 'wait' | 'phone';

/** 重庆现代都市男装外套色盘（沉稳克制的高级灰/藏青/军绿/驼色系，近远景共享） */
export const NPC_MALE_JACKET_PALETTE: readonly string[] = [
  '#28303d',
  '#23374d',
  '#3f5870',
  '#455447',
  '#9e8266',
  '#4d3e37',
  '#56616e',
  '#63353d',
  '#1f242c',
  '#b5a896',
];

/** 重庆现代都市女装风衣/外套色盘（米白/干枯玫瑰/驼色/雾霾蓝/鼠尾草绿等时尚低饱和色） */
export const NPC_FEMALE_JACKET_PALETTE: readonly string[] = [
  '#ddd6cb',
  '#a66e78',
  '#b89675',
  '#6b88a3',
  '#718275',
  '#783344',
  '#96887d',
  '#252932',
  '#848096',
  '#a86550',
];

/** 现代都市内搭针织/T恤色盘 */
export const NPC_INNER_SHIRT_PALETTE: readonly string[] = [
  '#eef0f2',
  '#ebe4d8',
  '#b8bec7',
  '#2f3540',
  '#ddd3c5',
];

/** 现代都市牛仔/西裤下装色盘 */
export const NPC_PANTS_PALETTE: readonly string[] = [
  '#222e42',
  '#232730',
  '#3a4659',
  '#4b443c',
  '#191d24',
  '#686259',
];

/** 现代都市近景自然发色盘 */
export const NPC_HAIR_PALETTE: readonly string[] = [
  '#17181c',
  '#241c18',
  '#382820',
  '#1e1f24',
];

/** 远景头模轻量肤色/光感微调色盘（与 Blender 烘焙的肤色/深发顶点色相乘，杜绝漆黑火柴人头） */
export const NPC_FAR_HEAD_TINT_PALETTE: readonly string[] = [
  '#ffffff',
  '#faf4ef',
  '#f3eae2',
  '#fcf7f2',
];

/** 雨天山城行人伞面配色表（明黄、晴蓝、雾白、绯红、墨绿五色点亮雨夜街景） */
export const RAIN_UMBRELLA_PALETTE: readonly string[] = [
  '#f5b72b',
  '#3898d8',
  '#e5ebf2',
  '#c93d4b',
  '#2f6f5e',
];

/** 同源低模远景四肢在 Three.js Y-Up 1.72m 基准身高下的精确肩/髋旋转枢纽 */
export const FAR_ARM_PIVOT = { x: 0.152, y: 1.381, z: -0.035 } as const;
export const FAR_LEG_PIVOT = { x: 0.087, y: 0.943, z: 0.006 } as const;

export function getJacketPalette(gender: PedestrianGender): readonly string[] {
  return gender === 'female' ? NPC_FEMALE_JACKET_PALETTE : NPC_MALE_JACKET_PALETTE;
}

/** 中远距分体关节行人合批几何体集合（同源于 Blender 真实现代人体切分，共 6 批 InstancedMesh） */
export interface ArticulatedPedestrianGeometries {
  torso: THREE.BufferGeometry;
  head: THREE.BufferGeometry;
  armLeft: THREE.BufferGeometry;
  armRight: THREE.BufferGeometry;
  legLeft: THREE.BufferGeometry;
  legRight: THREE.BufferGeometry;
}

/** 将经 Meshopt 量化的 Int16 网格安全解包为精确米制 Float32 BufferGeometry（烘焙节点缩放与位移并保留顶点色） */
function bakeQuantizedMeshGeometry(mesh: THREE.Mesh): THREE.BufferGeometry {
  const src = mesh.geometry;
  const posAttr = src.getAttribute('position');
  const normAttr = src.getAttribute('normal');
  const colAttr = src.getAttribute('color');
  const count = posAttr.count;

  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const normalMat = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);

  for (let i = 0; i < count; i += 1) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    const o = i * 3;
    positions[o] = v.x;
    positions[o + 1] = v.y;
    positions[o + 2] = v.z;

    if (normAttr) {
      n.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
      normals[o] = n.x;
      normals[o + 1] = n.y;
      normals[o + 2] = n.z;
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (normAttr) {
    out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  } else {
    out.computeVertexNormals();
  }

  if (colAttr) {
    const itemSize = colAttr.itemSize;
    const colors = new Float32Array(count * itemSize);
    for (let i = 0; i < count; i += 1) {
      const o = i * itemSize;
      colors[o] = colAttr.getX(i);
      colors[o + 1] = colAttr.getY(i);
      colors[o + 2] = colAttr.getZ(i);
      if (itemSize === 4) {
        colors[o + 3] = colAttr.getW(i);
      }
    }
    out.setAttribute('color', new THREE.BufferAttribute(colors, itemSize));
  }

  const uvAttr = src.getAttribute('uv');
  if (uvAttr) {
    const uvs = new Float32Array(count * 2);
    for (let i = 0; i < count; i += 1) {
      uvs[i * 2] = uvAttr.getX(i);
      uvs[i * 2 + 1] = uvAttr.getY(i);
    }
    out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  if (src.index) {
    out.setIndex(src.index.clone());
  }
  out.computeBoundingSphere();
  return out;
}

/** 从 Blender 导出的同源远景低模 GLB 提取 6 组带顶点色的真实人体分体几何体 */
export async function loadFarHumanPedestrianGeometries(
  assetLoader: AssetLoader,
): Promise<ArticulatedPedestrianGeometries> {
  const gltf = await assetLoader.loadModelGlb('/models/npc_far_parts.glb');
  gltf.scene.updateMatrixWorld(true);
  const byName = new Map<string, THREE.BufferGeometry>();

  gltf.scene.traverse((node) => {
    if (node instanceof THREE.Mesh && node.geometry instanceof THREE.BufferGeometry) {
      const baseName = node.name.split('.')[0];
      if (!byName.has(baseName)) {
        byName.set(baseName, bakeQuantizedMeshGeometry(node));
      }
    }
  });

  const requireGeo = (name: string): THREE.BufferGeometry => {
    const g = byName.get(name);
    if (!g) {
      throw new Error(`远景人体低模资产 npc_far_parts.glb 缺少必需部件: ${name}`);
    }
    return g;
  };

  return {
    torso: requireGeo('Far_Torso'),
    head: requireGeo('Far_Head'),
    armLeft: requireGeo('Far_ArmL'),
    armRight: requireGeo('Far_ArmR'),
    legLeft: requireGeo('Far_LegL'),
    legRight: requireGeo('Far_LegR'),
  };
}

/** 加载 Blender 5.3 雕刻的重庆雨伞模型并反量化展开为 InstancedMesh 就绪几何体 */
export async function loadRainUmbrellaGeometry(
  assetLoader: AssetLoader,
): Promise<THREE.BufferGeometry> {
  const gltf = await assetLoader.loadModelGlb('/models/rain_umbrella.glb');
  gltf.scene.updateMatrixWorld(true);
  let found: THREE.BufferGeometry | null = null;
  gltf.scene.traverse((node) => {
    if (!found && node instanceof THREE.Mesh && node.geometry instanceof THREE.BufferGeometry) {
      found = bakeQuantizedMeshGeometry(node);
    }
  });
  if (!found) {
    throw new Error('雨伞资产 rain_umbrella.glb 缺少有效网格节点');
  }
  return found;
}
