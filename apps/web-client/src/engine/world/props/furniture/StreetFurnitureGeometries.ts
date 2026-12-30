import * as THREE from 'three';
import {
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

/** 沿斜接折线链生成连续焊接横梁网格（无分段接缝、无立柱随段长变形），支持单横梁波形栏与双横梁桥栏 */
export function buildContinuousRailBeamGeometry(
  chains: Array<{ points: Array<[number, number, number]> }>,
  bars: ReadonlyArray<{ yCenter: number; height: number; width: number }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  const pushQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    prefNx: number,
    prefNy: number,
    prefNz: number,
  ): void => {
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p3[0] - p0[0];
    const vy = p3[1] - p0[1];
    const vz = p3[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;

    const flip = nx * prefNx + ny * prefNy + nz * prefNz < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }

    const base = positions.length / 3;
    positions.push(
      p0[0], p0[1], p0[2],
      p1[0], p1[1], p1[2],
      p2[0], p2[1], p2[2],
      p3[0], p3[1], p3[2],
    );
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    if (flip) {
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  };

  for (const chain of chains) {
    const pts = chain.points;
    if (pts.length < 2) {
      continue;
    }

    // 预计算每个折线顶点的水平限幅斜接法向量，保证拐角截面顺畅衔接
    const sideNormals: Array<[number, number]> = [];
    for (let i = 0; i < pts.length; i += 1) {
      let nx: number;
      let nz: number;
      if (i === 0) {
        const dx = pts[1][0] - pts[0][0];
        const dz = pts[1][2] - pts[0][2];
        const l = Math.hypot(dx, dz) || 1;
        nx = -dz / l;
        nz = dx / l;
      } else if (i === pts.length - 1) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dz = pts[i][2] - pts[i - 1][2];
        const l = Math.hypot(dx, dz) || 1;
        nx = -dz / l;
        nz = dx / l;
      } else {
        const dx0 = pts[i][0] - pts[i - 1][0];
        const dz0 = pts[i][2] - pts[i - 1][2];
        const l0 = Math.hypot(dx0, dz0) || 1;
        const dx1 = pts[i + 1][0] - pts[i][0];
        const dz1 = pts[i + 1][2] - pts[i][2];
        const l1 = Math.hypot(dx1, dz1) || 1;
        const bx = -dz0 / l0 - dz1 / l1;
        const bz = dx0 / l0 + dx1 / l1;
        const bl = Math.hypot(bx, bz);
        if (bl < 1e-4) {
          nx = -dz1 / l1;
          nz = dx1 / l1;
        } else {
          const mx = bx / bl;
          const mz = bz / bl;
          const cosH = Math.max(0.5, mx * (-dz1 / l1) + mz * (dx1 / l1));
          const scale = Math.min(1.4, 1 / cosH);
          nx = mx * scale;
          nz = mz * scale;
        }
      }
      sideNormals.push([nx, nz]);
    }

    for (const bar of bars) {
      const hw = bar.width * 0.5;
      const hh = bar.height * 0.5;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const [nax, naz] = sideNormals[i];
        const [nbx, nbz] = sideNormals[i + 1];

        const alTop: [number, number, number] = [a[0] - nax * hw, a[1] + bar.yCenter + hh, a[2] - naz * hw];
        const arTop: [number, number, number] = [a[0] + nax * hw, a[1] + bar.yCenter + hh, a[2] + naz * hw];
        const alBot: [number, number, number] = [a[0] - nax * hw, a[1] + bar.yCenter - hh, a[2] - naz * hw];
        const arBot: [number, number, number] = [a[0] + nax * hw, a[1] + bar.yCenter - hh, a[2] + naz * hw];

        const blTop: [number, number, number] = [b[0] - nbx * hw, b[1] + bar.yCenter + hh, b[2] - nbz * hw];
        const brTop: [number, number, number] = [b[0] + nbx * hw, b[1] + bar.yCenter + hh, b[2] + nbz * hw];
        const blBot: [number, number, number] = [b[0] - nbx * hw, b[1] + bar.yCenter - hh, b[2] - nbz * hw];
        const brBot: [number, number, number] = [b[0] + nbx * hw, b[1] + bar.yCenter - hh, b[2] + nbz * hw];

        const sideNx = (nax + nbx) * 0.5;
        const sideNz = (naz + nbz) * 0.5;
        pushQuad(alTop, blTop, brTop, arTop, 0, 1, 0);
        pushQuad(arTop, brTop, brBot, arBot, sideNx, 0, sideNz);
        pushQuad(alBot, blBot, blTop, alTop, -sideNx, 0, -sideNz);
        pushQuad(arBot, brBot, blBot, alBot, 0, -1, 0);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setIndex(indices);
  geom.computeBoundingSphere();
  return geom;
}

/** 构造严格竖直、等粗等高的标准护栏钢立柱几何体（底部深埋 0.35m 稳固嵌入路缘压顶） */
export function buildVerticalRailPostGeometry(isBridge: boolean): THREE.BufferGeometry {
  const height = isBridge ? 0.68 : 1.05;
  const width = isBridge ? 0.08 : 0.095;
  const g = new THREE.BoxGeometry(width, height, width);
  g.translate(0, isBridge ? 0.28 : 0.22, 0);
  return g;
}
