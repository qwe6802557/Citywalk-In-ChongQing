import * as THREE from 'three';

/**
 * 为缺乏 UV 的 Blender 批量建筑、地标、道路、地形与江面网格生成世界空间米制 UV（TEXCOORD_0）
 * 通过 fromBufferAttribute 触发 Meshopt 归一化 Int16 顶点反量化，确保每层窗格与纹理比例严格精准
 */

const _pos = new THREE.Vector3();
const _norm = new THREE.Vector3();

/**
 * 为建筑群生成三轴世界空间盒投影 UV：
 * - 垂直立面（|ny| <= 0.62）采用连续真实米制坐标，配合 RepeatWrapping 让 10m 矮楼至 300m 摩天楼均呈现统一精准的层高与窗格比例；
 * - 屋顶平面（|ny| > 0.62）映射至贴图边角非发光暗灰混凝土采样点 (0.004, 0.004)，彻底杜绝屋顶冒出亮窗
 */
export function applyBuildingBoxUvs(
  mesh: THREE.Mesh,
  tileWidthMeters: number,
  tileHeightMeters: number,
): void {
  const geom = mesh.geometry;
  const posAttr = geom.getAttribute('position');
  const normAttr = geom.getAttribute('normal');
  if (!posAttr || !normAttr) {
    return;
  }

  mesh.updateMatrixWorld(true);
  const uvArray = new Float32Array(posAttr.count * 2);

  for (let i = 0; i < posAttr.count; i += 1) {
    _pos.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    _norm.fromBufferAttribute(normAttr, i).transformDirection(mesh.matrixWorld).normalize();

    if (Math.abs(_norm.y) > 0.62) {
      uvArray[i * 2] = 0.004;
      uvArray[i * 2 + 1] = 0.004;
    } else {
      const horiz = Math.abs(_norm.x) > Math.abs(_norm.z) ? _pos.z : _pos.x;
      uvArray[i * 2] = horiz / tileWidthMeters;
      uvArray[i * 2 + 1] = _pos.y / tileHeightMeters;
    }
  }

  geom.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2));
}

/**
 * 为无发光窗格的纯材质实体（洪崖洞小青瓦屋面/漆木、解放碑条石/基座、李子坝单轨梁）生成完整三轴世界空间盒投影 UV：
 * 顶/底面按世界 XZ 展开、侧面按米制立面展开，避免屋顶斜坡或单轨梁顶面被折叠到单像素点
 */
export function applyWorldBoxUvs(
  mesh: THREE.Mesh,
  tileWidthMeters: number,
  tileHeightMeters = tileWidthMeters,
): void {
  const geom = mesh.geometry;
  const posAttr = geom.getAttribute('position');
  const normAttr = geom.getAttribute('normal');
  if (!posAttr || !normAttr) {
    return;
  }

  mesh.updateMatrixWorld(true);
  const uvArray = new Float32Array(posAttr.count * 2);
  const invW = 1 / Math.max(0.1, tileWidthMeters);
  const invH = 1 / Math.max(0.1, tileHeightMeters);

  for (let i = 0; i < posAttr.count; i += 1) {
    _pos.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    _norm.fromBufferAttribute(normAttr, i).transformDirection(mesh.matrixWorld).normalize();

    if (Math.abs(_norm.y) > 0.62) {
      uvArray[i * 2] = _pos.x * invW;
      uvArray[i * 2 + 1] = _pos.z * invW;
    } else {
      const horiz = Math.abs(_norm.x) > Math.abs(_norm.z) ? _pos.z : _pos.x;
      uvArray[i * 2] = horiz * invW;
      uvArray[i * 2 + 1] = _pos.y * invH;
    }
  }

  geom.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2));
}

/** 为道路、跨江大桥、山体地形与两江江面生成世界空间水平面 XZ UV */
export function applyWorldPlanarUvs(
  mesh: THREE.Mesh,
  tileSizeMeters: number,
): void {
  const geom = mesh.geometry;
  const posAttr = geom.getAttribute('position');
  if (!posAttr) {
    return;
  }

  mesh.updateMatrixWorld(true);
  const uvArray = new Float32Array(posAttr.count * 2);
  const invTile = 1 / Math.max(0.1, tileSizeMeters);

  for (let i = 0; i < posAttr.count; i += 1) {
    _pos.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    uvArray[i * 2] = _pos.x * invTile;
    uvArray[i * 2 + 1] = _pos.z * invTile;
  }

  geom.setAttribute('uv', new THREE.BufferAttribute(uvArray, 2));
}
