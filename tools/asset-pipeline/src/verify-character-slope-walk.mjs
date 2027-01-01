import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import RAPIER from '@dimforge/rapier3d-compat';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'apps', 'web-client', 'src');
const GLB_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.glb');
const GRAVITY_Y = -18.5;
const DT = 1 / 60;

const moduleCache = new Map();
function transpileTs(absPath) {
  const norm = path.resolve(absPath);
  if (moduleCache.has(norm)) return moduleCache.get(norm);
  const source = fs.readFileSync(norm, 'utf8');
  let code = ts.transpileModule(source, {
    fileName: norm,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  code = code.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(import.meta.resolve('three'))}`);
  code = code.replace(
    /from\s+['"]@dimforge\/rapier3d-compat['"]/g,
    `from ${JSON.stringify(import.meta.resolve('@dimforge/rapier3d-compat'))}`,
  );
  code = code.replace(/from\s+['"](@\/[^'"]+)['"]/g, (_m, spec) => {
    const target = path.join(SRC_ROOT, `${spec.slice(2)}.ts`);
    return `from ${JSON.stringify(transpileTs(target))}`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  moduleCache.set(norm, url);
  return url;
}

function extractNodeTrimesh(doc, nodeName) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  if (!nd || !nd.getMesh()) throw new Error(`GLB 缺少节点: ${nodeName}`);
  const wm = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
  const verts = [];
  const indices = [];
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  let offset = 0;
  for (const p of nd.getMesh().listPrimitives()) {
    const pa = p.getAttribute('POSITION');
    const idx = p.getIndices();
    for (let i = 0; i < pa.getCount(); i += 1) {
      pa.getElement(i, raw);
      v.set(raw[0], raw[1], raw[2]).applyMatrix4(wm);
      verts.push(v.x, v.y, v.z);
    }
    for (let i = 0; i < idx.getCount(); i += 1) {
      indices.push(idx.getScalar(i) + offset);
    }
    offset += pa.getCount();
  }
  return { vertices: new Float32Array(verts), indices: new Uint32Array(indices) };
}

function makeRampWorld(slopeDeg) {
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
  const rad = (slopeDeg * Math.PI) / 180;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rad, 0, 0));
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.fixed()
      .setTranslation(0, -0.5, 0)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }),
  );
  world.createCollider(RAPIER.ColliderDesc.cuboid(40, 0.5, 40), body);
  world.step();
  return world;
}

function stepController(world, ctrl, steps, cmd) {
  let state = null;
  let ungroundedFrames = 0;
  let maxY = -Infinity;
  for (let i = 0; i < steps; i += 1) {
    state = ctrl.update(DT, cmd, true, GRAVITY_Y);
    world.step();
    if (!state.isGrounded) ungroundedFrames += 1;
    if (state.position.y > maxY) maxY = state.position.y;
  }
  return { state, ungroundedFrames, maxY };
}

export async function verifyCharacterSlopeWalk() {
  const [charMod, cabMod] = await Promise.all([
    import(transpileTs(path.join(SRC_ROOT, 'engine', 'physics', 'CharacterPhysicsController.ts'))),
    import(transpileTs(path.join(SRC_ROOT, 'engine', 'world', 'landmarks', 'YangtzeCablewayColliders.ts'))),
  ]);
  await RAPIER.init();
  await MeshoptDecoder.ready;

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(GLB_PATH);
  const terrData = extractNodeTrimesh(doc, 'Vis_Terrain_Yuzhong');
  const roadData = extractNodeTrimesh(doc, 'Col_Roads_Bridges');
  const cabSpecs = cabMod.buildYangtzeCablewayColliderSpecs();

  const buildCablewayWorld = () => {
    const w = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
    const tb = w.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    w.createCollider(RAPIER.ColliderDesc.trimesh(terrData.vertices, terrData.indices), tb);
    const rb = w.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    w.createCollider(RAPIER.ColliderDesc.trimesh(roadData.vertices, roadData.indices), rb);
    for (const s of cabSpecs) {
      const q = new THREE.Quaternion().setFromEuler(s.rotationEuler);
      const b = w.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(s.position.x, s.position.y, s.position.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }),
      );
      w.createCollider(RAPIER.ColliderDesc.cuboid(s.halfExtents.x, s.halfExtents.y, s.halfExtents.z), b);
    }
    w.step();
    return w;
  };

  const lineYaw = Math.atan2(380, 230);
  const sinY = Math.sin(lineYaw);
  const cosY = Math.cos(lineYaw);
  const toLocalV = (pos) => (pos.x - 465) * sinY + (pos.z - 420) * cosY;

  // 1. 索道站悬挑下方 u=0, v=12 普通行走 2.5s vs 冲刺 2.5s（必须顺畅前进并在北站基座墙前受阻停止）
  const runCablewayUnderWalk = (sprint) => {
    const world = buildCablewayWorld();
    const ctrl = new charMod.CharacterPhysicsController();
    const sx = 465 + sinY * 12;
    const sz = 420 + cosY * 12;
    ctrl.initialize(world, new THREE.Vector3(sx, 48.1, sz), lineYaw + Math.PI);
    const idleCmd = { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: lineYaw };
    const settled = stepController(world, ctrl, 45, idleCmd).state;
    const startPos = settled.position.clone();
    const moveCmd = { forward: 1, right: 0, sprint, jumpOrHandbrake: false, cameraYaw: lineYaw };
    const { state: after, ungroundedFrames } = stepController(world, ctrl, 150, moveCmd);
    const dist = Math.hypot(after.position.x - startPos.x, after.position.z - startPos.z);
    const finalV = toLocalV(after.position);
    ctrl.dispose();
    world.free();
    return { dist: +dist.toFixed(3), finalV: +finalV.toFixed(3), ungroundedFrames, grounded: after.isGrounded };
  };

  const underWalk = runCablewayUnderWalk(false);
  const underSprint = runCablewayUnderWalk(true);

  // 2. 索道站台护栏拦截（站台中心向 +X 右护栏冲刺，必须停在护栏内侧 u < 7.6m）
  const runPlatformRailCheck = () => {
    const world = buildCablewayWorld();
    const ctrl = new charMod.CharacterPhysicsController();
    const stOrig = new THREE.Vector3(465, 51.0, 420);
    const px = stOrig.x + 5.0 * cosY + 6.2 * sinY;
    const pz = stOrig.z - 5.0 * sinY + 6.2 * cosY;
    ctrl.initialize(world, new THREE.Vector3(px, 52.6, pz), lineYaw);
    // cameraYaw = lineYaw - Math.PI/2 => right=(cos, -sin), forward=(-sin,-cos) => move along +localX
    const towardRailYaw = lineYaw - Math.PI / 2;
    stepController(world, ctrl, 30, { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: towardRailYaw });
    const { state } = stepController(world, ctrl, 120, { forward: 1, right: 0, sprint: true, jumpOrHandbrake: false, cameraYaw: towardRailYaw });
    const localU = (state.position.x - stOrig.x) * cosY - (state.position.z - stOrig.z) * sinY;
    ctrl.dispose();
    world.free();
    return { localU: +localU.toFixed(3), y: +state.position.y.toFixed(3), grounded: state.isGrounded };
  };
  const platformRail = runPlatformRailCheck();

  // 3. 平地行走、跳跃、静止与撞墙测试
  const runFlatAndWallCheck = () => {
    const world = makeRampWorld(0);
    // 在 z = -4 放置竖直实心墙体
    const wallBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 2, -4));
    world.createCollider(RAPIER.ColliderDesc.cuboid(10, 2, 0.5), wallBody);
    world.step();

    const ctrl = new charMod.CharacterPhysicsController();
    ctrl.initialize(world, new THREE.Vector3(0, 1.0, 2), 0);
    stepController(world, ctrl, 20, { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: 0 });
    const p0 = ctrl.update(0, { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: 0 }, true, GRAVITY_Y).position;
    // 普通行走 1.0s (应接近 3.3~3.6m，停在 z ≈ -1.5 墙前)
    const walk1 = stepController(world, ctrl, 60, { forward: 1, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: 0 });
    const walkDist1s = p0.z - walk1.state.position.z;
    // 继续撞墙 1.5s，确认被墙挡住 z >= -3.15
    const hitWall = stepController(world, ctrl, 90, { forward: 1, right: 0, sprint: true, jumpOrHandbrake: false, cameraYaw: 0 });
    const blockedZ = hitWall.state.position.z;
    // 跳跃起落测试
    const jumpCmd = { forward: 0, right: 0, sprint: false, jumpOrHandbrake: true, cameraYaw: 0 };
    const idleCmd = { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: 0 };
    stepController(world, ctrl, 2, jumpCmd);
    const jumpArc = stepController(world, ctrl, 70, idleCmd);
    const jumpRise = jumpArc.maxY - hitWall.state.position.y;
    ctrl.dispose();
    world.free();
    return {
      walkDist1s: +walkDist1s.toFixed(3),
      blockedZ: +blockedZ.toFixed(3),
      wallStopSpeedKmh: +hitWall.state.speedKmh.toFixed(2),
      jumpRise: +jumpRise.toFixed(3),
      landedGrounded: jumpArc.state.isGrounded,
    };
  };
  const flatWall = runFlatAndWallCheck();

  // 4. 合成斜坡矩阵：40° 上坡起步 / 40° 静止不滑 / 40° 下坡冲刺持续接地 / 60° 不可爬陡坡阻挡
  const runRampCase = (slopeDeg, forwardSign, sprint, steps = 90) => {
    const world = makeRampWorld(slopeDeg);
    const ctrl = new charMod.CharacterPhysicsController();
    ctrl.initialize(world, new THREE.Vector3(0, 1.5, 0), 0);
    const settled = stepController(world, ctrl, 45, { forward: 0, right: 0, sprint: false, jumpOrHandbrake: false, cameraYaw: 0 }).state;
    const startPos = settled.position.clone();
    // Euler(+rad, 0, 0) lifts -Z higher (uphill is forward=+1 => -Z), downhill is forward=-1 => +Z
    const res = stepController(world, ctrl, steps, { forward: forwardSign, right: 0, sprint, jumpOrHandbrake: false, cameraYaw: 0 });
    const dz = -(res.state.position.z - startPos.z);
    const dy = res.state.position.y - startPos.y;
    ctrl.dispose();
    world.free();
    return {
      dz: +dz.toFixed(3),
      dy: +dy.toFixed(3),
      ungroundedFrames: res.ungroundedFrames,
      grounded: res.state.isGrounded,
    };
  };

  const uphill40Walk = runRampCase(40, 1, false, 90);
  const idle40Slope = runRampCase(40, 0, false, 90);
  const downhill40Sprint = runRampCase(40, -1, true, 90);
  const steep60Blocked = runRampCase(60, 1, true, 90);

  const report = {
    underCablewayWalk: underWalk,
    underCablewaySprint: underSprint,
    platformRail,
    flatWall,
    uphill40Walk,
    idle40Slope,
    downhill40Sprint,
    steep60Blocked,
  };
  console.log(JSON.stringify(report, null, 2));

  const failures = [];
  if (underWalk.dist < 3.5 || underWalk.finalV > 8.6 || !underWalk.grounded) {
    failures.push(`索道站下斜坡普通行走仍卡住: ${JSON.stringify(underWalk)}`);
  }
  if (underSprint.dist < 3.5 || underSprint.finalV > 8.6) {
    failures.push(`索道站下斜坡冲刺异常: ${JSON.stringify(underSprint)}`);
  }
  if (platformRail.localU > 7.6 || platformRail.y < 52.0) {
    failures.push(`站台护栏未拦截角色: ${JSON.stringify(platformRail)}`);
  }
  if (flatWall.walkDist1s < 3.0 || flatWall.walkDist1s > 3.8) {
    failures.push(`平地普通步行速度异常: ${flatWall.walkDist1s}m/s`);
  }
  if (flatWall.blockedZ < -3.25 || flatWall.wallStopSpeedKmh > 0.5) {
    failures.push(`实心墙体约束异常: ${JSON.stringify(flatWall)}`);
  }
  if (flatWall.jumpRise < 1.2 || !flatWall.landedGrounded) {
    failures.push(`跳跃起落异常: ${JSON.stringify(flatWall)}`);
  }
  if (uphill40Walk.dz < 2.5 || uphill40Walk.dy < 2.0 || !uphill40Walk.grounded) {
    failures.push(`40° 可走陡坡普通起步失败: ${JSON.stringify(uphill40Walk)}`);
  }
  if (Math.abs(idle40Slope.dz) > 0.05) {
    failures.push(`40° 斜坡静止意外滑动: ${JSON.stringify(idle40Slope)}`);
  }
  if (downhill40Sprint.dz > -5.0 || downhill40Sprint.ungroundedFrames > 0) {
    failures.push(`40° 下坡冲刺离地闪烁或异常: ${JSON.stringify(downhill40Sprint)}`);
  }
  if (steep60Blocked.dz > 0.5) {
    failures.push(`60° 不可爬陡坡约束被破坏: ${JSON.stringify(steep60Blocked)}`);
  }
  if (failures.length > 0) {
    throw new Error(`步行物理回归校验失败:\n- ${failures.join('\n- ')}`);
  }
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await verifyCharacterSlopeWalk();
}
