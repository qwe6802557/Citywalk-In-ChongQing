import * as THREE from 'three';

/** 交通信号灯合批几何体集合（局部原点位于灯杆底部，悬臂朝 -X 跨过车道，灯箱正面朝 +Z 面向来车） */
export interface TrafficSignalGeometryPack {
  pole: THREE.BufferGeometry;
  housing: THREE.BufferGeometry;
  lensRed: THREE.BufferGeometry;
  lensAmber: THREE.BufferGeometry;
  lensGreen: THREE.BufferGeometry;
}

function mergeSimpleGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;

  for (const g of geometries) {
    totalVerts += g.getAttribute('position').count;
    totalIndices += g.index ? g.index.count : g.getAttribute('position').count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of geometries) {
    const nonIndexed = g.index ? g : g.toNonIndexed();
    if (!nonIndexed.getAttribute('normal')) {
      nonIndexed.computeVertexNormals();
    }
    const pos = nonIndexed.getAttribute('position');
    const norm = nonIndexed.getAttribute('normal');
    for (let i = 0; i < pos.count; i += 1) {
      const dst = (vOffset + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);
      normals[dst] = norm.getX(i);
      normals[dst + 1] = norm.getY(i);
      normals[dst + 2] = norm.getZ(i);
    }
    if (nonIndexed.index) {
      const srcIdx = nonIndexed.index;
      for (let i = 0; i < srcIdx.count; i += 1) {
        indices[iOffset + i] = srcIdx.getX(i) + vOffset;
      }
      iOffset += srcIdx.count;
    } else {
      for (let i = 0; i < pos.count; i += 1) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += pos.count;
    }
    vOffset += pos.count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.computeBoundingSphere();
  return merged;
}

/** 构建现代重庆镀锌钢 L 型悬臂交通信号灯杆、遮阳罩灯箱与三色发光灯珠几何体 */
export function buildTrafficSignalGeometries(): TrafficSignalGeometryPack {
  // 垂直八角钢柱（含 1.3m 山城坡地入土柱基防悬空）+ 法兰基座 + 3.6m 横向悬臂
  const baseFlange = new THREE.CylinderGeometry(0.24, 0.28, 0.28, 8);
  baseFlange.translate(0, 0.14, 0);

  const mast = new THREE.CylinderGeometry(0.095, 0.15, 7.25, 8);
  mast.translate(0, 2.35, 0);

  const arm = new THREE.CylinderGeometry(0.068, 0.088, 3.65, 8);
  arm.rotateZ(Math.PI / 2);
  arm.translate(-1.8, 5.58, 0);

  const brace = new THREE.BoxGeometry(0.95, 0.07, 0.07);
  brace.rotateZ(0.68);
  brace.translate(-0.42, 5.18, 0);

  const pole = mergeSimpleGeometries([baseFlange, mast, arm, brace]);

  // 悬臂横置三联信号灯箱 + 三组深色遮阳帽檐 + 竖杆副灯箱
  const mainBox = new THREE.BoxGeometry(1.36, 0.48, 0.28);
  mainBox.translate(-2.45, 5.58, 0.14);

  const backPlate = new THREE.BoxGeometry(1.52, 0.62, 0.04);
  backPlate.translate(-2.45, 5.58, 0.01);

  const sideBox = new THREE.BoxGeometry(0.28, 0.72, 0.22);
  sideBox.translate(0, 3.1, 0.16);

  const visorParts: THREE.BufferGeometry[] = [mainBox, backPlate, sideBox];
  const lensXs = [-2.85, -2.45, -2.05];
  for (const lx of lensXs) {
    const visor = new THREE.CylinderGeometry(0.165, 0.17, 0.26, 12, 1, true, -Math.PI * 0.15, Math.PI * 1.3);
    visor.rotateX(Math.PI / 2);
    visor.translate(lx, 5.6, 0.36);
    visorParts.push(visor);
  }
  const housing = mergeSimpleGeometries(visorParts);

  const makeLens = (lx: number, sideY: number): THREE.BufferGeometry => {
    const overhead = new THREE.CylinderGeometry(0.135, 0.135, 0.05, 14);
    overhead.rotateX(Math.PI / 2);
    overhead.translate(lx, 5.58, 0.295);

    const postMini = new THREE.CylinderGeometry(0.08, 0.08, 0.04, 12);
    postMini.rotateX(Math.PI / 2);
    postMini.translate(0, sideY, 0.28);

    return mergeSimpleGeometries([overhead, postMini]);
  };

  return {
    pole,
    housing,
    lensRed: makeLens(-2.85, 3.32),
    lensAmber: makeLens(-2.45, 3.1),
    lensGreen: makeLens(-2.05, 2.88),
  };
}
