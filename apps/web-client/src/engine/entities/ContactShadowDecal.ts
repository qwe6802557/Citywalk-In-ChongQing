import * as THREE from 'three';

let sharedShadowTex: THREE.CanvasTexture | null = null;

function getRadialShadowTexture(): THREE.CanvasTexture {
  if (sharedShadowTex) {
    return sharedShadowTex;
  }
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, size * 0.08, half, half, half);
    grad.addColorStop(0.0, 'rgba(3, 6, 14, 0.88)');
    grad.addColorStop(0.42, 'rgba(3, 6, 14, 0.62)');
    grad.addColorStop(0.76, 'rgba(3, 6, 14, 0.22)');
    grad.addColorStop(1.0, 'rgba(3, 6, 14, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  sharedShadowTex = tex;
  return tex;
}

/** 创建可被单实体或全城 InstancedMesh 共享复用的柔和径向接触阴影材质 */
export function createContactShadowMaterial(opacity = 0.78): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    map: getRadialShadowTexture(),
    transparent: true,
    opacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

/** 创建贴地柔和接触阴影椭圆贴花（消除角色与载具夜间悬浮感，1 次绘制极低开销） */
export function createContactShadowDecal(
  width: number,
  length: number,
  opacity = 0.78,
): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(width, length);
  geo.rotateX(-Math.PI * 0.5);
  const mat = createContactShadowMaterial(opacity);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'Contact_Shadow_Decal';
  mesh.renderOrder = 2;
  return mesh;
}

/** 在引擎销毁时释放全局共享的径向接触阴影 CanvasTexture */
export function disposeSharedContactShadowTexture(): void {
  if (sharedShadowTex) {
    sharedShadowTex.dispose();
    sharedShadowTex = null;
  }
}
