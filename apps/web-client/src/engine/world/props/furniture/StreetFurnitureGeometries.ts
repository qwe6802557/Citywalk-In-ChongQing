import * as THREE from 'three';
import {
  deterministicHash,
  LAMP_ARM_REACH,
  LAMP_HEAD_LOCAL_Y,
} from '@/engine/world/props/furniture/StreetFurnitureLayout';

/** 将多个基础几何体合批为单次绘制非索引几何体，可选烘焙顶点色 */
function mergeSimpleGeometries(
  parts: Array<{ geom: THREE.BufferGeometry; color?: THREE.Color }>,
  withVertexColors: boolean,
): THREE.BufferGeometry {
  let totalVerts = 0;
  const expanded: Array<{ geom: THREE.BufferGeometry; color?: THREE.Color }> = [];
  for (const part of parts) {
    const nonIndexed = part.geom.index ? part.geom.toNonIndexed() : part.geom.clone();
    if (!nonIndexed.getAttribute('normal')) {
      nonIndexed.computeVertexNormals();
    }
    totalVerts += nonIndexed.getAttribute('position').count;
    expanded.push({ geom: nonIndexed, color: part.color });
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = withVertexColors ? new Float32Array(totalVerts * 3) : null;

  let offset = 0;
  for (const { geom, color } of expanded) {
    const pos = geom.getAttribute('position');
    const norm = geom.getAttribute('normal');
    const srcCol = geom.getAttribute('color');
    const count = pos.count;
    for (let i = 0; i < count; i += 1) {
      const idx = (offset + i) * 3;
      positions[idx] = pos.getX(i);
      positions[idx + 1] = pos.getY(i);
      positions[idx + 2] = pos.getZ(i);
      normals[idx] = norm.getX(i);
      normals[idx + 1] = norm.getY(i);
      normals[idx + 2] = norm.getZ(i);
      if (colors) {
        if (srcCol) {
          colors[idx] = srcCol.getX(i);
          colors[idx + 1] = srcCol.getY(i);
          colors[idx + 2] = srcCol.getZ(i);
        } else if (color) {
          colors[idx] = color.r;
          colors[idx + 1] = color.g;
          colors[idx + 2] = color.b;
        } else {
          colors[idx] = 1;
          colors[idx + 1] = 1;
          colors[idx + 2] = 1;
        }
      }
    }
    offset += count;
    geom.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colors) {
    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  return merged;
}

export function buildLampPoleGeometry(): THREE.BufferGeometry {
  const base = new THREE.CylinderGeometry(0.13, 0.18, 0.72, 6);
  base.translate(0, 0.36, 0);

  const shaft = new THREE.CylinderGeometry(0.062, 0.105, 6.25, 7);
  shaft.translate(0, 3.65, 0);

  const armLower = new THREE.CylinderGeometry(0.044, 0.056, 1.38, 6);
  armLower.rotateX(Math.PI * 0.42);
  armLower.translate(0, 6.66, 0.62);

  const armTip = new THREE.CylinderGeometry(0.04, 0.044, 0.78, 6);
  armTip.rotateX(Math.PI * 0.5);
  armTip.translate(0, 6.84, 1.48);

  const hood = new THREE.BoxGeometry(0.34, 0.1, 0.6);
  hood.translate(0, 6.82, LAMP_ARM_REACH);

  const merged = mergeSimpleGeometries(
    [{ geom: base }, { geom: shaft }, { geom: armLower }, { geom: armTip }, { geom: hood }],
    false,
  );
  base.dispose();
  shaft.dispose();
  armLower.dispose();
  armTip.dispose();
  hood.dispose();
  return merged;
}

export function buildLampBulbGeometry(): THREE.BufferGeometry {
  const lens = new THREE.BoxGeometry(0.28, 0.08, 0.48);
  lens.translate(0, LAMP_HEAD_LOCAL_Y, LAMP_ARM_REACH);
  return lens;
}

export function buildLampHaloGeometry(): THREE.BufferGeometry {
  const q1 = new THREE.PlaneGeometry(2.9, 2.9);
  q1.translate(0, LAMP_HEAD_LOCAL_Y - 0.12, LAMP_ARM_REACH);
  const q2 = new THREE.PlaneGeometry(2.9, 2.9);
  q2.rotateY(Math.PI * 0.5);
  q2.translate(0, LAMP_HEAD_LOCAL_Y - 0.12, LAMP_ARM_REACH);

  const a = q1.index ? q1.toNonIndexed() : q1;
  const b = q2.index ? q2.toNonIndexed() : q2;
  const aPos = a.getAttribute('position');
  const bPos = b.getAttribute('position');
  const aUv = a.getAttribute('uv');
  const bUv = b.getAttribute('uv');
  const total = aPos.count + bPos.count;

  const positions = new Float32Array(total * 3);
  const uvs = new Float32Array(total * 2);
  positions.set(aPos.array as Float32Array, 0);
  positions.set(bPos.array as Float32Array, aPos.count * 3);
  uvs.set(aUv.array as Float32Array, 0);
  uvs.set(bUv.array as Float32Array, aUv.count * 2);

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  q1.dispose();
  q2.dispose();
  a.dispose();
  b.dispose();
  return merged;
}

export function buildLampHaloTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 2, half, half, half);
  grad.addColorStop(0, 'rgba(255, 224, 158, 0.78)');
  grad.addColorStop(0.28, 'rgba(255, 178, 76, 0.36)');
  grad.addColorStop(0.65, 'rgba(245, 140, 42, 0.08)');
  grad.addColorStop(1, 'rgba(245, 140, 42, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function buildBridgeRailUnitGeometry(): THREE.BufferGeometry {
  const topBar = new THREE.BoxGeometry(0.11, 0.08, 1.0);
  topBar.translate(0, 0.56, 0.5);
  const midBar = new THREE.BoxGeometry(0.08, 0.06, 1.0);
  midBar.translate(0, 0.28, 0.5);
  const postA = new THREE.BoxGeometry(0.09, 0.6, 0.045);
  postA.translate(0, 0.3, 0.025);
  const postB = new THREE.BoxGeometry(0.09, 0.6, 0.045);
  postB.translate(0, 0.3, 0.5);

  const merged = mergeSimpleGeometries(
    [{ geom: topBar }, { geom: midBar }, { geom: postA }, { geom: postB }],
    false,
  );
  topBar.dispose();
  midBar.dispose();
  postA.dispose();
  postB.dispose();
  return merged;
}

export function buildCliffRailUnitGeometry(): THREE.BufferGeometry {
  const beam = new THREE.BoxGeometry(0.12, 0.28, 1.0);
  beam.translate(0, 0.62, 0.5);
  const postA = new THREE.BoxGeometry(0.1, 0.84, 0.055);
  postA.translate(0, 0.4, 0.04);
  const postB = new THREE.BoxGeometry(0.1, 0.84, 0.055);
  postB.translate(0, 0.4, 0.52);

  const merged = mergeSimpleGeometries(
    [{ geom: beam }, { geom: postA }, { geom: postB }],
    false,
  );
  beam.dispose();
  postA.dispose();
  postB.dispose();
  return merged;
}

/** 构造重庆市树黄桷树的多杈粗壮树干几何体 */
export function buildHuangjueTrunkGeometry(): THREE.BufferGeometry {
  const stem = new THREE.CylinderGeometry(0.24, 0.44, 3.2, 7);
  stem.translate(0, 1.25, 0);

  const limbSpecs: Array<[number, number, number, number]> = [
    [0, 0.48, 2.1, 0.14],
    [2.1, 0.54, 1.9, 0.13],
    [4.2, 0.5, 2.0, 0.13],
  ];
  const parts: Array<{ geom: THREE.BufferGeometry }> = [{ geom: stem }];
  for (const [azim, tilt, len, rad] of limbSpecs) {
    const limb = new THREE.CylinderGeometry(rad * 0.68, rad, len, 5);
    limb.translate(0, len * 0.5, 0);
    limb.rotateZ(tilt);
    limb.rotateY(azim);
    limb.translate(0, 2.35, 0);
    parts.push({ geom: limb });
  }

  const merged = mergeSimpleGeometries(parts, false);
  for (const p of parts) {
    p.geom.dispose();
  }
  return merged;
}

/** 构造重庆黄桷树宽阔伞状多球簇树冠几何体，烘焙由底至顶的写实环境光遮蔽顶点色 */
export function buildHuangjueCanopyGeometry(): THREE.BufferGeometry {
  const lobes: Array<[number, number, number, number, number, number]> = [
    [0.0, 5.55, 0.0, 2.45, 1.42, 2.35],
    [1.7, 4.95, 0.45, 1.9, 1.18, 1.82],
    [-1.6, 5.05, 0.65, 1.95, 1.2, 1.86],
    [0.35, 5.0, -1.7, 1.86, 1.16, 1.78],
    [-0.95, 4.78, -1.25, 1.65, 1.08, 1.62],
    [1.1, 4.72, -1.05, 1.58, 1.05, 1.58],
    [0.0, 6.28, -0.1, 1.7, 1.05, 1.65],
  ];

  const deepShade = new THREE.Color('#1f402c');
  const midFoliage = new THREE.Color('#37603c');
  const crownSun = new THREE.Color('#5a8448');
  const tmpColor = new THREE.Color();

  const parts: Array<{ geom: THREE.BufferGeometry }> = [];
  for (const [cx, cy, cz, rx, ry, rz] of lobes) {
    const g = new THREE.IcosahedronGeometry(1.0, 1);
    const pos = g.getAttribute('position');
    const colArr = new Float32Array(pos.count * 3);

    for (let i = 0; i < pos.count; i += 1) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const jitter = 0.88 + 0.24 * deterministicHash(vx * 7 + cx, vz * 7 + cz, vy * 11);
      const px = vx * rx * jitter + cx;
      const py = vy * ry * jitter + cy;
      const pz = vz * rz * jitter + cz;
      pos.setXYZ(i, px, py, pz);

      const heightNorm = THREE.MathUtils.clamp((py - 3.6) / 3.5, 0, 1);
      if (heightNorm < 0.5) {
        tmpColor.lerpColors(deepShade, midFoliage, heightNorm * 2);
      } else {
        tmpColor.lerpColors(midFoliage, crownSun, (heightNorm - 0.5) * 2);
      }
      colArr[i * 3] = tmpColor.r;
      colArr[i * 3 + 1] = tmpColor.g;
      colArr[i * 3 + 2] = tmpColor.b;
    }

    g.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    g.computeVertexNormals();
    parts.push({ geom: g });
  }

  const merged = mergeSimpleGeometries(parts, true);
  for (const p of parts) {
    p.geom.dispose();
  }
  return merged;
}
