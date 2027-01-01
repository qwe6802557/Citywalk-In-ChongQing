import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CULLER_TS_PATH = path.join(
  REPO_ROOT,
  'apps',
  'web-client',
  'src',
  'engine',
  'world',
  'StaticInstancedFrustumCuller.ts',
);

async function loadStaticInstancedFrustumCuller() {
  const source = fs.readFileSync(CULLER_TS_PATH, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: CULLER_TS_PATH,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });
  if (transpiled.diagnostics && transpiled.diagnostics.length > 0) {
    const msgs = transpiled.diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    throw new Error(`[verify-p2] FAIL: 编译 StaticInstancedFrustumCuller.ts 失败: ${msgs.join('; ')}`);
  }
  const threeUrl = import.meta.resolve('three');
  const code = transpiled.outputText.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(threeUrl)}`);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
  return mod.StaticInstancedFrustumCuller;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`[verify-p2] FAIL: ${message}`);
  }
}

function makeBatch(count, baseX, baseZ, withColor) {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial(), count);
  mesh.castShadow = false;
  const m = new THREE.Matrix4();
  const c = new THREE.Color();
  for (let i = 0; i < count; i += 1) {
    m.makeTranslation(baseX + i * 3, 85, baseZ);
    mesh.setMatrixAt(i, m);
    if (withColor) {
      c.setRGB(0.1 + i * 0.12, 0.9 - i * 0.1, 0.4);
      mesh.setColorAt(i, c);
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) {
    mesh.instanceColor.needsUpdate = true;
  }
  return mesh;
}

export async function verifyCullerCacheAndBehavior() {
  const StaticInstancedFrustumCuller = await loadStaticInstancedFrustumCuller();
  let frustumCalls = 0;
  const origSetFromProj = THREE.Frustum.prototype.setFromProjectionMatrix;
  THREE.Frustum.prototype.setFromProjectionMatrix = function patchedSetFromProj(...args) {
    frustumCalls += 1;
    return origSetFromProj.apply(this, args);
  };

  const created = [];
  try {
    const culler = new StaticInstancedFrustumCuller();
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.45, 3600);
    cam.coordinateSystem = THREE.WebGPUCoordinateSystem;
    cam.position.set(-328, 82, 404);
    cam.lookAt(-352.7, 90, 376.8);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);

    const batchA = makeBatch(5, -358, 375, true);
    created.push(batchA);
    culler.register(batchA);

    for (let i = 0; i < 10; i += 1) {
      culler.update(cam);
    }
    assert(frustumCalls === 1, `静止相机重复 10 次仅应调用 1 次 setFromProjectionMatrix，实际 ${frustumCalls}`);
    assert(culler.getStats().visibleInstances === 5, `预期首帧 5 个近景实例全可见，实际 ${culler.getStats().visibleInstances}`);

    const batchB = makeBatch(3, -355, 378, false);
    created.push(batchB);
    culler.register(batchB);
    culler.update(cam);
    assert(frustumCalls === 2, `新注册 batch 后应失效重算 (expected 2, got ${frustumCalls})`);
    assert(culler.getStats().visibleInstances === 8, '新注册 batch 未纳入剔除结果');

    cam.coordinateSystem = THREE.WebGLCoordinateSystem;
    cam.updateProjectionMatrix();
    culler.update(cam);
    assert(frustumCalls === 3, `切换 coordinateSystem 后应失效重算 (expected 3, got ${frustumCalls})`);
    assert(culler.getStats().visibleInstances === 8, 'WebGL/WebGPU 视锥结果不一致');

    const revCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.45, 3600);
    revCam.coordinateSystem = THREE.WebGPUCoordinateSystem;
    revCam.position.copy(cam.position);
    revCam.quaternion.copy(cam.quaternion);
    revCam.updateMatrixWorld(true);
    Object.defineProperty(revCam, 'reversedDepth', { value: true });
    const top = revCam.near * Math.tan(THREE.MathUtils.DEG2RAD * 0.5 * revCam.fov);
    const width = revCam.aspect * 2 * top;
    revCam.projectionMatrix.makePerspective(
      -width / 2,
      width / 2,
      top,
      -top,
      revCam.near,
      revCam.far,
      THREE.WebGPUCoordinateSystem,
      true,
    );
    culler.update(revCam);
    assert(frustumCalls === 4, `切换 reversedDepth 后应失效重算 (expected 4, got ${frustumCalls})`);
    assert(culler.getStats().visibleInstances === 8, 'reversedDepth 视锥结果不一致');

    cam.position.set(0, 2800, 0);
    cam.lookAt(50, 3200, 0);
    cam.updateMatrixWorld(true);
    culler.update(cam);
    assert(culler.getStats().visibleInstances === 0 && !batchA.visible && batchA.count === 0, '零可见状态未隐藏');

    cam.position.set(-328, 82, 404);
    cam.lookAt(-352.7, 90, 376.8);
    cam.updateMatrixWorld(true);
    culler.update(cam);
    assert(culler.getStats().visibleInstances === 8 && batchA.visible && batchA.count === 5, '零可见后未能恢复');

    // 部分可见剔除验证：仅让 batchA 中部分实例落入视锥，校验紧排后的矩阵平移与 instanceColor 严格保真
    const partialBatch = makeBatch(5, 0, 0, true);
    created.push(partialBatch);
    const partialCuller = new StaticInstancedFrustumCuller();
    partialCuller.register(partialBatch, 0.2);
    const partialCam = new THREE.PerspectiveCamera(45, 1, 0.5, 200);
    partialCam.coordinateSystem = THREE.WebGPUCoordinateSystem;
    partialCam.position.set(12, 85, 16);
    partialCam.lookAt(12, 85, 0);
    partialCam.updateProjectionMatrix();
    partialCam.updateMatrixWorld(true);
    partialCuller.update(partialCam);
    assert(
      partialBatch.visible && partialBatch.count > 0 && partialBatch.count < 5,
      `预期部分可见数量在 (0,5) 之间，实际 ${partialBatch.count}`,
    );
    const packedMat = new THREE.Matrix4();
    const packedPos = new THREE.Vector3();
    const packedCol = new THREE.Color();
    const expectedCol = new THREE.Color();
    for (let k = 0; k < partialBatch.count; k += 1) {
      partialBatch.getMatrixAt(k, packedMat);
      packedPos.setFromMatrixPosition(packedMat);
      const origIdx = Math.round(packedPos.x / 3);
      assert(
        origIdx >= 0 && origIdx < 5 && Math.abs(packedPos.x - origIdx * 3) < 1e-4,
        `部分可见紧排矩阵位置异常: k=${k}, x=${packedPos.x}`,
      );
      partialBatch.getColorAt(k, packedCol);
      expectedCol.setRGB(0.1 + origIdx * 0.12, 0.9 - origIdx * 0.1, 0.4);
      assert(
        Math.abs(packedCol.r - expectedCol.r) < 1e-5 &&
          Math.abs(packedCol.g - expectedCol.g) < 1e-5 &&
          Math.abs(packedCol.b - expectedCol.b) < 1e-5,
        `部分可见紧排 instanceColor 失配: k=${k}, origIdx=${origIdx}`,
      );
    }
    partialCuller.dispose();

    const shadowMesh = makeBatch(2, 0, 0, false);
    created.push(shadowMesh);
    shadowMesh.castShadow = true;
    let rejected = false;
    try {
      culler.register(shadowMesh);
    } catch {
      rejected = true;
    }
    assert(rejected, '必须拒绝 castShadow=true 的合批网格');

    culler.dispose();
    assert(culler.getStats().batchCount === 0, 'dispose 未清理内部合批缓存');
    console.log(
      `[verify-p2] CULLER PASS: 10x static camera => 1 frustum build, partial(${partialBatch.count}/5) matrix+color fidelity, register/coordSys/reversedDepth invalidation & zero-visible recovery`,
    );
  } finally {
    THREE.Frustum.prototype.setFromProjectionMatrix = origSetFromProj;
    for (const mesh of created) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await verifyCullerCacheAndBehavior();
}
