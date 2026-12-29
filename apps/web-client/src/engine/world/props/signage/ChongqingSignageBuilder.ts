import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import {
  buildSignageAtlasTexture,
  computeSlotUvRect,
} from '@/engine/world/props/signage/SignageCatalog';
import {
  computeChongqingSignageLayout,
  type SignPlacement,
} from '@/engine/world/props/signage/SignageLayout';
import type { LightingPreset } from '@/game/types';

interface MeshBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function appendTransformedQuad(
  buf: MeshBuffers,
  cornersLocal: Array<[number, number, number]>,
  normalLocal: [number, number, number],
  uvs: Array<[number, number]>,
  sign: SignPlacement,
): void {
  const cosY = Math.cos(sign.yaw);
  const sinY = Math.sin(sign.yaw);
  const baseIdx = buf.positions.length / 3;

  const wnx = normalLocal[0] * cosY + normalLocal[2] * sinY;
  const wny = normalLocal[1];
  const wnz = -normalLocal[0] * sinY + normalLocal[2] * cosY;

  for (let i = 0; i < 4; i += 1) {
    const [lx, ly, lz] = cornersLocal[i];
    const wx = sign.x + lx * cosY + lz * sinY;
    const wy = sign.y + ly;
    const wz = sign.z - lx * sinY + lz * cosY;
    buf.positions.push(wx, wy, wz);
    buf.normals.push(wnx, wny, wnz);
    buf.uvs.push(uvs[i][0], uvs[i][1]);
  }
  buf.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
}

function appendBoxFrame(buf: MeshBuffers, sign: SignPlacement): void {
  const hw = sign.width * 0.5 + 0.08;
  const hh = sign.height * 0.5 + 0.08;
  const hd = sign.depth * 0.5;
  const unitUvs: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];

  appendTransformedQuad(
    buf,
    [
      [-hw, hh, hd],
      [hw, hh, hd],
      [hw, hh, -hd],
      [-hw, hh, -hd],
    ],
    [0, 1, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [-hw, -hh, -hd],
      [hw, -hh, -hd],
      [hw, -hh, hd],
      [-hw, -hh, hd],
    ],
    [0, -1, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [hw, -hh, hd],
      [hw, -hh, -hd],
      [hw, hh, -hd],
      [hw, hh, hd],
    ],
    [1, 0, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [-hw, -hh, -hd],
      [-hw, -hh, hd],
      [-hw, hh, hd],
      [-hw, hh, -hd],
    ],
    [-1, 0, 0],
    unitUvs,
    sign,
  );

  if (!sign.doubleSided) {
    appendTransformedQuad(
      buf,
      [
        [hw, -hh, -hd],
        [-hw, -hh, -hd],
        [-hw, hh, -hd],
        [hw, hh, -hd],
      ],
      [0, 0, -1],
      unitUvs,
      sign,
    );
  }
}

function createGeometryFromBuffers(buf: MeshBuffers): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geom.setIndex(buf.indices);
  return geom;
}

/**
 * 重庆夜色发光中文招牌合批构建器
 * 使用 4096×2048 端正比例中文招牌图集 + 2 次 Draw Call 点亮洪崖洞、李子坝、解放碑商业大屏与山城街区
 */
export class ChongqingSignageBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private faceMaterial: THREE.MeshStandardMaterial | null = null;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    initialPreset: LightingPreset,
    sampleTerrainY?: (worldX: number, worldZ: number) => number,
  ): void {
    const placements = computeChongqingSignageLayout(pack, sampleTerrainY);
    if (placements.length === 0) {
      return;
    }

    const frameBuf: MeshBuffers = { positions: [], normals: [], uvs: [], indices: [] };
    const faceBuf: MeshBuffers = { positions: [], normals: [], uvs: [], indices: [] };

    for (const sign of placements) {
      appendBoxFrame(frameBuf, sign);

      const hw = sign.width * 0.5;
      const hh = sign.height * 0.5;
      const hd = sign.depth * 0.5 + 0.015;
      const uv = computeSlotUvRect(sign.slotIndex);

      appendTransformedQuad(
        faceBuf,
        [
          [-hw, -hh, hd],
          [hw, -hh, hd],
          [hw, hh, hd],
          [-hw, hh, hd],
        ],
        [0, 0, 1],
        [
          [uv.uMin, uv.vBot],
          [uv.uMax, uv.vBot],
          [uv.uMax, uv.vTop],
          [uv.uMin, uv.vTop],
        ],
        sign,
      );

      if (sign.doubleSided) {
        appendTransformedQuad(
          faceBuf,
          [
            [hw, -hh, -hd],
            [-hw, -hh, -hd],
            [-hw, hh, -hd],
            [hw, hh, -hd],
          ],
          [0, 0, -1],
          [
            [uv.uMin, uv.vBot],
            [uv.uMax, uv.vBot],
            [uv.uMax, uv.vTop],
            [uv.uMin, uv.vTop],
          ],
          sign,
        );
      }
    }

    const atlasTex = buildSignageAtlasTexture();

    const frameGeom = createGeometryFromBuffers(frameBuf);
    const frameMat = new THREE.MeshStandardMaterial({
      color: '#1f2937',
      roughness: 0.48,
      metalness: 0.68,
    });
    const frameMesh = new THREE.Mesh(frameGeom, frameMat);
    frameMesh.castShadow = false;
    frameMesh.receiveShadow = true;

    const faceGeom = createGeometryFromBuffers(faceBuf);
    const faceMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: atlasTex,
      emissive: '#ffffff',
      emissiveMap: atlasTex,
      emissiveIntensity: 1.24,
      roughness: 0.36,
      metalness: 0.06,
    });
    this.faceMaterial = faceMat;

    const faceMesh = new THREE.Mesh(faceGeom, faceMat);
    faceMesh.castShadow = false;
    faceMesh.receiveShadow = false;

    this.root.add(frameMesh, faceMesh);
    scene.add(this.root);
    this.disposables.push(atlasTex, frameGeom, frameMat, faceGeom, faceMat);
    this.applyLightingPreset(initialPreset);
  }

  /** 按昼夜时段调节发光中文招牌自发光强度，确保暮色清晰锐利、白字不糊团 */
  public applyLightingPreset(preset: LightingPreset): void {
    if (!this.faceMaterial) {
      return;
    }
    this.faceMaterial.emissiveIntensity = preset === 'dusk' ? 1.24 : 0.1;
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.faceMaterial = null;
  }
}
